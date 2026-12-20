import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";

const sentryMocks = vi.hoisted(() => ({
  init: vi.fn(),
  captureException: vi.fn(),
  flush: vi.fn(async () => true)
}));

vi.mock("@sentry/node", () => sentryMocks);

const originalDsn = process.env.SENTRY_DSN;
const originalEnv = process.env.SENTRY_ENVIRONMENT;
const originalNodeEnv = process.env.NODE_ENV;
const servers: Server[] = [];

beforeEach(() => {
  vi.resetModules();
  sentryMocks.init.mockClear();
  sentryMocks.captureException.mockClear();
  sentryMocks.flush.mockClear();
  delete process.env.SENTRY_DSN;
  delete process.env.SENTRY_ENVIRONMENT;
  process.env.NODE_ENV = "test";
});

afterEach(async () => {
  if (originalDsn === undefined) delete process.env.SENTRY_DSN;
  else process.env.SENTRY_DSN = originalDsn;
  if (originalEnv === undefined) delete process.env.SENTRY_ENVIRONMENT;
  else process.env.SENTRY_ENVIRONMENT = originalEnv;
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

describe("sentry helper", () => {
  it("stays disabled when SENTRY_DSN is unset or whitespace", async () => {
    const sentry = await import("../src/sentry.js");

    expect(sentry.initSentry()).toBe(false);
    process.env.SENTRY_DSN = "   ";
    expect(sentry.initSentry()).toBe(false);
    expect(sentry.isSentryEnabled()).toBe(false);
    sentry.captureException(new Error("boom"));
    await sentry.flushSentry();

    expect(sentryMocks.init).not.toHaveBeenCalled();
    expect(sentryMocks.captureException).not.toHaveBeenCalled();
    expect(sentryMocks.flush).not.toHaveBeenCalled();
  });

  it("initializes Sentry with privacy-safe defaults and falls back environment properly", async () => {
    process.env.SENTRY_DSN = "https://example@status.alfredomanresa.com/1";
    const sentry = await import("../src/sentry.js");

    expect(sentry.initSentry()).toBe(true);
    expect(sentry.initSentry()).toBe(true);
    expect(sentry.isSentryEnabled()).toBe(true);
    expect(sentryMocks.init).toHaveBeenCalledTimes(1);
    expect(sentryMocks.init).toHaveBeenCalledWith(
      expect.objectContaining({
        dsn: "https://example@status.alfredomanresa.com/1",
        environment: "test",
        tracesSampleRate: 0,
        sendDefaultPii: false,
        beforeSend: sentry.scrubEvent
      })
    );

    vi.resetModules();
    sentryMocks.init.mockClear();
    process.env.SENTRY_ENVIRONMENT = "staging";
    const sentryStaging = await import("../src/sentry.js");
    sentryStaging.initSentry();
    expect(sentryMocks.init).toHaveBeenCalledWith(expect.objectContaining({ environment: "staging" }));

    vi.resetModules();
    sentryMocks.init.mockClear();
    delete process.env.SENTRY_ENVIRONMENT;
    delete process.env.NODE_ENV;
    const sentryDefault = await import("../src/sentry.js");
    sentryDefault.initSentry();
    expect(sentryMocks.init).toHaveBeenCalledWith(expect.objectContaining({ environment: "production" }));
  });

  it("scrubs credential headers in beforeSend", async () => {
    const { scrubEvent } = await import("../src/sentry.js");
    const event = scrubEvent({
      request: {
        headers: {
          Authorization: "Bearer caller-secret",
          "X-KIE-API-Key": "secret-key",
          "X-KIE-Access-Token": "gate-secret",
          Cookie: "session=abc",
          "content-type": "application/json"
        }
      }
    } as never);

    expect(event.request?.headers).toEqual({
      "content-type": "application/json"
    });
  });

  it("captures unexpected tool errors while skipping caller and upstream API errors", async () => {
    process.env.SENTRY_DSN = "https://example@status.alfredomanresa.com/1";
    const sentry = await import("../src/sentry.js");
    const { KieApiError, KieError } = await import("../src/errors.js");
    sentry.initSentry();

    sentry.captureUnexpectedError(new KieError("bad input", { category: "input" }));
    sentry.captureUnexpectedError(new KieError("missing key", { category: "auth" }));
    sentry.captureUnexpectedError(new KieApiError("upstream 500", { status: 500 }));
    expect(sentryMocks.captureException).not.toHaveBeenCalled();

    const internal = new KieError("missing bundled doc", { category: "server" });
    const bug = new TypeError("unexpected null");
    sentry.captureUnexpectedError(internal, { component: "mcp-tool" });
    sentry.captureUnexpectedError(bug, { component: "mcp-tool" });
    expect(sentryMocks.captureException).toHaveBeenCalledTimes(2);
    expect(sentryMocks.captureException).toHaveBeenNthCalledWith(1, internal, { extra: { component: "mcp-tool" } });
    expect(sentryMocks.captureException).toHaveBeenNthCalledWith(2, bug, { extra: { component: "mcp-tool" } });
  });

  it("captures remote handler exceptions without altering the 500 JSON-RPC response", async () => {
    process.env.SENTRY_DSN = "https://example@status.alfredomanresa.com/1";
    const sentry = await import("../src/sentry.js");
    const { createRemoteHandler } = await import("../src/remote.js");
    sentry.initSentry();

    const handler = createRemoteHandler({
      config: { ...loadConfig(), docsDataDir: "/nonexistent/kie-catalog-dir" }
    });
    const server = createServer((req, res) => void handler(req, res));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer caller-key",
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "0" }
        }
      })
    });

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      error: { message: "Internal server error." }
    });
    expect(sentryMocks.captureException).toHaveBeenCalledTimes(1);
    expect(sentryMocks.captureException).toHaveBeenCalledWith(expect.any(Error), {
      extra: { component: "remote" }
    });
  });
});
