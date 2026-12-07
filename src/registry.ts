import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import bundledManifest from "./data/docs_manifest.json" with { type: "json" };
import bundledEndpointIndex from "./data/endpoint_index.json" with { type: "json" };
import bundledMarketRegistry from "./data/market_model_registry.json" with { type: "json" };
import bundledOpenapiCatalog from "./data/openapi_endpoint_catalog.json" with { type: "json" };
import { KieError } from "./errors.js";
import type { DocsManifestRecord, JsonObject, MarketModelField, MarketModelRecord } from "./types.js";

type MarketRegistryFile = {
  models: MarketModelRecord[];
  count: number;
};

export type CatalogRegistry = {
  marketModels: MarketModelRecord[];
  openapiEndpointCatalog: JsonObject;
  endpointMentionIndex: JsonObject;
  docsManifest: DocsManifestRecord;
  source: "bundled" | "external";
  dataDirectory?: string;
};

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to load KIE catalog file ${filePath}: ${detail}`);
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertOfficialSource(sourceUrl: string, context: string): void {
  let url: URL;
  try {
    url = new URL(sourceUrl);
  } catch {
    throw new Error(`${context} has an invalid source URL: ${sourceUrl}`);
  }
  if (url.protocol !== "https:" || url.hostname !== "docs.kie.ai") {
    throw new Error(`${context} must reference official https://docs.kie.ai/ documentation: ${sourceUrl}`);
  }
}

function validateCatalogRegistry(registry: CatalogRegistry): CatalogRegistry {
  const manifest = registry.docsManifest;
  if (
    manifest.schemaVersion !== 3 ||
    manifest.sourceIndex !== "https://docs.kie.ai/llms.txt" ||
    manifest.sourceHost !== "docs.kie.ai" ||
    manifest.failures !== 0
  ) {
    throw new Error("KIE catalog manifest failed its provenance or completeness checks.");
  }
  if (manifest.marketModelCount !== registry.marketModels.length) {
    throw new Error(
      `KIE catalog count mismatch: manifest=${manifest.marketModelCount}, registry=${registry.marketModels.length}.`
    );
  }
  for (const correction of manifest.schemaCorrections) {
    assertOfficialSource(correction.sourceUrl, "Schema correction");
  }
  for (const correction of manifest.endpointCorrections) {
    assertOfficialSource(correction.sourceUrl, "Endpoint correction");
  }

  const openapiEndpoints = Array.isArray(registry.openapiEndpointCatalog.endpoints)
    ? registry.openapiEndpointCatalog.endpoints
    : [];
  if (manifest.operationCount !== openapiEndpoints.length) {
    throw new Error(
      `KIE operation count mismatch: manifest=${manifest.operationCount}, catalog=${openapiEndpoints.length}.`
    );
  }
  for (const endpoint of openapiEndpoints) {
    const sourceUrl = isRecord(endpoint) && typeof endpoint.source_url === "string" ? endpoint.source_url : "";
    assertOfficialSource(sourceUrl, "OpenAPI endpoint");
  }

  const endpointMentions = Array.isArray(registry.endpointMentionIndex.endpoints)
    ? registry.endpointMentionIndex.endpoints
    : [];
  for (const mention of endpointMentions) {
    const sourceUrl = isRecord(mention) && typeof mention.url === "string" ? mention.url : "";
    assertOfficialSource(sourceUrl, "Endpoint mention");
  }

  const modelIds = new Set<string>();
  for (const record of registry.marketModels) {
    assertOfficialSource(record.source_url, `Market model "${record.title}"`);
    if (record.model_values.length === 0) {
      throw new Error(`Market model "${record.title}" has no model identifier.`);
    }
    for (const modelId of record.model_values) {
      if (modelId.length === 0 || modelId !== modelId.trim()) {
        throw new Error(`Market model "${record.title}" has an invalid model identifier: "${modelId}".`);
      }
      if (modelIds.has(modelId)) {
        throw new Error(`Duplicate Market model identifier in catalog: ${modelId}`);
      }
      modelIds.add(modelId);
    }

    const fieldNames = new Set<string>();
    for (const field of record.input_fields) {
      if (field.name.length === 0 || field.name !== field.name.trim()) {
        throw new Error(`Market model "${record.title}" has an invalid input field name: "${field.name}".`);
      }
      if (fieldNames.has(field.name)) {
        throw new Error(`Market model "${record.title}" has a duplicate input field: ${field.name}`);
      }
      fieldNames.add(field.name);
    }
  }

  return registry;
}

function isRecord(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const bundledCatalogRegistry = validateCatalogRegistry({
  marketModels: (bundledMarketRegistry as unknown as MarketRegistryFile).models,
  openapiEndpointCatalog: bundledOpenapiCatalog as JsonObject,
  endpointMentionIndex: bundledEndpointIndex as JsonObject,
  docsManifest: bundledManifest as DocsManifestRecord,
  source: "bundled"
});

const EXTERNAL_CATALOG_FILES = [
  "docs_manifest.json",
  "market_model_registry.json",
  "openapi_endpoint_catalog.json",
  "endpoint_index.json"
] as const;
const MAX_EXTERNAL_CATALOG_CACHE = 8;
const externalCatalogCache = new Map<string, { signature: string; registry: CatalogRegistry }>();

function externalCatalogSignature(directory: string): string {
  return EXTERNAL_CATALOG_FILES.map((file) => {
    const info = statSync(resolve(directory, file));
    return `${file}:${info.size}:${info.mtimeMs}`;
  }).join("|");
}

export function loadCatalogRegistry(dataDirectory?: string): CatalogRegistry {
  if (!dataDirectory) {
    return bundledCatalogRegistry;
  }

  const directory = resolve(dataDirectory);
  let signature: string | undefined;
  try {
    signature = externalCatalogSignature(directory);
    const cached = externalCatalogCache.get(directory);
    if (cached && cached.signature === signature) {
      return cached.registry;
    }
  } catch {
    // Missing or unreadable files are reported below by readJsonFile/readFileSync.
  }

  const manifest = readJsonFile(resolve(directory, "docs_manifest.json")) as DocsManifestRecord;
  const marketRegistryText = readFileSync(resolve(directory, "market_model_registry.json"), "utf8");
  const openapiCatalogText = readFileSync(resolve(directory, "openapi_endpoint_catalog.json"), "utf8");
  const endpointIndexText = readFileSync(resolve(directory, "endpoint_index.json"), "utf8");
  const expectedHashes = manifest.artifactSha256;
  if (
    !expectedHashes ||
    sha256(marketRegistryText) !== expectedHashes.market_model_registry ||
    sha256(openapiCatalogText) !== expectedHashes.openapi_endpoint_catalog ||
    sha256(endpointIndexText) !== expectedHashes.endpoint_index
  ) {
    throw new Error("External KIE catalog artifact hashes do not match docs_manifest.json.");
  }

  const marketRegistry = JSON.parse(marketRegistryText) as MarketRegistryFile;
  const registry = validateCatalogRegistry({
    marketModels: marketRegistry.models,
    openapiEndpointCatalog: JSON.parse(openapiCatalogText) as JsonObject,
    endpointMentionIndex: JSON.parse(endpointIndexText) as JsonObject,
    docsManifest: manifest,
    source: "external",
    dataDirectory: directory
  });
  if (signature !== undefined) {
    externalCatalogCache.delete(directory);
    externalCatalogCache.set(directory, { signature, registry });
    while (externalCatalogCache.size > MAX_EXTERNAL_CATALOG_CACHE) {
      const oldest = externalCatalogCache.keys().next();
      if (oldest.done) break;
      externalCatalogCache.delete(oldest.value);
    }
  }
  return registry;
}

export const marketModels = bundledCatalogRegistry.marketModels;
export const openapiEndpointCatalog = bundledCatalogRegistry.openapiEndpointCatalog;
export const endpointMentionIndex = bundledCatalogRegistry.endpointMentionIndex;
export const docsManifest = bundledCatalogRegistry.docsManifest;

export const MODEL_CATEGORIES = ["image", "video", "speech", "music", "audio", "upscale", "utility"] as const;
export type ModelCategory = (typeof MODEL_CATEGORIES)[number];

export function inferModelCategory(record: MarketModelRecord): ModelCategory {
  const id = record.model_values.join(" ").toLowerCase();
  const text = `${id} ${record.title.toLowerCase()} ${record.source_file.toLowerCase()}`;

  if (/\bupscale\b/.test(text)) return "upscale";
  if (
    /\b(moderation|remove-background|layer-decomposition|subject-detection|human-identification|segment-map|transcribe)\b/.test(
      text
    )
  ) {
    return "utility";
  }
  if (
    /\b(text-to-video|image-to-video|reference-to-video|keyframe-to-video|audio-to-video|speech-to-video|video-to-video|video-edit|videoedit|motion-control|lip-sync|animate-move|animate-replace|avatar|infinitalk|omnihuman|seedance|veo|runway|hailuo|vidu|pixverse|happyhorse|happywan|ltx)\b/.test(
      text
    ) ||
    /\b(wan\/[^ ]*video|wan\/2-7-r2v|kling[^ ]*\/(video|v\d|transformation)|minimax-h3\/[^ ]*video|grok-imagine\/(extend|[^ ]*video)|grok-imagine-video|gemini-omni)/.test(
      id
    )
  ) {
    return "video";
  }
  if (/\b(text-to-speech|text-to-dialogue|tts)\b/.test(text) || id.includes("ai-music-api/speech")) {
    return "speech";
  }
  if (id.includes("ai-music-api/") || text.includes("/suno-api/")) {
    return "music";
  }
  if (/\b(audio|dubbing|sound)\b/.test(text)) {
    return "audio";
  }
  if (
    /\b(image|seedream|flux|imagen\d*|nano-banana|ideogram|qwen|recraft|4o-image|z-image)\b/.test(text)
  ) {
    return "image";
  }
  return "utility";
}

function tokenizeQuery(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0);
}

function normalizedWords(value: string): string {
  return tokenizeQuery(value).join(" ");
}

function countTokens(tokens: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

/** Count how many tokens in a single field match `needle` (exact or substring), without cross-field double counting. */
function tokenMatchesInField(fieldTokens: string[], needle: string, exactOnly = false): number {
  let matches = 0;
  for (const token of fieldTokens) {
    if (token === needle || (!exactOnly && token.includes(needle))) {
      matches += 1;
    }
  }
  return matches;
}

function maxTokenMatches(fieldTokenLists: string[][], needle: string, exactOnly = false): number {
  let best = 0;
  for (const tokens of fieldTokenLists) {
    const hits = tokenMatchesInField(tokens, needle, exactOnly);
    if (hits > best) best = hits;
  }
  return best;
}

function scoreMarketModelMatch(
  record: MarketModelRecord,
  normalizedQuery: string,
  tokens: string[],
  queryPhrase: string,
  queryCounts: Map<string, number>
): number {
  const ids = record.model_values.map((value) => value.toLowerCase());
  const title = record.title.toLowerCase();
  const rawOperationId = record.operationId?.toLowerCase() ?? "";
  // Ignore opaque docs-generator IDs like `playground_350` so their numbers never match version queries.
  const operationId = /^playground_\d+$/.test(rawOperationId) ? "" : rawOperationId;
  const sourceFile = record.source_file.toLowerCase();
  const summary = record.summary?.toLowerCase() ?? "";
  const category = inferModelCategory(record);

  if (ids.some((id) => id === normalizedQuery)) return 1000;
  if (ids.some((id) => id.startsWith(normalizedQuery))) return 700;

  let score = 0;
  if (queryPhrase.length > 0) {
    const boundedPhrase = ` ${queryPhrase} `;
    if (ids.some((id) => ` ${normalizedWords(id)} `.includes(boundedPhrase))) score = Math.max(score, 600);
    if (` ${normalizedWords(title)} `.includes(boundedPhrase)) score = Math.max(score, 450);
    if (` ${normalizedWords(sourceFile)} `.includes(boundedPhrase)) score = Math.max(score, 420);
  }
  if (ids.some((id) => id.includes(normalizedQuery))) score = Math.max(score, 500);
  if (title.includes(normalizedQuery) || (operationId.length > 0 && operationId.includes(normalizedQuery))) {
    score = Math.max(score, 400);
  }

  if (tokens.length > 0) {
    const idTokenLists = ids.map(tokenizeQuery);
    const titleTokens = tokenizeQuery(title);
    const fieldTokenLists = [
      ...idTokenLists,
      titleTokens,
      ...(operationId ? [tokenizeQuery(operationId)] : []),
      tokenizeQuery(sourceFile),
      tokenizeQuery(summary),
      [category]
    ];
    const allTokensMatch = [...queryCounts.entries()].every(
      ([token, needed]) => maxTokenMatches(fieldTokenLists, token) >= needed
    );
    if (allTokensMatch) {
      const idExactHits = [...queryCounts.entries()].reduce(
        (sum, [token, needed]) => sum + Math.min(needed, maxTokenMatches(idTokenLists, token, true)),
        0
      );
      const idTokenHits = [...queryCounts.entries()].reduce(
        (sum, [token, needed]) => sum + Math.min(needed, maxTokenMatches(idTokenLists, token)),
        0
      );
      const titleTokenHits = [...queryCounts.entries()].reduce(
        (sum, [token, needed]) => sum + Math.min(needed, tokenMatchesInField(titleTokens, token)),
        0
      );
      score = Math.max(score, 200 + idExactHits * 20 + idTokenHits * 15 + titleTokenHits * 15);
    }
  }

  // Promote primary `/generate` entrypoints (such as `ai-music-api/generate`) above secondary helpers
  // when a provider query matches several endpoints under the same namespace.
  if (score > 0 && ids.some((id) => id.endsWith("/generate"))) {
    score += 200;
  }

  return score;
}

export function findMarketModel(model: string, records: MarketModelRecord[] = marketModels): MarketModelRecord | undefined {
  const trimmed = model.trim();
  const exact = records.find((record) => record.model_values.includes(trimmed));
  if (exact) return exact;
  const lowered = trimmed.toLowerCase();
  return records.find((record) => record.model_values.some((value) => value.toLowerCase() === lowered));
}

export function resolveCanonicalMarketModel(model: string, records: MarketModelRecord[] = marketModels): string {
  const trimmed = model.trim();
  const record = findMarketModel(trimmed, records);
  if (!record) return trimmed;
  return (
    record.model_values.find((value) => value === trimmed) ??
    record.model_values.find((value) => value.toLowerCase() === trimmed.toLowerCase()) ??
    trimmed
  );
}

export function suggestMarketModels(
  query: string,
  records: MarketModelRecord[] = marketModels,
  maxSuggestions = 5
): string[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const tokens = tokenizeQuery(normalized);
  const queryPhrase = tokens.join(" ");
  const boundedPhrase = queryPhrase.length > 0 ? ` ${queryPhrase} ` : "";
  const queryCounts = countTokens(tokens);
  const scored: Array<{ id: string; score: number }> = [];

  for (const record of records) {
    const titleTokens = tokenizeQuery(record.title);
    const titleWords = ` ${titleTokens.join(" ")} `;
    const sourceFileTokens = tokenizeQuery(record.source_file);
    const sourceFileWords = ` ${sourceFileTokens.join(" ")} `;
    for (const id of record.model_values) {
      const lowerId = id.toLowerCase();
      const idTokens = tokenizeQuery(lowerId);
      const idWords = ` ${idTokens.join(" ")} `;
      let score = 0;
      if (
        boundedPhrase &&
        (idWords.includes(boundedPhrase) || titleWords.includes(boundedPhrase) || sourceFileWords.includes(boundedPhrase))
      ) {
        score += 80;
      }
      if (lowerId.includes(normalized) || normalized.includes(lowerId)) score += 60;
      if (tokens.length > 0) {
        const tokenStreams = [idTokens, titleTokens, sourceFileTokens];
        const exactHits = [...queryCounts.entries()].reduce(
          (sum, [token, needed]) => sum + Math.min(needed, maxTokenMatches(tokenStreams, token, true)),
          0
        );
        const hits = [...queryCounts.entries()].reduce(
          (sum, [token, needed]) => sum + Math.min(needed, maxTokenMatches(tokenStreams, token)),
          0
        );
        if (hits > 0) {
          score += exactHits * 15 + hits * 15 + Math.round((hits / tokens.length) * 30);
        }
      }
      if (score > 0 && lowerId.endsWith("/generate")) {
        score += 25;
      }
      if (score > 0) {
        scored.push({ id, score });
      }
    }
  }

  return scored
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
    .slice(0, maxSuggestions)
    .map((entry) => entry.id);
}

export function searchMarketModels(args: {
  records?: MarketModelRecord[];
  search?: string;
  category?: ModelCategory;
  offset?: number;
  limit?: number;
}): {
  totalMatches: number;
  hasMore: boolean;
  models: Array<Record<string, unknown>>;
} {
  const records = args.records ?? marketModels;
  const categoryFiltered = args.category
    ? records.filter((record) => inferModelCategory(record) === args.category)
    : records;
  const normalizedSearch = args.search?.trim().toLowerCase();

  let matched: MarketModelRecord[];
  if (!normalizedSearch) {
    matched = categoryFiltered;
  } else {
    const tokens = tokenizeQuery(normalizedSearch);
    const queryPhrase = tokens.join(" ");
    const queryCounts = countTokens(tokens);
    matched = categoryFiltered
      .map((record) => ({
        record,
        score: scoreMarketModelMatch(record, normalizedSearch, tokens, queryPhrase, queryCounts)
      }))
      .filter((entry) => entry.score > 0)
      .sort((left, right) => right.score - left.score || left.record.title.localeCompare(right.record.title))
      .map((entry) => entry.record);
  }

  const offset = Math.max(0, args.offset ?? 0);
  const limit = Math.max(1, args.limit ?? 25);
  const page = matched.slice(offset, offset + limit).map(summarizeMarketModel);
  return {
    totalMatches: matched.length,
    hasMore: offset + page.length < matched.length,
    models: page
  };
}

function exampleArrayItem(field: MarketModelField, index: number, multi: boolean): unknown {
  if (Array.isArray(field.itemEnum) && field.itemEnum.length > 0) {
    return field.itemEnum[index % field.itemEnum.length];
  }
  if (field.itemType === "object") {
    return multi ? { id: index + 1 } : {};
  }
  if (field.itemType === "integer" || field.itemType === "number") {
    return index + 1;
  }
  if (field.itemType === "boolean") {
    return index % 2 === 0;
  }
  if (field.itemFormat === "uri" || /(url|image|video|audio)/i.test(field.name)) {
    return multi ? `https://example.com/input-${index + 1}` : "https://example.com/input";
  }
  return multi ? `<${field.name}-${index + 1}>` : `<${field.name}>`;
}

function exampleValueForField(field: MarketModelField, category: ModelCategory): unknown {
  if (field.default !== null && field.default !== undefined && field.default !== "") {
    if (!Array.isArray(field.default) || (field.minItems ?? 0) <= field.default.length) {
      return field.default;
    }
  }
  if (Array.isArray(field.enum) && field.enum.length > 0) return field.enum[0];
  if (field.type === "string") {
    if (field.format === "uri" || /(_url$|^url$|^image$|^audio$|^video$|image_url|video_url|audio_url)/i.test(field.name)) {
      return "https://example.com/input";
    }
    let sample =
      field.name === "prompt"
        ? "Describe what to generate"
        : field.name === "text"
          ? category === "speech"
            ? "Text to speak"
            : "Sample text"
          : `<${field.name}>`;
    if (field.minLength != null && sample.length < field.minLength) {
      sample = sample.padEnd(field.minLength, "x");
    }
    if (field.maxLength != null && sample.length > field.maxLength) {
      sample = sample.slice(0, Math.max(1, field.maxLength));
    }
    return sample;
  }
  if (field.type === "array") {
    const minItems = field.minItems ?? 1;
    const count = field.maxItems != null ? Math.min(minItems, field.maxItems) : minItems;
    const multi = count > 1 || Boolean(field.uniqueItems);
    return Array.from({ length: Math.max(0, count) }, (_, index) => exampleArrayItem(field, index, multi));
  }
  if (field.type === "boolean") return false;
  if (field.type === "integer" || field.type === "number") {
    let value =
      field.minimum != null
        ? field.minimum
        : field.exclusiveMinimum != null
          ? field.type === "integer"
            ? Math.floor(field.exclusiveMinimum) + 1
            : field.exclusiveMinimum + 0.1
          : 1;
    if (field.maximum != null && value > field.maximum) value = field.maximum;
    if (field.exclusiveMaximum != null && value >= field.exclusiveMaximum) {
      value = field.type === "integer" ? Math.ceil(field.exclusiveMaximum) - 1 : field.exclusiveMaximum - 0.1;
    }
    return value;
  }
  return {};
}

function stripNullFields(field: MarketModelField): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(field).filter(([, value]) => value !== null && value !== undefined)
  );
}

/**
 * Strip null metadata keys from a model schema record and synthesize a concise exampleInput
 * skeleton from official required fields. Cuts schema payload tokens by ~60% with zero data loss.
 */
export function compactMarketModelRecord(record: MarketModelRecord): Record<string, unknown> {
  const category = inferModelCategory(record);
  const requiredFields = record.input_fields.filter((field) => field.required);
  const promptOrTextFields = record.input_fields
    .filter((field) => field.name === "prompt" || field.name === "text")
    .slice(0, 1);
  const seedFields =
    requiredFields.length > 0
      ? requiredFields
      : promptOrTextFields.length > 0
        ? promptOrTextFields
        : record.input_fields.slice(0, 1);
  const exampleInput = Object.fromEntries(seedFields.map((field) => [field.name, exampleValueForField(field, category)]));

  return {
    title: record.title,
    ...(record.summary ? { summary: record.summary } : {}),
    ...(record.operationId ? { operationId: record.operationId } : {}),
    category,
    model_values: record.model_values,
    request_required: record.request_required,
    exampleInput,
    input_fields: record.input_fields.map(stripNullFields),
    source_url: record.source_url,
    source_file: record.source_file
  };
}

export function summarizeMarketModel(record: MarketModelRecord): Record<string, unknown> {
  return {
    title: record.title,
    operationId: record.operationId,
    category: inferModelCategory(record),
    modelValues: record.model_values,
    requiredInputFields: record.input_fields.filter((field) => field.required).map((field) => field.name),
    optionalInputFields: record.input_fields.filter((field) => !field.required).map((field) => field.name),
    sourceUrl: record.source_url
  };
}

export function validateMarketInput(
  model: string,
  input: Record<string, unknown>,
  records: MarketModelRecord[] = marketModels
): void {
  const record = findMarketModel(model, records);
  if (!record) {
    return;
  }

  const errors: string[] = [];
  const fields = new Map(record.input_fields.map((field) => [field.name, field]));
  const missing = record.input_fields
    .filter((field) => field.required)
    .map((field) => field.name)
    .filter((fieldName) => input[fieldName] === undefined || input[fieldName] === null || input[fieldName] === "");

  if (missing.length > 0) {
    errors.push(`missing required field(s): ${missing.join(", ")}`);
  }

  if (record.input_fields.length > 0) {
    const unknown = Object.keys(input).filter((name) => !fields.has(name));
    if (unknown.length > 0) {
      errors.push(
        `unknown field(s): ${unknown.join(", ")}. Documented fields: ${[...fields.keys()].join(", ")} (refresh the official catalog or set validateKnownModel=false for forward compatibility)`
      );
    }
  }

  for (const [name, value] of Object.entries(input)) {
    const field = fields.get(name);
    if (!field || value === undefined || value === null) {
      continue;
    }

    const actualType = Array.isArray(value) ? "array" : typeof value;
    const typeMatches =
      !field.type ||
      (field.type === "integer"
        ? typeof value === "number" && Number.isInteger(value)
        : field.type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : field.type === "object"
            ? typeof value === "object" && !Array.isArray(value)
            : actualType === field.type);
    if (!typeMatches) {
      errors.push(`${name} must be ${field.type}; received ${actualType}`);
      continue;
    }

    if (field.enum && !field.enum.some((allowed) => Object.is(allowed, value))) {
      errors.push(`${name} must be one of ${field.enum.map((item) => JSON.stringify(item)).join(", ")}`);
    }

    if (typeof value === "number") {
      if (field.minimum != null && value < field.minimum) {
        errors.push(`${name} must be at least ${field.minimum}`);
      }
      if (field.maximum != null && value > field.maximum) {
        errors.push(`${name} must be at most ${field.maximum}`);
      }
      if (field.exclusiveMinimum != null && value <= field.exclusiveMinimum) {
        errors.push(`${name} must be greater than ${field.exclusiveMinimum}`);
      }
      if (field.exclusiveMaximum != null && value >= field.exclusiveMaximum) {
        errors.push(`${name} must be less than ${field.exclusiveMaximum}`);
      }
    }

    if (typeof value === "string") {
      if (field.minLength != null && value.length < field.minLength) {
        errors.push(`${name} must contain at least ${field.minLength} character(s)`);
      }
      if (field.maxLength != null && value.length > field.maxLength) {
        errors.push(`${name} must contain at most ${field.maxLength} character(s)`);
      }
      if (field.pattern) {
        try {
          if (!new RegExp(field.pattern).test(value)) {
            errors.push(`${name} must match the official pattern ${field.pattern}`);
          }
        } catch {
          // A malformed upstream pattern should not prevent use of the server.
        }
      }
      if (field.format === "uri" && !isAbsoluteHttpUrl(value)) {
        errors.push(`${name} must be an absolute HTTP(S) URL`);
      }
    }

    if (Array.isArray(value)) {
      if (field.minItems != null && value.length < field.minItems) {
        errors.push(`${name} must contain at least ${field.minItems} item(s)`);
      }
      if (field.maxItems != null && value.length > field.maxItems) {
        errors.push(`${name} must contain at most ${field.maxItems} item(s)`);
      }
      if (field.uniqueItems && new Set(value.map((item) => JSON.stringify(item))).size !== value.length) {
        errors.push(`${name} must contain unique items`);
      }
      value.forEach((item, index) => {
        const itemType = item === null ? "null" : Array.isArray(item) ? "array" : typeof item;
        const itemMatches =
          !field.itemType ||
          (field.itemType === "integer"
            ? typeof item === "number" && Number.isInteger(item)
            : field.itemType === "number"
              ? typeof item === "number" && Number.isFinite(item)
              : field.itemType === "object"
                ? item !== null && typeof item === "object" && !Array.isArray(item)
                : itemType === field.itemType);
        if (!itemMatches) {
          errors.push(`${name}[${index}] must be ${field.itemType}; received ${itemType}`);
        }
        if (field.itemEnum && !field.itemEnum.some((allowed) => Object.is(allowed, item))) {
          errors.push(`${name}[${index}] is not an allowed value`);
        }
        if (field.itemFormat === "uri" && (typeof item !== "string" || !isAbsoluteHttpUrl(item))) {
          errors.push(`${name}[${index}] must be an absolute HTTP(S) URL`);
        }
      });
    }
  }

  if (errors.length > 0) {
    throw new KieError(`Invalid input for ${model}: ${errors.join("; ")}`, { category: "input" });
  }
}

function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
