import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { apiKeyFromHeaders, createRemoteHandler, TenantRegistry, tenantConfig } from "../src/remote.js";

function resolveDataDir(): string {
  return resolve(import.meta.dirname, "../src/data");
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

async function startServer(options: Parameters<typeof createRemoteHandler>[0] = {}): Promise<string> {
  const handler = createRemoteHandler(options);
  const server = createServer((req, res) => void handler(req, res));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "0" }
  }
};

async function postMcp(baseUrl: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers
    },
    body: JSON.stringify(body)
  });
}

/** The transport answers over SSE; pull the single JSON-RPC payload back out of the event stream. */
function parseSse(text: string): unknown {
  const line = text
    .split("\n")
    .find((entry) => entry.startsWith("data:"));
  return JSON.parse((line ?? text).replace(/^data:\s*/, ""));
}

describe("apiKeyFromHeaders", () => {
  it("reads a bearer token", () => {
    expect(apiKeyFromHeaders({ authorization: "Bearer secret-key" })).toBe("secret-key");
  });

  it("reads the explicit header", () => {
    expect(apiKeyFromHeaders({ "x-kie-api-key": "  other-key  " })).toBe("other-key");
  });

  it("returns undefined when no key is present", () => {
    expect(apiKeyFromHeaders({ authorization: "Basic abc" })).toBeUndefined();
  });
});

describe("tenantConfig", () => {
  it("applies the caller key and clears local filesystem access and server webhook HMAC keys", () => {
    const base = {
      ...loadConfig(),
      allowLocalFileUploads: true,
      localUploadRoot: "/srv/uploads",
      webhookHmacKey: "server-secret"
    };
    const scoped = tenantConfig(base, "caller-key");

    expect(scoped.apiKey).toBe("caller-key");
    expect(scoped.allowLocalFileUploads).toBe(false);
    expect(scoped.localUploadRoot).toBeUndefined();
    expect(scoped.webhookHmacKey).toBeUndefined();
  });
});

describe("TenantRegistry", () => {
  it("reuses one store per key and separates distinct keys", () => {
    const registry = new TenantRegistry(loadConfig());

    expect(registry.storeFor("a")).toBe(registry.storeFor("a"));
    expect(registry.storeFor("a")).not.toBe(registry.storeFor("b"));
    expect(registry.size).toBe(2);
  });

  it("evicts the least recently used idle tenant while preserving tenants with in-flight submissions", async () => {
    const registry = new TenantRegistry(loadConfig(), 2);
    const tenantA = registry.tenantFor("a");
    let releaseA: (() => void) | undefined;
    const inFlightA = tenantA.store.submitOnce("key:a", async () => {
      await new Promise<void>((resolve) => {
        releaseA = resolve;
      });
      return { taskId: "t_a", payload: {} };
    });
    await vi.waitFor(() => expect(releaseA).toBeTypeOf("function"));

    const tenantB = registry.tenantFor("b");
    const tenantC = registry.tenantFor("c");
    // A is oldest but has an in-flight submission, so idle tenant B is evicted instead.
    expect(registry.size).toBe(2);
    expect(registry.tenantFor("a")).toBe(tenantA);
    expect(registry.tenantFor("c")).toBe(tenantC);
    expect(registry.tenantFor("b")).not.toBe(tenantB);

    releaseA?.();
    await inFlightA;
  });

  it("protects active HTTP requests from eviction and refuses new keys when every slot is busy", () => {
    const registry = new TenantRegistry(loadConfig(), 2);
    const leaseA = registry.acquire("a");
    const leaseB = registry.acquire("b");
    expect(leaseA).toBeDefined();
    expect(leaseB).toBeDefined();

    // Both slots hold active requests, so a 3rd distinct key is rejected instead of evicting active traffic.
    expect(registry.acquire("c")).toBeUndefined();
    expect(registry.size).toBe(2);

    // Once A finishes its request, A becomes eligible for eviction and C succeeds.
    leaseA?.release();
    const leaseC = registry.acquire("c");
    expect(leaseC).toBeDefined();
    expect(registry.size).toBe(2);

    leaseB?.release();
    leaseC?.release();
  });
});

describe("createRemoteHandler", () => {
  it("serves a human-facing landing page at the root", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/`);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/text\/html/);
    // The two things a first-time visitor must not miss.
    expect(body).toContain("Unofficial project");
    expect(body).toContain("/mcp");
    expect(body).toContain("github.com/alfman99/kie-ai-mcp");
  });

  it("answers HEAD on the landing page without a body", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/`, { method: "HEAD" });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  it("does not expose the landing page as an MCP endpoint", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/`, { method: "POST" });

    expect(response.status).toBe(404);
  });

  it("serves a health check", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/healthz`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: "ok" });
  });

  it("rejects a request with no API key", async () => {
    const baseUrl = await startServer({ config: { ...loadConfig(), apiKey: undefined } });
    const response = await postMcp(baseUrl, INITIALIZE);

    expect(response.status).toBe(401);
    expect((await response.json()).error.message).toContain("Missing KIE API key");
  });

  it("rejects a request without the access token when one is configured", async () => {
    const baseUrl = await startServer({ accessToken: "gate" });
    const response = await postMcp(baseUrl, INITIALIZE, { authorization: "Bearer k" });

    expect(response.status).toBe(401);
  });

  it("completes a handshake and lists tools for a caller-supplied key", async () => {
    const baseUrl = await startServer({ config: { ...loadConfig(), apiKey: undefined } });

    const initialize = await postMcp(baseUrl, INITIALIZE, { authorization: "Bearer caller-key" });
    expect(initialize.status).toBe(200);
    expect(parseSse(await initialize.text())).toMatchObject({
      result: { serverInfo: { name: "kie-ai-mcp" } }
    });

    const tools = await postMcp(
      baseUrl,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { authorization: "Bearer caller-key" }
    );
    const payload = parseSse(await tools.text()) as { result: { tools: Array<{ name: string }> } };
    expect(payload.result.tools.map((tool) => tool.name)).toContain("kie_create_image");
  });

  it("rejects GET on the MCP endpoint because the deployment is stateless", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/mcp`);

    expect(response.status).toBe(405);
  });

  it("answers 400 instead of crashing on a protocol-relative // request path", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}//`);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      error: { message: "Invalid request URL." }
    });
  });

  it("sets security and cache-control headers on HTML and JSON responses", async () => {
    const baseUrl = await startServer();
    const landing = await fetch(`${baseUrl}/`);
    expect(landing.headers.get("x-content-type-options")).toBe("nosniff");
    expect(landing.headers.get("x-frame-options")).toBe("DENY");
    expect(landing.headers.get("referrer-policy")).toBe("no-referrer");
    expect(landing.headers.get("content-security-policy")).toContain("default-src 'none'");

    const health = await fetch(`${baseUrl}/healthz`);
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");
    expect(health.headers.get("cache-control")).toBe("no-store");

    const mcp = await postMcp(baseUrl, INITIALIZE, { authorization: "Bearer caller-key" });
    await mcp.text();
    expect(mcp.status).toBe(200);
    expect(mcp.headers.get("cache-control")).toContain("no-store");
    expect(mcp.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("rejects non-JSON and spoofed Content-Type POSTs to /mcp with 415 without creating a tenant entry", async () => {
    const baseUrl = await startServer();
    for (const contentType of ["text/plain", "text/plain; charset=application/json"]) {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { authorization: "Bearer probe-key", "content-type": contentType },
        body: "hello"
      });
      expect(response.status).toBe(415);
    }

    const health = (await (await fetch(`${baseUrl}/healthz`)).json()) as { tenants: number };
    expect(health.tenants).toBe(0);
  });

  it("rejects POST /mcp without an acceptable Accept header with 406 without creating a tenant entry", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer accept-test",
        "content-type": "application/json",
        accept: "text/plain"
      },
      body: JSON.stringify(INITIALIZE)
    });
    expect(response.status).toBe(406);

    const health = (await (await fetch(`${baseUrl}/healthz`)).json()) as { tenants: number };
    expect(health.tenants).toBe(0);
  });

  it("hides server filesystem catalog paths in kie_check_configuration on the hosted relay", async () => {
    const baseUrl = await startServer({
      config: { ...loadConfig(), docsDataDir: resolveDataDir() }
    });
    const response = await postMcp(
      baseUrl,
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "kie_check_configuration", arguments: {} } },
      { authorization: "Bearer caller-key" }
    );
    const payload = parseSse(await response.text()) as { result: { content: Array<{ text: string }> } };
    const cfg = JSON.parse(payload.result.content[0].text) as Record<string, unknown>;
    expect(cfg.docsCatalogSource).toBe("external");
    expect(cfg.docsDataDir).toBeUndefined();
  });

  it("handles a malformed Host header on /healthz and POST /mcp without crashing the server", async () => {
    const baseUrl = await startServer();
    const { port } = new URL(baseUrl);
    const healthStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: Number(port),
          path: "/healthz",
          method: "GET",
          headers: { host: "bad host:notaport" }
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", reject);
      req.end();
    });
    expect(healthStatus).toBe(200);

    const mcpStatus = await new Promise<number>((resolve, reject) => {
      const body = JSON.stringify(INITIALIZE);
      const req = httpRequest(
        {
          hostname: "127.0.0.1",
          port: Number(port),
          path: "/mcp",
          method: "POST",
          headers: {
            host: "bad host:notaport",
            authorization: "Bearer caller-key",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "content-length": Buffer.byteLength(body)
          }
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", reject);
      req.end(body);
    });
    expect(mcpStatus).toBe(400);
    // Confirm the server stays up and serves normal requests afterwards.
    expect((await fetch(`${baseUrl}/healthz`)).status).toBe(200);
  });

  it("returns a generic 500 JSON-RPC error when server creation throws on a bad external catalog", async () => {
    const baseUrl = await startServer({
      config: { ...loadConfig(), docsDataDir: "/nonexistent/kie-catalog-dir" }
    });
    const response = await postMcp(baseUrl, INITIALIZE, { authorization: "Bearer caller-key" });
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      jsonrpc: "2.0",
      error: { message: "Internal server error." }
    });
  });

  it("returns 503 when every tenant slot is actively in flight", async () => {
    let releaseFirst: (() => void) | undefined;
    const fetchImpl = async () => {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return new Response(JSON.stringify({ code: 200, msg: "success", data: 10 }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };
    const baseUrl = await startServer({ maxTenants: 1, fetchImpl });

    const inFlight = postMcp(
      baseUrl,
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "kie_get_credits", arguments: {} } },
      { authorization: "Bearer active-tenant" }
    );
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf("function"));

    const rejected = await postMcp(baseUrl, INITIALIZE, { authorization: "Bearer overflow-tenant" });
    expect(rejected.status).toBe(503);

    releaseFirst?.();
    const ok = await inFlight;
    await ok.text();
    expect(ok.status).toBe(200);
  });

  it("answers 503 on /healthz and POST /mcp while shutting down", async () => {
    let draining = false;
    const baseUrl = await startServer({ isShuttingDown: () => draining });
    expect((await fetch(`${baseUrl}/healthz`)).status).toBe(200);

    draining = true;
    const health = await fetch(`${baseUrl}/healthz`);
    expect(health.status).toBe(503);
    await expect(health.json()).resolves.toMatchObject({ status: "shutting_down" });

    const mcp = await postMcp(baseUrl, INITIALIZE, { authorization: "Bearer caller-key" });
    expect(mcp.status).toBe(503);
  });

  it("accepts the configured access token and rejects wrong tokens in constant time", async () => {
    const baseUrl = await startServer({ accessToken: "secret-gate-token" });
    const wrongSameLen = await postMcp(baseUrl, INITIALIZE, {
      authorization: "Bearer k",
      "x-kie-access-token": "secret-gate-tokeX"
    });
    expect(wrongSameLen.status).toBe(401);

    const valid = await postMcp(baseUrl, INITIALIZE, {
      authorization: "Bearer k",
      "x-kie-access-token": "secret-gate-token"
    });
    expect(valid.status).toBe(200);
  });

  it("shares the generation rate limiter across separate HTTP POSTs for the same tenant", async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return new Response(JSON.stringify({ code: 200, msg: "success", data: { taskId: `t_${calls}` } }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };
    const baseUrl = await startServer({
      config: {
        ...loadConfig(),
        apiKey: undefined,
        generationRateLimit: 2,
        generationRateWindowMs: 800,
        generationMaxRetries: 0
      },
      fetchImpl
    });

    const callCreate = (id: number) =>
      postMcp(
        baseUrl,
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "kie_market_create_task",
            arguments: { model: "qwen2/text-to-image", input: { prompt: `shot ${id}` } }
          }
        },
        { authorization: "Bearer tenant-a" }
      );

    const pending = [callCreate(1), callCreate(2), callCreate(3)];
    await vi.waitFor(() => expect(calls).toBe(2));
    // Give any runaway 3rd call a brief chance to fire inside the 250ms window.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(calls).toBe(2);

    const responses = await Promise.all(pending);
    const bodies = await Promise.all(responses.map((res) => res.text()));
    expect(responses.every((res) => res.status === 200)).toBe(true);
    expect(bodies.every((body) => body.includes("taskId"))).toBe(true);
    expect(calls).toBe(3);
  });

  it("shares the concurrency gate across separate HTTP POSTs for the same tenant", async () => {
    let inFlight = 0;
    let peak = 0;
    let releaseFirst: (() => void) | undefined;
    const fetchImpl = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      if (!releaseFirst) {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      inFlight -= 1;
      return new Response(JSON.stringify({ code: 200, msg: "success", data: 100 }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    };
    const baseUrl = await startServer({
      config: { ...loadConfig(), apiKey: undefined, maxConcurrentRequests: 1 },
      fetchImpl
    });

    const callCredits = (id: number) =>
      postMcp(
        baseUrl,
        { jsonrpc: "2.0", id, method: "tools/call", params: { name: "kie_get_credits", arguments: {} } },
        { authorization: "Bearer tenant-gate" }
      );

    const p1 = callCredits(1);
    const p2 = callCredits(2);
    await vi.waitFor(() => expect(releaseFirst).toBeTypeOf("function"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(peak).toBe(1);

    releaseFirst?.();
    const responses = await Promise.all([p1, p2]);
    await Promise.all(responses.map((res) => res.text()));
    expect(peak).toBe(1);
  });
});

describe("agent-facing upload guidance", () => {
  it("points the agent at KIE's own upload API in the initialize instructions", async () => {
    const baseUrl = await startServer();
    const response = await postMcp(baseUrl, INITIALIZE, { authorization: "Bearer caller-key" });
    const payload = parseSse(await response.text()) as { result: { instructions: string } };

    expect(payload.result.instructions).toContain("https://kieai.redpandaai.co/api/file-stream-upload");
    expect(payload.result.instructions).toContain("-F file=@");
    expect(payload.result.instructions).toContain("cannot read your disk");
    // The relay is not in the path: it has the same key the agent does, so a hop through it buys nothing.
    expect(payload.result.instructions).not.toContain(baseUrl);
  });

  it("answers a local_file attempt with the working command instead of an env var", async () => {
    const baseUrl = await startServer();
    const headers = { authorization: "Bearer caller-key" };
    await postMcp(baseUrl, INITIALIZE, headers);
    const response = await postMcp(
      baseUrl,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "kie_upload_media", arguments: { sourceType: "local_file", source: "/etc/passwd" } }
      },
      headers
    );
    const payload = parseSse(await response.text()) as {
      result: { isError?: boolean; content: { text: string }[] };
    };

    expect(payload.result.isError).toBe(true);
    const text = payload.result.content.map((entry) => entry.text).join(" ");
    expect(text).toContain("https://kieai.redpandaai.co/api/file-stream-upload");
    expect(text).not.toContain("KIE_ALLOW_LOCAL_FILE_UPLOADS");

    // Classified as caller input, so the agent is not told to retry a call that can never succeed.
    const reported = JSON.parse(text) as { category: string; retryable: boolean };
    expect(reported.category).toBe("input");
    expect(reported.retryable).toBe(false);
  });

  it("marks tenants as remote, and leaves a plain stdio config alone", () => {
    expect(tenantConfig(loadConfig(), "caller-key").remoteRelay).toBe(true);
    expect(loadConfig().remoteRelay).toBeUndefined();
  });

  it("has no upload endpoint of its own", async () => {
    const baseUrl = await startServer();
    const response = await fetch(`${baseUrl}/upload`, { method: "POST" });
    expect(response.status).toBe(404);
  });
});
