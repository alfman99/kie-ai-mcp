import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import packageJson from "../package.json" with { type: "json" };
import { loadConfig, pollPlanFromConfig, requireApiKey } from "./config.js";
import { KieError, normalizeError } from "./errors.js";
import { registerFriendlyTools } from "./friendly-tools.js";
import { KieHttpClient, type SharedHttpLimiters } from "./http.js";
import { createMarketTask, extractTaskId } from "./market.js";
import {
  findProductOperation,
  getProductOperationSchema,
  productOperations,
  validateProductOperationInput
} from "./products.js";
import {
  compactMarketModelRecord,
  findMarketModel,
  loadCatalogRegistry,
  MODEL_CATEGORIES,
  resolveCanonicalMarketModel,
  searchMarketModels,
  suggestMarketModels
} from "./registry.js";
import { captureUnexpectedError } from "./sentry.js";
import { submissionFingerprint, TaskStore } from "./task-store.js";
import { getMarketTask, waitForMarketTask } from "./task.js";
import type { KieConfig } from "./types.js";
import { verifyWebhookSignature } from "./webhook.js";

type ToolResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

const JsonRecordSchema = z.record(z.string(), z.unknown());
const ModelCategorySchema = z.enum(MODEL_CATEGORIES);
const HttpUrlSchema = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), "Use an http:// or https:// URL.");
const UploadPathSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.endsWith("/") &&
      value.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== ".."),
    "Use a relative upload path without empty, current-directory, or parent-directory segments."
  );

function localReadOnlyAnnotations(title: string) {
  return { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
}

function remoteReadOnlyAnnotations(title: string) {
  return { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
}

function remoteActionAnnotations(title: string) {
  return { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
}

/**
 * What to tell an agent that reached for a local file and cannot have one.
 *
 * On the hosted relay this is not a misconfiguration to fix but a fact of the deployment, so the
 * message hands over the working command instead of an env var the caller cannot set.
 */
function localFileUploadHelp(config: KieConfig): string {
  if (config.remoteRelay) {
    return [
      'This server is remote and cannot read your disk, so it does not support sourceType "local_file".',
      `Send the file to KIE yourself with the same key you connect with: curl -X POST "${config.uploadBaseUrl}/api/file-stream-upload" -H "Authorization: Bearer $KIE_API_KEY" -F file=@/absolute/path/media.png -F uploadPath=agent-uploads`,
      "The response carries a downloadUrl you can pass straight to a create tool.",
      "Do not fall back to base64 for anything but tiny files."
    ].join(" ");
  }
  return "Local file uploads are disabled. Set KIE_ALLOW_LOCAL_FILE_UPLOADS=true and choose KIE_LOCAL_UPLOAD_ROOT to opt in.";
}

function jsonResult(value: unknown): ToolResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(value)
      }
    ]
  };
}

function errorResult(error: unknown): ToolResult {
  captureUnexpectedError(error, { component: "mcp-tool" });
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(normalizeError(error))
      }
    ]
  };
}

async function safeTool(handler: () => Promise<unknown> | unknown): Promise<ToolResult> {
  try {
    return jsonResult(await handler());
  } catch (error) {
    return errorResult(error);
  }
}

function dataPathCandidates(fileName: string, docsDataDir?: string): string[] {
  if (docsDataDir) {
    return [join(docsDataDir, fileName)];
  }
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    join(here, "data", fileName),
    join(here, "../../src/data", fileName),
    join(process.cwd(), "src/data", fileName)
  ];
}

async function readDataFile(fileName: string, docsDataDir?: string): Promise<string> {
  const candidates = dataPathCandidates(fileName, docsDataDir);
  let lastError: unknown;

  for (const candidate of candidates) {
    try {
      return await readFile(candidate, "utf8");
    } catch (error) {
      lastError = error;
    }
  }

  throw new KieError(`Unable to read documentation resource ${fileName}.`, {
    category: "server",
    retryable: false,
    cause: lastError
  });
}

function addDocsResource(
  server: McpServer,
  name: string,
  uri: string,
  title: string,
  fileName: string,
  mimeType: string,
  docsDataDir?: string
): void {
  server.registerResource(
    name,
    uri,
    {
      title,
      mimeType,
      description: `Bundled KIE.AI documentation artifact: ${title}`
    },
    async (resourceUri) => ({
      contents: [
        {
          uri: resourceUri.href,
          mimeType,
          text: await readDataFile(fileName, docsDataDir)
        }
      ]
    })
  );
}

function makeClient(
  config: KieConfig,
  fetchImpl?: typeof fetch,
  sharedLimiters?: SharedHttpLimiters
): KieHttpClient {
  return new KieHttpClient(config, fetchImpl, sharedLimiters);
}

export function createKieMcpServer(
  config: KieConfig = loadConfig(),
  fetchImpl?: typeof fetch,
  /**
   * Reuse an existing task store. The remote transport builds one server per HTTP request, so the
   * idempotency and result caches have to outlive the request that created them.
   */
  existingStore?: TaskStore,
  /**
   * Reuse per-tenant concurrency and generation rate limiters across stateless HTTP requests.
   */
  sharedLimiters?: SharedHttpLimiters
): McpServer {
  const client = makeClient(config, fetchImpl, sharedLimiters);
  const advancedTools = config.toolProfile === "full";
  const store =
    existingStore ??
    new TaskStore({
      submissionTtlMs: config.submissionTtlMs ?? 30 * 60 * 1000,
      resultTtlMs: config.resultCacheTtlMs ?? 30 * 60 * 1000,
      maxEntries: 500
    });
  if (!fetchImpl && config.apiKey && config.prewarmConnection !== false) {
    // Open the TLS connection while the client is still negotiating, so the first real call does
    // not pay for DNS, TCP, and the handshake.
    void fetch(config.apiBaseUrl, { method: "HEAD" }).catch(() => undefined);
  }
  const catalogs = loadCatalogRegistry(config.docsDataDir);
  const { docsManifest, endpointMentionIndex, marketModels, openapiEndpointCatalog } = catalogs;
  const server = new McpServer(
    {
      name: "kie-ai-mcp",
      version: packageJson.version
    },
    {
      instructions: [
        "KIE media generation. Most requests need four tools: kie_create_image (GPT Image 2/2.5/2.6, Seedream 5.5/5.0), kie_create_video (Seedance 2/2.5, Wan 3.0, Gemini Omni 1.1/1.2) and kie_create_speech (ElevenLabs Turbo 2.5 and V4) to submit, kie_get_creation to collect.",
        "Batch: each create tool takes a `jobs` array. Put every independent asset in ONE call so they run in parallel; never call a create tool once per asset. Pass every pending task ID to kie_get_creation in one call too. Finished tasks are cached, so checking again is free.",
        "Wait: videos take minutes, so kie_create_video returns task IDs right away; collect them with kie_get_creation. Images and speech wait by default and usually return media URLs in the same call.",
        "Errors carry category (errorCategory on creation rows), retryable and nextStep. Branch on those, not on the message, and retry only when retryable is true. A timeout during polling means the task is still running: collect it with kie_get_creation, never submit it again.",
        "For automated or retried steps pass idempotencyKey on any create tool or kie_market_create_task; the same key returns the original task instead of paying for a second generation.",
        "Reference media must be a URL. Use kie_upload_media to turn a local file or base64 data into one.",
        ...(config.remoteRelay
          ? [
              `This server is remote and cannot read your disk, so kie_upload_media has no local_file option here. Upload the file to KIE yourself with the same key you connect with: \`curl -X POST "${config.uploadBaseUrl}/api/file-stream-upload" -H "Authorization: Bearer $KIE_API_KEY" -F file=@/path/to/media.png -F uploadPath=agent-uploads\`, then pass downloadUrl from the response to a create tool. Never read a file and paste it as base64 into a tool call: a 1MB image costs roughly 350k tokens and will not fit.`
            ]
          : []),
        "Cheapest smoke test: model bytedance/seedance-2-mini, 480p, 4 seconds, generateAudio false.",
        "For any other model (such as Kling, Flux, Suno, Veo, LTX, Topaz, or Seed Audio), search with kie_market_list_models (supports multi-word search and category filter), read its compact schema and exampleInput with kie_market_get_model_schema, submit with kie_market_create_task and collect with kie_get_creation.",
        "Reply with a short status, the task IDs and direct media links."
      ].join("\n")
    }
  );

  addDocsResource(
    server,
    "kie-docs-manifest",
    "kie://docs/manifest",
    "KIE.AI Documentation Snapshot Manifest",
    "docs_manifest.json",
    "application/json",
    config.docsDataDir
  );
  addDocsResource(
    server,
    "kie-docs-analysis",
    "kie://docs/analysis",
    "KIE.AI Documentation Snapshot",
    "ANALYSIS.md",
    "text/markdown",
    config.docsDataDir
  );
  addDocsResource(
    server,
    "kie-openapi-catalog",
    "kie://docs/openapi-catalog",
    "KIE.AI OpenAPI Catalog",
    "openapi_endpoint_catalog.json",
    "application/json",
    config.docsDataDir
  );
  addDocsResource(
    server,
    "kie-market-model-registry",
    "kie://docs/market-model-registry",
    "KIE.AI Market Model Registry",
    "market_model_registry.json",
    "application/json",
    config.docsDataDir
  );
  addDocsResource(
    server,
    "kie-endpoint-index",
    "kie://docs/endpoint-index",
    "KIE.AI Endpoint Index",
    "endpoint_index.json",
    "application/json",
    config.docsDataDir
  );

  registerFriendlyTools({ server, client, config, marketModels, store });

  server.registerTool(
    "kie_get_credits",
    {
      title: "Get KIE Credits",
      description: "Return the current KIE.AI credit balance for the configured API key.",
      annotations: remoteReadOnlyAnnotations("Get KIE Credits")
    },
    async (extra) =>
      safeTool(() =>
        client.requestJson({
          method: "GET",
          path: "/api/v1/chat/credit",
          signal: extra.signal
        })
      )
  );

  server.registerTool(
    "kie_get_download_url",
    {
      title: "Get KIE Download URL",
      description:
        "Convert a KIE-generated file URL into a temporary direct download URL. The returned link expires 20 minutes after it is issued, so fetch it immediately rather than storing it.",
      inputSchema: {
        url: HttpUrlSchema.describe("A KIE-generated media/file URL.")
      },
      annotations: remoteReadOnlyAnnotations("Get KIE Download URL")
    },
    async ({ url }, extra) =>
      safeTool(() =>
        client.requestJson({
          method: "POST",
          path: "/api/v1/common/download-url",
          body: { url },
          signal: extra.signal
        })
      )
  );

  server.registerTool(
    "kie_upload_media",
    {
      title: "Upload Media With KIE",
      description: [
        "Upload a local file, public URL or base64 data to KIE's own temporary file storage and get back a URL to pass to a create tool.",
        "No third-party storage is used. KIE deletes uploads after 3 days.",
        "Use base64 only for small files; upload anything over 10MB as a file. A URL source must be publicly reachable, download within 30 seconds, and stay under about 100MB.",
        ...(config.remoteRelay
          ? [
              `sourceType "local_file" is unavailable on this remote server, which cannot read your disk. Upload the file to KIE yourself: curl -X POST "${config.uploadBaseUrl}/api/file-stream-upload" -H "Authorization: Bearer $KIE_API_KEY" -F file=@/absolute/path/media.png -F uploadPath=agent-uploads`
            ]
          : [])
      ].join(" "),
      inputSchema: {
        sourceType: z.enum(["local_file", "url", "base64"]),
        source: z.string().min(1).describe("Absolute local path, public HTTP(S) URL, raw base64, or a base64 data URL."),
        uploadPath: UploadPathSchema.default("agent-uploads"),
        fileName: z.string().min(1).optional()
      },
      annotations: remoteActionAnnotations("Upload Media With KIE")
    },
    async ({ sourceType, source, uploadPath, fileName }, extra) =>
      safeTool(() => {
        if (sourceType === "local_file") {
          if (!config.allowLocalFileUploads) {
            throw new KieError(localFileUploadHelp(config), { category: "input" });
          }
          return client.uploadFileStream({ filePath: source, uploadPath, fileName, signal: extra.signal });
        }
        if (sourceType === "url") {
          let fileUrl: URL;
          try {
            fileUrl = new URL(source);
          } catch {
            throw new KieError("URL media uploads require a valid HTTP or HTTPS URL.", { category: "input" });
          }
          if (fileUrl.protocol !== "http:" && fileUrl.protocol !== "https:") {
            throw new KieError("URL media uploads require an HTTP or HTTPS source.", { category: "input" });
          }
          return client.requestJson({
            baseUrl: config.uploadBaseUrl,
            method: "POST",
            path: "/api/file-url-upload",
            body: { fileUrl: source, uploadPath, fileName },
            signal: extra.signal,
            timeoutMs: Math.max(pollPlanFromConfig(config).requestTimeoutMs, 60_000)
          });
        }
        return client.requestJson({
          baseUrl: config.uploadBaseUrl,
          method: "POST",
          path: "/api/file-base64-upload",
          body: { base64Data: source, uploadPath, fileName },
          signal: extra.signal,
          timeoutMs: Math.max(pollPlanFromConfig(config).requestTimeoutMs, 60_000)
        });
      })
  );

  // Advanced surface. kie_upload_media already covers URL, base64, and local-file uploads, so the
  // three transport-specific tools only add tool-selection ambiguity on the default profile.
  if (advancedTools) {
    server.registerTool(
      "kie_upload_file_from_url",
      {
        title: "Upload File From URL",
        description:
          "Ask KIE to download a remote URL into temporary upload storage. The URL must be publicly reachable within a 30 second download timeout, the recommended ceiling is 100MB, and the stored file is deleted after 3 days.",
        inputSchema: {
          fileUrl: HttpUrlSchema,
          uploadPath: UploadPathSchema,
          fileName: z.string().optional()
        },
        annotations: remoteActionAnnotations("Upload File From URL")
      },
      async ({ fileUrl, uploadPath, fileName }, extra) =>
        safeTool(() =>
          client.requestJson({
            baseUrl: config.uploadBaseUrl,
            method: "POST",
            path: "/api/file-url-upload",
            body: { fileUrl, uploadPath, fileName },
            signal: extra.signal,
            timeoutMs: Math.max(pollPlanFromConfig(config).requestTimeoutMs, 60_000)
          })
        )
    );

    server.registerTool(
      "kie_upload_file_base64",
      {
        title: "Upload Base64 File",
        description:
          "Upload base64 file data into KIE temporary upload storage. Accepts a plain base64 string or a data URL. Recommended for small files only; base64 adds about 33% overhead, so use the stream upload above 10MB. The stored file is deleted after 3 days.",
        inputSchema: {
          base64Data: z.string().min(1),
          uploadPath: UploadPathSchema,
          fileName: z.string().optional()
        },
        annotations: remoteActionAnnotations("Upload Base64 File")
      },
      async ({ base64Data, uploadPath, fileName }, extra) =>
        safeTool(() =>
          client.requestJson({
            baseUrl: config.uploadBaseUrl,
            method: "POST",
            path: "/api/file-base64-upload",
            body: { base64Data, uploadPath, fileName },
            signal: extra.signal,
            timeoutMs: Math.max(pollPlanFromConfig(config).requestTimeoutMs, 60_000)
          })
        )
    );

    server.registerTool(
      "kie_upload_file_stream",
      {
        title: "Upload Local File Stream",
        description:
          "Upload a local file inside KIE_LOCAL_UPLOAD_ROOT to KIE temporary storage using multipart form data. Preferred for files over 10MB. Disabled by default for safety. The stored file is deleted after 3 days.",
        inputSchema: {
          filePath: z.string().min(1),
          uploadPath: UploadPathSchema,
          fileName: z.string().optional()
        },
        annotations: remoteActionAnnotations("Upload Local File Stream")
      },
      async ({ filePath, uploadPath, fileName }, extra) =>
        safeTool(() => {
          if (!config.allowLocalFileUploads) {
            throw new KieError(localFileUploadHelp(config), { category: "input" });
          }
          return client.uploadFileStream({ filePath, uploadPath, fileName, signal: extra.signal });
        })
    );
  }

  server.registerTool(
    "kie_market_list_models",
    {
      title: "List KIE Market Models",
      description:
        "Search or list docs-derived model records for the unified Market createTask endpoint. Supports multi-word ranked search (such as \"kling video\", \"seedream 5.5\", or \"suno music\"), category filtering, and pagination.",
      inputSchema: {
        search: z.string().optional().describe("Model name, provider, or keywords (multi-word queries match all terms)."),
        category: ModelCategorySchema.optional().describe("Optional media category filter."),
        offset: z.number().int().min(0).default(0).describe("Pagination offset into matching models."),
        limit: z.number().int().positive().max(500).default(25).describe("Maximum models to return (default 25).")
      },
      annotations: localReadOnlyAnnotations("List KIE Market Models")
    },
    async ({ search, category, offset, limit }) =>
      safeTool(() => {
        const result = searchMarketModels({ records: marketModels, search, category, offset, limit });
        return {
          count: result.models.length,
          totalMatches: result.totalMatches,
          totalKnownModels: marketModels.length,
          offset,
          hasMore: result.hasMore,
          models: result.models
        };
      })
  );

  server.registerTool(
    "kie_market_get_model_schema",
    {
      title: "Get KIE Market Model Schema",
      description:
        "Return compact docs-derived input schema metadata and a starter exampleInput skeleton for a Market model value.",
      inputSchema: {
        model: z.string().min(1)
      },
      annotations: localReadOnlyAnnotations("Get KIE Market Model Schema")
    },
    async ({ model }) =>
      safeTool(() => {
        const record = findMarketModel(model, marketModels);
        if (!record) {
          const suggestions = suggestMarketModels(model, marketModels);
          const hint =
            suggestions.length > 0
              ? ` Closest matches: ${suggestions.join(", ")}.`
              : " Call kie_market_list_models to search available models.";
          throw new KieError(`Unknown Market model in local registry: ${model}.${hint}`, { category: "input" });
        }
        return compactMarketModelRecord(record);
      })
  );

  server.registerTool(
    "kie_market_create_task",
    {
      title: "Create KIE Market Task",
      description:
        "Submit a task for any KIE Market model, including models the create tools do not offer. Find the model with kie_market_list_models and its inputs with kie_market_get_model_schema first. Pass idempotencyKey when retrying automated steps so the same key replays the original task. Returns a task ID; collect it with kie_get_creation.",
      inputSchema: {
        model: z.string().min(1),
        input: JsonRecordSchema.default({}),
        callBackUrl: HttpUrlSchema.optional(),
        idempotencyKey: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe(
            "Stable key identifying this submission. Reusing the key replays the original task instead of paying twice."
          ),
        validateKnownModel: z
          .boolean()
          .default(true)
          .describe("Validate against the bundled official schema. Disable only for intentional forward compatibility.")
      },
      annotations: remoteActionAnnotations("Create KIE Market Task")
    },
    async ({ model, input, callBackUrl, idempotencyKey, validateKnownModel }, extra) =>
      safeTool(async () => {
        const canonicalModel = resolveCanonicalMarketModel(model, marketModels);
        const fingerprint = idempotencyKey
          ? submissionFingerprint({
              model: canonicalModel,
              input,
              idempotencyKey: `market:${canonicalModel}:${idempotencyKey}`
            })
          : undefined;
        const submission = await store.submitOnce(
          fingerprint,
          async (sharedSignal) => {
            const payload = await createMarketTask({
              client,
              model: canonicalModel,
              input,
              callBackUrl,
              validateKnownModel,
              marketModels,
              signal: sharedSignal
            });
            return { taskId: extractTaskId(payload), payload };
          },
          extra.signal
        );
        const raw = submission.payload;
        const taskId = submission.taskId;
        const extras = {
          ...(taskId ? { taskId } : {}),
          ...(submission.deduplicated ? { deduplicated: true } : {}),
          ...(taskId ? { nextStep: "Call kie_get_creation with this taskId to retrieve the result." } : {})
        };
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          return { ...(raw as Record<string, unknown>), ...extras };
        }
        return { payload: raw, ...extras };
      })
  );

  // Advanced surface. kie_get_creation covers status and waiting; the product and webhook tools
  // are escape hatches that most callers never need.
  if (advancedTools) {
    server.registerTool(
      "kie_market_get_task",
      {
        title: "Get KIE Market Task",
        description: "Poll the unified Market task status endpoint once.",
        inputSchema: {
          taskId: z.string().min(1)
        },
        annotations: remoteReadOnlyAnnotations("Get KIE Market Task")
      },
      async ({ taskId }, extra) =>
        safeTool(() => getMarketTask(client, taskId, extra.signal, pollPlanFromConfig(config).requestTimeoutMs))
    );

    server.registerTool(
      "kie_market_wait_for_task",
      {
        title: "Wait For KIE Market Task",
        description: "Poll the unified Market task endpoint until a terminal status or timeout.",
        inputSchema: {
          taskId: z.string().min(1),
          intervalMs: z.number().int().positive().max(60000).optional(),
          timeoutMs: z.number().int().positive().max(60 * 60 * 1000).optional()
        },
        annotations: remoteReadOnlyAnnotations("Wait For KIE Market Task")
      },
      async ({ taskId, intervalMs, timeoutMs }, extra) =>
        safeTool(() => {
          const plan = pollPlanFromConfig(config, intervalMs);
          return waitForMarketTask({
            client,
            taskId,
            intervalMs: plan.intervalMs,
            timeoutMs: timeoutMs ?? config.pollTimeoutMs,
            plan,
            store,
            signal: extra.signal
          });
        })
    );

    server.registerTool(
      "kie_verify_webhook_signature",
      {
        title: "Verify KIE Webhook Signature",
        description: "Verify KIE webhook HMAC-SHA256 signature headers against a callback payload.",
        inputSchema: {
          payload: z.unknown(),
          timestamp: z.union([z.string(), z.number()]),
          signature: z.string().min(1),
          webhookHmacKey: z.string().optional()
        },
        annotations: localReadOnlyAnnotations("Verify KIE Webhook Signature")
      },
      async ({ payload, timestamp, signature, webhookHmacKey }) =>
        safeTool(() => {
          const key = webhookHmacKey ?? config.webhookHmacKey;
          if (!key) {
            throw new KieError("A webhook HMAC key is required via argument or KIE_WEBHOOK_HMAC_KEY.", {
              category: "input"
            });
          }
          return verifyWebhookSignature({ payload, timestamp, signature, key });
        })
    );

    server.registerTool(
      "kie_product_list_operations",
      {
        title: "List KIE Product Operations",
        description: "List product-specific operation names supported by kie_product_api_call.",
        inputSchema: {
          family: z.string().optional()
        },
        annotations: localReadOnlyAnnotations("List KIE Product Operations")
      },
      async ({ family }) =>
        safeTool(() => ({
          operations: productOperations.filter((operation) => !family || operation.family === family)
        }))
    );

    server.registerTool(
      "kie_product_get_operation_schema",
      {
        title: "Get KIE Product Operation Schema",
        description:
          "Return the complete official docs-derived endpoint schema and source URL for a supported product-specific operation.",
        inputSchema: {
          family: z.string().min(1),
          operation: z.string().min(1)
        },
        annotations: localReadOnlyAnnotations("Get KIE Product Operation Schema")
      },
      async ({ family, operation }) =>
        safeTool(() => {
          const productOperation = findProductOperation(family, operation);
          if (!productOperation) {
            throw new KieError(`Unknown product operation: ${family}/${operation}`, { category: "input" });
          }
          return getProductOperationSchema(productOperation, openapiEndpointCatalog);
        })
    );

    server.registerTool(
      "kie_product_api_call",
      {
        title: "Call KIE Product API",
        description: "Call a documented product-specific KIE API operation for 4o Image, Flux Kontext, Runway/Aleph, Suno, or Veo3.1.",
        inputSchema: {
          family: z.string().min(1),
          operation: z.string().min(1),
          query: JsonRecordSchema.default({}),
          body: z.unknown().optional()
        },
        annotations: remoteActionAnnotations("Call KIE Product API")
      },
      async ({ family, operation, query, body }, extra) =>
        safeTool(() => {
          const productOperation = findProductOperation(family, operation);
          if (!productOperation) {
            throw new KieError(`Unknown product operation: ${family}/${operation}`, { category: "input" });
          }
          validateProductOperationInput({
            productOperation,
            query,
            body,
            catalog: openapiEndpointCatalog
          });

          return client.requestJson({
            method: productOperation.method,
            path: productOperation.path,
            query: productOperation.method === "GET" ? (query as Record<string, string | number | boolean | undefined>) : undefined,
            body: productOperation.method === "POST" ? body ?? {} : undefined,
            signal: extra.signal,
            // Product endpoints that create a task are metered against the same account-wide
            // generation budget as the Market createTask endpoint.
            ...(productOperation.creates ? { rateLimitClass: "generation" as const } : {})
          });
        })
    );

    server.registerTool(
      "kie_get_local_catalogs",
      {
        title: "Get Local KIE Catalogs",
        description: "Return the official-docs snapshot provenance and local catalog summaries without calling KIE.",
        inputSchema: {
          includeFullCatalogs: z.boolean().default(false)
        },
        annotations: localReadOnlyAnnotations("Get Local KIE Catalogs")
      },
      async ({ includeFullCatalogs }) =>
        safeTool(() => ({
          marketModelCount: marketModels.length,
          productOperationCount: productOperations.length,
          catalogSource: catalogs.source,
          catalogDataDirectory: config.remoteRelay ? undefined : catalogs.dataDirectory,
          snapshot: docsManifest,
          resources: [
            "kie://docs/manifest",
            "kie://docs/analysis",
            "kie://docs/openapi-catalog",
            "kie://docs/market-model-registry",
            "kie://docs/endpoint-index"
          ],
          productFamilies: [...new Set(productOperations.map((operation) => operation.family))],
          ...(includeFullCatalogs
            ? {
                openapiEndpointCatalog,
                endpointMentionIndex
              }
            : {})
        }))
    );
  }

  server.registerTool(
    "kie_check_configuration",
    {
      title: "Check KIE MCP Configuration",
      description: "Check which environment-backed KIE settings are currently available without revealing secrets.",
      annotations: localReadOnlyAnnotations("Check KIE MCP Configuration")
    },
    async () =>
      safeTool(() => ({
        hasApiKey: Boolean(config.apiKey),
        apiBaseUrl: config.apiBaseUrl,
        uploadBaseUrl: config.uploadBaseUrl,
        hasWebhookHmacKey: Boolean(config.webhookHmacKey),
        pollIntervalMs: config.pollIntervalMs,
        pollTimeoutMs: config.pollTimeoutMs,
        pollPlan: pollPlanFromConfig(config),
        maxConcurrentRequests: config.maxConcurrentRequests,
        toolProfile: config.toolProfile ?? "standard",
        cache: store.stats(),
        allowLocalFileUploads: config.allowLocalFileUploads,
        hasLocalUploadRoot: Boolean(config.localUploadRoot),
        docsCatalogSource: catalogs.source,
        docsDataDir: config.remoteRelay ? undefined : catalogs.dataDirectory,
        docsGeneratedAt: docsManifest.generatedAt,
        liveApiToolsReady: Boolean(config.apiKey)
      }))
  );

  return server;
}

export function assertLiveApiReady(config: KieConfig = loadConfig()): void {
  requireApiKey(config);
}
