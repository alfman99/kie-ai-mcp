#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRemoteHandler, HEALTH_PATH, MCP_PATH, type RemoteHandlerOptions } from "./remote.js";
import { captureException, flushSentry, initSentry } from "./sentry.js";

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 15_000;

export function parsePort(rawPort: string | undefined): number {
  const value = (rawPort ?? "3000").trim();
  const parsed = /^\d+$/.test(value) ? Number.parseInt(value, 10) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid PORT "${rawPort ?? ""}". Set PORT to an integer between 1 and 65535.`);
  }
  return parsed;
}

export function createRelayServer(options: RemoteHandlerOptions & { shutdownTimeoutMs?: number } = {}): {
  server: Server;
  shutdown: () => Promise<void>;
  isShuttingDown: () => boolean;
} {
  let shuttingDown = false;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const handler = createRemoteHandler({
    ...options,
    isShuttingDown: () => shuttingDown || (options.isShuttingDown?.() ?? false)
  });

  const server = createServer((req, res) => {
    res.on("finish", () => {
      if (shuttingDown) {
        server.closeIdleConnections?.();
      }
    });
    void handler(req, res).catch((error) => {
      captureException(error, { component: "http-entry" });
      if (!res.headersSent) {
        const payload = JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error." },
          id: null
        });
        res.writeHead(500, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff"
        });
        res.end(payload);
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });

  // Bound incoming header/body reads against slow-body DoS while keeping long SSE streams open.
  server.requestTimeout = 60_000;
  server.timeout = 0;
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 61_000;

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = new Promise<void>((resolveShutdown) => {
      const forceClose = setTimeout(() => {
        handler.closeActiveConnections();
        server.closeAllConnections?.();
        resolveShutdown();
      }, shutdownTimeoutMs);
      forceClose.unref();
      server.close(() => {
        clearTimeout(forceClose);
        resolveShutdown();
      });
      server.closeIdleConnections?.();
    });
    return shutdownPromise;
  };

  return { server, shutdown, isShuttingDown: () => shuttingDown };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entry));
  } catch {
    return fileURLToPath(import.meta.url) === resolve(entry);
  }
}

if (isMainModule()) {
  initSentry();
  let port: number;
  try {
    port = parsePort(process.env.PORT);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  const host = process.env.HOST ?? "0.0.0.0";
  const { server, shutdown } = createRelayServer();

  server.listen(port, host, () => {
    console.log(`kie-ai-mcp listening on http://${host}:${port}${MCP_PATH} (health: ${HEALTH_PATH})`);
  });

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => {
      void shutdown()
        .then(() => flushSentry())
        .then(() => process.exit(0));
    });
  }
}
