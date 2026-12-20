import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "./config.js";
import { RequestGate, SlidingWindowLimiter, type SharedHttpLimiters } from "./http.js";
import { landingPage } from "./landing.js";
import { captureException } from "./sentry.js";
import { createKieMcpServer } from "./server.js";
import { TaskStore } from "./task-store.js";
import type { KieConfig } from "./types.js";

/** JSON-RPC error codes reused for transport-level failures. */
const INVALID_REQUEST = -32600;

export const MCP_PATH = "/mcp";
export const HEALTH_PATH = "/healthz";
export const LANDING_PATH = "/";

/**
 * How long a tenant's state survives without traffic. Long enough that idempotency keys,
 * cached results, and rate-limit windows still work across calls, short enough that idle keys
 * are released.
 */
const TENANT_IDLE_TTL_MS = 60 * 60 * 1000;
const TENANT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const MAX_TENANTS = 2000;

const LANDING_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function tokensEqual(expected: string, actual: string): boolean {
  const left = createHash("sha256").update(expected).digest();
  const right = createHash("sha256").update(actual).digest();
  return timingSafeEqual(left, right);
}

function parsePathname(rawUrl: string | undefined): string | undefined {
  const candidate = rawUrl ?? "/";
  // A path starting with "//" is treated as a protocol-relative URL by `new URL(candidate, base)`
  // and throws TypeError on empty hosts; reject anything that is not a single-slash origin-form path.
  if (!candidate.startsWith("/") || candidate.startsWith("//")) {
    return undefined;
  }
  try {
    return new URL(candidate, "http://localhost").pathname;
  } catch {
    return undefined;
  }
}

export function apiKeyFromHeaders(headers: IncomingMessage["headers"]): string | undefined {
  const authorization = headerValue(headers.authorization);
  if (authorization) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    const bearer = match?.[1]?.trim();
    if (bearer) {
      return bearer;
    }
  }

  const explicit = headerValue(headers["x-kie-api-key"]);
  return explicit?.trim() || undefined;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

/**
 * Config for one caller: their key, and every local-filesystem affordance disabled. A hosted relay
 * must never read files from the server's disk on a remote caller's behalf.
 */
export function tenantConfig(baseConfig: KieConfig, apiKey: string): KieConfig {
  return {
    ...baseConfig,
    apiKey,
    webhookHmacKey: undefined,
    allowLocalFileUploads: false,
    localUploadRoot: undefined,
    remoteRelay: true,
    // Each request opens its own short-lived server; prewarming would fire a HEAD per request.
    prewarmConnection: false
  };
}

function tenantId(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex");
}

export type TenantState = {
  store: TaskStore;
  limiters: Required<SharedHttpLimiters>;
};

type TenantEntry = TenantState & { lastUsedAt: number; activeRequests: number };

/**
 * Per-caller task stores and HTTP limiters, keyed by a hash of the API key so raw keys are never
 * stored in memory across requests.
 */
export class TenantRegistry {
  private readonly tenants = new Map<string, TenantEntry>();
  private lastSweepAt = Date.now();

  constructor(
    private readonly config: KieConfig,
    private readonly maxTenants = MAX_TENANTS
  ) {}

  acquire(apiKey: string): { tenant: TenantState; release: () => void } | undefined {
    const entry = this.getOrCreate(apiKey);
    if (!entry) {
      return undefined;
    }
    const id = tenantId(apiKey);
    entry.activeRequests += 1;
    let released = false;
    return {
      tenant: entry,
      release: () => {
        if (released) return;
        released = true;
        entry.activeRequests = Math.max(0, entry.activeRequests - 1);
        entry.lastUsedAt = Date.now();
        if (this.tenants.get(id) === entry) {
          this.tenants.delete(id);
          this.tenants.set(id, entry);
        }
      }
    };
  }

  tenantFor(apiKey: string): TenantState {
    const entry = this.getOrCreate(apiKey);
    if (!entry) {
      throw new Error("Tenant registry capacity reached.");
    }
    return entry;
  }

  storeFor(apiKey: string): TaskStore {
    return this.tenantFor(apiKey).store;
  }

  get size(): number {
    return this.tenants.size;
  }

  private getOrCreate(apiKey: string): TenantEntry | undefined {
    this.sweep();
    const id = tenantId(apiKey);
    const existing = this.tenants.get(id);
    if (existing) {
      existing.lastUsedAt = Date.now();
      // Refresh Map insertion order so LRU eviction scans in O(1) without sorting.
      this.tenants.delete(id);
      this.tenants.set(id, existing);
      return existing;
    }

    if (this.tenants.size >= this.maxTenants) {
      this.evictIdleTo(this.maxTenants - 1);
      if (this.tenants.size >= this.maxTenants) {
        return undefined;
      }
    }

    const store = new TaskStore({
      submissionTtlMs: this.config.submissionTtlMs ?? 30 * 60 * 1000,
      resultTtlMs: this.config.resultCacheTtlMs ?? 30 * 60 * 1000,
      maxEntries: 500
    });
    const limiters: Required<SharedHttpLimiters> = {
      gate: new RequestGate(this.config.maxConcurrentRequests ?? 8),
      generationLimiter: new SlidingWindowLimiter(
        this.config.generationRateLimit ?? 20,
        this.config.generationRateWindowMs ?? 10_000
      )
    };
    const entry: TenantEntry = { store, limiters, lastUsedAt: Date.now(), activeRequests: 0 };
    this.tenants.set(id, entry);
    return entry;
  }

  private sweep(): void {
    const now = Date.now();
    if (now - this.lastSweepAt < TENANT_SWEEP_INTERVAL_MS) {
      return;
    }
    this.lastSweepAt = now;
    for (const [id, entry] of this.tenants) {
      if (
        now - entry.lastUsedAt > TENANT_IDLE_TTL_MS &&
        entry.activeRequests === 0 &&
        entry.store.stats().inFlight === 0
      ) {
        this.tenants.delete(id);
      }
    }
  }

  /** Drop the least recently used idle tenants so a burst of distinct keys cannot grow the map forever. */
  private evictIdleTo(targetSize: number): void {
    for (const [id, entry] of this.tenants) {
      if (this.tenants.size <= targetSize) {
        break;
      }
      if (entry.activeRequests > 0 || entry.store.stats().inFlight > 0) {
        continue;
      }
      this.tenants.delete(id);
    }
  }
}

function sendHtml(res: ServerResponse, status: number, body: string, includeBody: boolean): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "content-security-policy": LANDING_CSP
  });
  if (includeBody) {
    res.end(body);
  } else {
    res.end();
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(payload);
}

function sendRpcError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, {
    jsonrpc: "2.0",
    error: { code: INVALID_REQUEST, message },
    id: null
  });
}

function addNoStore(value: string): string {
  return /\bno-store\b/i.test(value) ? value : `${value}, no-store`;
}

/**
 * Keep `no-store` and `nosniff` intact even when the MCP SDK transport calls `res.writeHead`
 * with its own SSE `Cache-Control: no-cache, no-transform` header.
 */
function ensureResponseSecurityHeaders(res: ServerResponse): void {
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  const originalWriteHead = res.writeHead.bind(res);
  res.writeHead = ((statusCode: number, ...rest: unknown[]) => {
    const headersIndex = typeof rest[0] === "string" ? 1 : 0;
    const rawHeaders = rest[headersIndex];
    if (Array.isArray(rawHeaders)) {
      const updated = [...rawHeaders];
      let foundCacheControl = false;
      let foundNoSniff = false;
      for (let i = 0; i + 1 < updated.length; i += 2) {
        const key = String(updated[i]).toLowerCase();
        if (key === "cache-control") {
          updated[i + 1] = addNoStore(String(updated[i + 1]));
          foundCacheControl = true;
        } else if (key === "x-content-type-options") {
          foundNoSniff = true;
        }
      }
      if (!foundCacheControl) updated.push("cache-control", "no-store");
      if (!foundNoSniff) updated.push("x-content-type-options", "nosniff");
      rest[headersIndex] = updated;
    } else if (rawHeaders && typeof rawHeaders === "object") {
      const headers = { ...(rawHeaders as Record<string, string | number | readonly string[] | undefined>) };
      const cacheKey = Object.keys(headers).find((key) => key.toLowerCase() === "cache-control");
      if (cacheKey) {
        const current = headers[cacheKey];
        const text = Array.isArray(current) ? current.join(", ") : String(current ?? "");
        headers[cacheKey] = text ? addNoStore(text) : "no-store";
      } else {
        headers["cache-control"] = "no-store";
      }
      const noSniffKey = Object.keys(headers).find((key) => key.toLowerCase() === "x-content-type-options");
      if (!noSniffKey) {
        headers["x-content-type-options"] = "nosniff";
      }
      rest[headersIndex] = headers;
    }
    return (originalWriteHead as (...args: unknown[]) => ServerResponse)(statusCode, ...rest);
  }) as ServerResponse["writeHead"];
}

export type RemoteHandlerOptions = {
  config?: KieConfig;
  fetchImpl?: typeof fetch;
  /** Server-side gate in front of the relay, from KIE_REMOTE_ACCESS_TOKEN. */
  accessToken?: string;
  /** Optional readiness hook used during graceful shutdown so /healthz returns 503. */
  isShuttingDown?: () => boolean;
  /** Maximum distinct tenant entries retained simultaneously (defaults to 2000). */
  maxTenants?: number;
};

export type RemoteHandler = ((req: IncomingMessage, res: ServerResponse) => Promise<void>) & {
  closeActiveConnections: () => void;
};

/**
 * A Node request listener that serves the MCP Streamable HTTP transport.
 *
 * Stateless by design: every POST builds its own server and transport, so many callers with
 * different KIE keys can use one deployment concurrently while sharing per-caller task caches
 * and KIE rate limiters.
 */
export function createRemoteHandler(options: RemoteHandlerOptions = {}): RemoteHandler {
  const config = options.config ?? loadConfig();
  const registry = new TenantRegistry(config, options.maxTenants ?? MAX_TENANTS);
  const accessToken = options.accessToken ?? process.env.KIE_REMOTE_ACCESS_TOKEN?.trim() ?? undefined;
  const activeClosers = new Set<() => void>();

  /** Both endpoints take the same credentials: the relay gate, then the caller's own KIE key. */
  function authorize(req: IncomingMessage): { apiKey: string } | { status: number; message: string } {
    if (accessToken) {
      const provided = headerValue(req.headers["x-kie-access-token"])?.trim();
      if (!provided || !tokensEqual(accessToken, provided)) {
        return { status: 401, message: "Missing or invalid X-KIE-Access-Token header." };
      }
    }
    // Deliberately no fallback to a server-side key: the relay only ever spends the caller's credits.
    const apiKey = apiKeyFromHeaders(req.headers);
    if (!apiKey) {
      return {
        status: 401,
        message:
          "Missing KIE API key. Send your own key as `Authorization: Bearer <KIE_API_KEY>` or `X-KIE-API-Key: <KIE_API_KEY>`."
      };
    }
    return { apiKey };
  }

  const handle = (async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = parsePathname(req.url);
    if (!pathname) {
      sendRpcError(res, 400, "Invalid request URL.");
      return;
    }

    // A human who typed the bare hostname gets a page explaining what this is; every other path
    // stays a machine-facing JSON endpoint.
    if (pathname === LANDING_PATH && (req.method === "GET" || req.method === "HEAD")) {
      sendHtml(res, 200, landingPage(MCP_PATH), req.method === "GET");
      return;
    }

    if (pathname === HEALTH_PATH) {
      const shuttingDown = options.isShuttingDown?.() ?? false;
      sendJson(res, shuttingDown ? 503 : 200, {
        status: shuttingDown ? "shutting_down" : "ok",
        transport: "streamable-http",
        tenants: registry.size
      });
      return;
    }

    if (pathname !== MCP_PATH) {
      sendJson(res, 404, { error: `Not found. The MCP endpoint is ${MCP_PATH}.` });
      return;
    }

    // Stateless mode has no server-held session to resume or terminate.
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      sendRpcError(res, 405, "This MCP endpoint is stateless: use POST for every JSON-RPC message.");
      return;
    }

    if (options.isShuttingDown?.()) {
      sendRpcError(res, 503, "Relay is shutting down. Retry shortly.");
      return;
    }

    const auth = authorize(req);
    if ("status" in auth) {
      sendRpcError(res, auth.status, auth.message);
      return;
    }

    const contentType = headerValue(req.headers["content-type"])?.toLowerCase() ?? "";
    const mediaType = contentType.split(";", 1)[0].trim();
    if (mediaType !== "application/json") {
      sendRpcError(res, 415, "Unsupported Media Type: Content-Type must be application/json.");
      return;
    }

    const accept = headerValue(req.headers.accept)?.toLowerCase() ?? "";
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
      sendRpcError(res, 406, "Not Acceptable: Client must accept both application/json and text/event-stream.");
      return;
    }

    const apiKey = auth.apiKey;
    const leased = registry.acquire(apiKey);
    if (!leased) {
      sendRpcError(res, 503, "Relay capacity reached. Retry shortly.");
      return;
    }

    ensureResponseSecurityHeaders(res);

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    let server: ReturnType<typeof createKieMcpServer> | undefined;

    let closed = false;
    const closeOnce = () => {
      if (closed) return;
      closed = true;
      activeClosers.delete(closeOnce);
      leased.release();
      void transport.close().catch(() => undefined);
      if (server) {
        void server.close().catch(() => undefined);
      }
    };
    activeClosers.add(closeOnce);
    res.on("close", closeOnce);

    try {
      server = createKieMcpServer(
        tenantConfig(config, apiKey),
        options.fetchImpl,
        leased.tenant.store,
        leased.tenant.limiters
      );
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      captureException(error, { component: "remote" });
      if (!res.headersSent) {
        sendRpcError(res, 500, "Internal server error.");
      } else if (!res.writableEnded) {
        res.end();
      }
      closeOnce();
    }
  }) as RemoteHandler;

  handle.closeActiveConnections = () => {
    for (const close of [...activeClosers]) {
      close();
    }
  };

  return handle;
}
