import * as Sentry from "@sentry/node";
import packageJson from "../package.json" with { type: "json" };
import { classifyError, KieApiError } from "./errors.js";

const REDACTED_HEADERS = new Set([
  "authorization",
  "cookie",
  "x-kie-access-token",
  "x-kie-api-key"
]);

let enabled = false;

export function scrubEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  const headers = event.request?.headers;
  if (headers) {
    for (const key of Object.keys(headers)) {
      if (REDACTED_HEADERS.has(key.toLowerCase())) {
        delete headers[key];
      }
    }
  }
  return event;
}

export function initSentry(): boolean {
  if (enabled) {
    return true;
  }
  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn) {
    return false;
  }
  Sentry.init({
    dsn,
    environment: process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || "production",
    release: `kie-ai-mcp@${packageJson.version}`,
    tracesSampleRate: 0,
    sendDefaultPii: false,
    beforeSend: scrubEvent
  });
  enabled = true;
  return true;
}

export function isSentryEnabled(): boolean {
  return enabled;
}

export function captureException(error: unknown, context?: Record<string, unknown>): void {
  if (!enabled) {
    return;
  }
  Sentry.captureException(error, context ? { extra: context } : undefined);
}

export function captureUnexpectedError(error: unknown, context?: Record<string, unknown>): void {
  if (error instanceof KieApiError) {
    return;
  }
  const { category } = classifyError(error);
  if (category === "server" || category === "unknown") {
    captureException(error, context);
  }
}

export async function flushSentry(timeoutMs = 2000): Promise<void> {
  if (!enabled) {
    return;
  }
  try {
    await Sentry.flush(timeoutMs);
  } catch {
    // Shutdown must not fail because telemetry flush timed out or errored.
  }
}
