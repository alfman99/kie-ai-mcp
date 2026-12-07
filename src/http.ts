import { openAsBlob } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, sep } from "node:path";
import { classifyError, KieApiError, KieError } from "./errors.js";
import { requireApiKey } from "./config.js";
import type { KieApiEnvelope, KieConfig, KieRequestOptions } from "./types.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 20 * 1000;
const MIN_GENERATION_TIMEOUT_MS = 60 * 1000;
const MIN_UPLOAD_TIMEOUT_MS = 120 * 1000;
const MAX_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const UPLOAD_BYTES_PER_SECOND = 256 * 1024;
const MAX_RETRY_AFTER_MS = 60 * 1000;
const AMBIGUOUS_CREATE_NEXT_STEP =
  "The create request stopped before KIE returned a task ID. The task may have been accepted and billed; check KIE logs before resubmitting to avoid paying twice.";

function joinUrl(baseUrl: string, path: string): URL {
  const normalizedBase = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const normalizedPath = path.startsWith("/") ? path.slice(1) : path;
  return new URL(normalizedPath, normalizedBase);
}

function appendQuery(url: URL, query?: KieRequestOptions["query"]): void {
  if (!query) {
    return;
  }

  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) {
      url.searchParams.set(key, String(value));
    }
  }
}

async function parseResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Parse a Retry-After header in either delta-seconds or HTTP-date form. */
export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) {
    return undefined;
  }

  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return undefined;
}

function isRateLimited(error: unknown): boolean {
  return error instanceof KieApiError && (error.status === 429 || error.code === 429);
}

function assertKieSuccess(response: Response, payload: unknown): void {
  const envelope = payload && typeof payload === "object" ? (payload as KieApiEnvelope) : undefined;
  const code = typeof envelope?.code === "number" ? envelope.code : undefined;
  const success = typeof envelope?.success === "boolean" ? envelope.success : undefined;

  if (!response.ok || (code !== undefined && code !== 200) || success === false) {
    const msg = envelope?.msg ? String(envelope.msg) : response.statusText || "KIE API request failed";
    const retryAfterMs = parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null);
    throw new KieApiError(msg, {
      status: response.status,
      code,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      response: payload
    });
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new KieError("Request cancelled while waiting for a KIE rate-limit slot.", { category: "cancelled" })
    );
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new KieError("Request cancelled while waiting for a KIE rate-limit slot.", { category: "cancelled" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function waitForTurn(turn: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return turn;
  if (signal.aborted) {
    return Promise.reject(
      new KieError("Request cancelled while waiting for a KIE rate-limit slot.", { category: "cancelled" })
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(new KieError("Request cancelled while waiting for a KIE rate-limit slot.", { category: "cancelled" }));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    turn.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }
    );
  });
}

/**
 * Sliding-window rate limiter for task creation.
 *
 * KIE allows "up to 20 new generation requests per 10 seconds" per account and states that
 * rejected requests "will not enter the queue" (https://docs.kie.ai/1973359m0.md section 8).
 * A concurrency cap does not enforce that: eight in flight at a time still overruns the window
 * when each request is short. Overrunning it does not slow work down, it destroys it — the
 * excess submissions are refused outright rather than queued — so requests wait here for a slot
 * instead of being spent on a guaranteed 429.
 */
export class SlidingWindowLimiter {
  private readonly hits: number[] = [];
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly limit: number, private readonly windowMs: number) {}

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new KieError("Request cancelled while waiting for a KIE rate-limit slot.", { category: "cancelled" });
    }
    if (this.limit <= 0) return;
    // Reservations are serialized so concurrent callers cannot all read the same free slot,
    // while an aborted queued caller leaves the line immediately without stalling callers behind it.
    const previous = this.tail;
    let releaseTail!: () => void;
    this.tail = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    try {
      await waitForTurn(previous, signal);
    } catch (error) {
      previous.then(releaseTail, releaseTail);
      throw error;
    }
    try {
      await this.reserve(signal);
    } finally {
      releaseTail();
    }
  }

  private async reserve(signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) {
        throw new KieError("Request cancelled while waiting for a KIE rate-limit slot.", { category: "cancelled" });
      }
      const now = Date.now();
      while (this.hits.length > 0 && this.hits[0] <= now - this.windowMs) {
        this.hits.shift();
      }
      if (this.hits.length < this.limit) {
        this.hits.push(now);
        return;
      }
      await delay(this.hits[0] + this.windowMs - now, signal);
    }
  }
}

/**
 * Strict counting semaphore. Batch tools fan out dozens of tasks, each polling on its own
 * schedule; without a shared ceiling those bursts land on KIE at the same instant and earn
 * 429s, which cost far more time than the queueing does.
 */
export class RequestGate {
  private active = 0;
  private readonly waiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  constructor(private readonly limit: number) {}

  async acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      throw new KieError("Request cancelled before it reached KIE.", { category: "cancelled" });
    }
    if (this.limit <= 0 || this.active < this.limit) {
      this.active += 1;
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const waiter = {
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (error: Error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        }
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        waiter.reject(new KieError("Request cancelled before it reached KIE.", { category: "cancelled" }));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      // Hand the slot straight over so `active` never dips below the real in-flight count.
      next.resolve();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}

/** Combine the caller signal with a per-request deadline without mutating either. */
function requestSignal(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined
): { signal: AbortSignal | undefined; timedOut: () => boolean; cleanup: () => void } {
  if (signal?.aborted || timeoutMs === undefined || timeoutMs <= 0) {
    return { signal, timedOut: () => false, cleanup: () => undefined };
  }

  const controller = new AbortController();
  let didTimeOut = false;
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    didTimeOut = true;
    controller.abort(new KieError(`KIE request exceeded its ${timeoutMs}ms deadline.`, { category: "timeout" }));
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => didTimeOut,
    cleanup: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
}

async function resolveLocalUploadPath(
  filePath: string,
  configuredRoot?: string
): Promise<{ canonicalFilePath: string; size: number }> {
  if (!isAbsolute(filePath)) {
    throw new KieError("Local media uploads require an absolute file path.", { category: "input" });
  }
  if (!configuredRoot) {
    throw new KieError(
      "KIE_LOCAL_UPLOAD_ROOT is required for local uploads. Choose one folder containing only media you intend to send to KIE.",
      { category: "input" }
    );
  }
  if (!isAbsolute(configuredRoot)) {
    throw new KieError("KIE_LOCAL_UPLOAD_ROOT must be an absolute directory path.", { category: "input" });
  }

  const [rootPath, canonicalFilePath] = await Promise.all([
    realpath(configuredRoot),
    realpath(filePath)
  ]);
  const pathFromRoot = relative(rootPath, canonicalFilePath);
  const escapesRoot =
    pathFromRoot === ".." ||
    pathFromRoot.startsWith(`..${sep}`) ||
    isAbsolute(pathFromRoot);

  if (escapesRoot) {
    throw new KieError("Local media uploads are limited to the configured KIE_LOCAL_UPLOAD_ROOT folder.", {
      category: "input"
    });
  }

  const info = await stat(canonicalFilePath);
  if (!info.isFile()) {
    throw new KieError("Local media upload path must point to a regular file.", { category: "input" });
  }

  return { canonicalFilePath, size: info.size };
}

export type SharedHttpLimiters = {
  gate?: RequestGate;
  generationLimiter?: SlidingWindowLimiter;
};

export class KieHttpClient {
  private readonly gate: RequestGate;
  private readonly generationLimiter: SlidingWindowLimiter;
  private readonly generationMaxRetries: number;

  constructor(
    private readonly config: KieConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    shared?: SharedHttpLimiters
  ) {
    this.gate = shared?.gate ?? new RequestGate(config.maxConcurrentRequests ?? 8);
    this.generationLimiter =
      shared?.generationLimiter ??
      new SlidingWindowLimiter(
        config.generationRateLimit ?? 20,
        config.generationRateWindowMs ?? 10_000
      );
    this.generationMaxRetries = config.generationMaxRetries ?? 3;
  }

  async requestJson<T = unknown>(options: KieRequestOptions): Promise<T> {
    const url = joinUrl(options.baseUrl ?? this.config.apiBaseUrl, options.path);
    appendQuery(url, options.query);

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...options.headers
    };

    if (options.requireApiKey !== false) {
      headers.Authorization = `Bearer ${requireApiKey(this.config)}`;
    }

    const method = options.method ?? (options.body === undefined ? "GET" : "POST");
    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
      serializedBody = JSON.stringify(options.body);
    }

    const isGeneration = options.rateLimitClass === "generation";
    const maxAttempts = isGeneration ? this.generationMaxRetries + 1 : 1;
    const baseTimeoutMs = this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const effectiveTimeoutMs =
      options.timeoutMs ?? (isGeneration ? Math.max(baseTimeoutMs, MIN_GENERATION_TIMEOUT_MS) : baseTimeoutMs);

    for (let attempt = 1; ; attempt += 1) {
      // The rate slot is claimed per attempt and before the concurrency gate, so a request never
      // idles inside a concurrency slot it is not yet allowed to use.
      if (isGeneration) {
        await this.generationLimiter.acquire(options.signal);
      }

      try {
        // The concurrency slot and the per-request deadline are held only for the round trip
        // itself, never across a retry backoff, so a waiting request never blocks a working one.
        await this.gate.acquire(options.signal);
        const deadline = requestSignal(options.signal, effectiveTimeoutMs);
        const init: RequestInit = {
          method,
          headers,
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
          signal: deadline.signal
        };
        try {
          const response = await this.fetchImpl(url, init);
          const payload = await parseResponse(response);
          assertKieSuccess(response, payload);
          return payload as T;
        } catch (error) {
          if (deadline.timedOut() && !options.signal?.aborted) {
            throw new KieError(`KIE request exceeded its ${effectiveTimeoutMs}ms deadline.`, {
              category: "timeout",
              ...(isGeneration ? { retryable: false, nextStep: AMBIGUOUS_CREATE_NEXT_STEP } : {}),
              cause: error
            });
          }
          // If a billable create call failed ambiguously (deadline, transport/socket error,
          // HTTP or envelope 408/455/5xx) and was not cancelled by the caller, KIE may have
          // accepted and billed the task: mark it non-retryable so automated callers do not pay twice.
          if (isGeneration && !(error instanceof KieError) && !options.signal?.aborted && !isRateLimited(error)) {
            const classification = classifyError(error);
            const status = error instanceof KieApiError ? (error.status ?? 0) : 0;
            const code = error instanceof KieApiError ? (error.code ?? 0) : 0;
            const ambiguousHttpFailure =
              error instanceof KieApiError &&
              (status >= 500 || code >= 500 || status === 408 || code === 408 || status === 455 || code === 455);
            const ambiguousTransportFailure =
              !(error instanceof KieApiError) &&
              (classification.category === "timeout" ||
                classification.category === "network" ||
                classification.category === "unknown");
            if (ambiguousHttpFailure || ambiguousTransportFailure) {
              const message = error instanceof Error ? error.message : String(error);
              throw new KieError(message, {
                category: classification.category,
                retryable: false,
                nextStep: AMBIGUOUS_CREATE_NEXT_STEP,
                cause: error
              });
            }
          }
          if (options.signal?.aborted) {
            throw new KieError("Request cancelled by caller.", { category: "cancelled", cause: error });
          }
          throw error;
        } finally {
          this.gate.release();
          deadline.cleanup();
        }
      } catch (error) {
        // A 429 means KIE refused the submission outright, so nothing was created and nothing
        // was charged: re-sending is safe, and is the only way the work happens at all. Every
        // other failure is passed straight through, because a create request that may have
        // landed must never be retried automatically.
        if (!isRateLimited(error) || attempt >= maxAttempts) throw error;
        if (error instanceof KieApiError && typeof error.retryAfterMs === "number" && error.retryAfterMs > MAX_RETRY_AFTER_MS) {
          throw error;
        }
        const rawWaitMs =
          error instanceof KieApiError && typeof error.retryAfterMs === "number"
            ? error.retryAfterMs
            : (this.config.generationRateWindowMs ?? 10_000) / 2;
        await delay(Math.min(rawWaitMs, MAX_RETRY_AFTER_MS), options.signal);
      }
    }
  }

  async uploadFileStream(args: {
    filePath: string;
    uploadPath: string;
    fileName?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<unknown> {
    if (args.signal?.aborted) {
      throw new KieError("Request cancelled before local file upload started.", { category: "cancelled" });
    }
    const apiKey = requireApiKey(this.config);
    const url = joinUrl(this.config.uploadBaseUrl, "/api/file-stream-upload");
    const { canonicalFilePath, size } = await resolveLocalUploadPath(args.filePath, this.config.localUploadRoot);
    const file = await openAsBlob(canonicalFilePath);
    const form = new FormData();
    form.set("file", file, args.fileName ?? basename(canonicalFilePath));
    form.set("uploadPath", args.uploadPath);
    if (args.fileName) {
      form.set("fileName", args.fileName);
    }

    const baseTimeoutMs = this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const sizeScaledTimeoutMs = Math.ceil(size / UPLOAD_BYTES_PER_SECOND) * 1000;
    const effectiveTimeoutMs =
      args.timeoutMs ?? Math.min(MAX_UPLOAD_TIMEOUT_MS, Math.max(baseTimeoutMs, MIN_UPLOAD_TIMEOUT_MS, sizeScaledTimeoutMs));

    await this.gate.acquire(args.signal);
    const deadline = requestSignal(args.signal, effectiveTimeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json"
        },
        body: form,
        signal: deadline.signal
      });
      const payload = await parseResponse(response);
      assertKieSuccess(response, payload);
      return payload;
    } catch (error) {
      if (deadline.timedOut() && !args.signal?.aborted) {
        throw new KieError(`KIE file upload exceeded its ${effectiveTimeoutMs}ms deadline.`, {
          category: "timeout",
          cause: error
        });
      }
      if (args.signal?.aborted) {
        throw new KieError("Request cancelled by caller.", { category: "cancelled", cause: error });
      }
      throw error;
    } finally {
      this.gate.release();
      deadline.cleanup();
    }
  }
}
