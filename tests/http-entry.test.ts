import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import process from "node:process";
import { describe, expect, it, vi } from "vitest";
import { createRelayServer, parsePort } from "../src/http-entry.js";

const entryPath = resolve(import.meta.dirname, "../src/http-entry.ts");

describe("parsePort", () => {
  it("accepts valid port numbers and defaults to 3000", () => {
    expect(parsePort(undefined)).toBe(3000);
    expect(parsePort("1")).toBe(1);
    expect(parsePort(" 8080 ")).toBe(8080);
    expect(parsePort("65535")).toBe(65535);
  });

  it.each(["", "0", "-1", "65536", "not-a-port", "3000abc"])("rejects invalid PORT %j", (raw) => {
    expect(() => parsePort(raw)).toThrow(/Invalid PORT/);
  });
});

describe("createRelayServer", () => {
  it("bounds incoming requestTimeout while keeping socket timeout unlimited for SSE streams", () => {
    const { server } = createRelayServer();
    expect(server.requestTimeout).toBe(60_000);
    expect(server.timeout).toBe(0);
  });

  it("drains cleanly before the shutdown deadline when active requests finish", async () => {
    let releaseUpstream: (() => void) | undefined;
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolveResponse) => {
          releaseUpstream = () =>
            resolveResponse(
              new Response(JSON.stringify({ code: 200, msg: "success", data: 100 }), {
                status: 200,
                headers: { "Content-Type": "application/json" }
              })
            );
        })
    ) as unknown as typeof fetch;

    const { server, shutdown, isShuttingDown } = createRelayServer({ fetchImpl, shutdownTimeoutMs: 5_000 });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const inFlight = fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: "Bearer clean-drain",
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "kie_get_credits", arguments: {} }
        })
      });
      await vi.waitFor(() => expect(releaseUpstream).toBeTypeOf("function"));

      const shutdownStarted = Date.now();
      const shutdownPromise = shutdown();
      expect(isShuttingDown()).toBe(true);

      releaseUpstream?.();
      const response = await inFlight;
      await response.text();
      expect(response.status).toBe(200);

      await shutdownPromise;
      expect(Date.now() - shutdownStarted).toBeLessThan(2_000);
    } finally {
      releaseUpstream?.();
      if (server.listening) {
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      }
    }
  });

  it("force-closes active streams at the drain deadline during shutdown", async () => {
    let releaseUpstream: (() => void) | undefined;
    const fetchImpl = vi.fn(
      (_url: URL | RequestInfo, init?: RequestInit) =>
        new Promise<Response>((resolveResponse, reject) => {
          releaseUpstream = () =>
            resolveResponse(
              new Response(JSON.stringify({ code: 200, msg: "success", data: 100 }), {
                status: 200,
                headers: { "Content-Type": "application/json" }
              })
            );
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
            once: true
          });
        })
    ) as unknown as typeof fetch;

    const { server, shutdown, isShuttingDown } = createRelayServer({ fetchImpl, shutdownTimeoutMs: 60 });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const okHealth = await fetch(`${baseUrl}/healthz`);
      expect(okHealth.status).toBe(200);
      expect(isShuttingDown()).toBe(false);

      // Start an active MCP call so shutdown has an open stream to drain/force-close.
      const inFlight = fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          authorization: "Bearer drain-tenant",
          "content-type": "application/json",
          accept: "application/json, text/event-stream"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "kie_get_credits", arguments: {} }
        })
      }).catch(() => undefined);
      await vi.waitFor(() => expect(releaseUpstream).toBeTypeOf("function"));

      const shutdownPromise = shutdown();
      expect(isShuttingDown()).toBe(true);
      await shutdownPromise;
      await inFlight;
    } finally {
      releaseUpstream?.();
      if (server.listening) {
        await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      }
    }
  });
});

describe("http-entry CLI", () => {
  it("exits with code 1 and a clear message when PORT is invalid", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", entryPath], {
      env: { ...process.env, PORT: "not-a-port", HOST: "127.0.0.1" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const code = await new Promise<number | null>((resolveExit, reject) => {
      child.once("exit", (exitCode) => resolveExit(exitCode));
      child.once("error", reject);
    });

    expect(code).toBe(1);
    expect(stderr).toContain("Invalid PORT");
  });
});
