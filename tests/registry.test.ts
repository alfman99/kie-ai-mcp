import { describe, expect, it } from "vitest";
import { FRIENDLY_CATALOG_MODELS } from "../src/friendly-tools.js";
import {
  compactMarketModelRecord,
  findMarketModel,
  inferModelCategory,
  marketModels,
  searchMarketModels,
  suggestMarketModels,
  validateMarketInput
} from "../src/registry.js";

describe("market registry", () => {
  it("loads docs-derived market model records", () => {
    expect(marketModels.length).toBeGreaterThanOrEqual(100);
    expect(findMarketModel("qwen2/text-to-image")).toBeTruthy();
  });

  it("keeps every friendly tool model aligned with the bundled official catalog", () => {
    const missing = FRIENDLY_CATALOG_MODELS.filter((model) => !findMarketModel(model));
    expect(missing).toEqual([]);
  });

  it("supports multi-word ranked search, category filtering, and pagination", () => {
    const multiWord = searchMarketModels({ search: "seedream edit" });
    expect(multiWord.totalMatches).toBeGreaterThan(0);
    expect(multiWord.models[0].modelValues).toEqual(
      expect.arrayContaining([expect.stringMatching(/seedream/i)])
    );

    const speechModels = searchMarketModels({ category: "speech", limit: 50 });
    expect(speechModels.models.length).toBeGreaterThan(0);
    expect(speechModels.models.every((model) => model.category === "speech")).toBe(true);
    expect(speechModels.models.flatMap((m) => m.modelValues as string[])).toContain("elevenlabs/text-to-speech-v4");

    const klingImage = findMarketModel("kling-4-0/image");
    expect(klingImage).toBeTruthy();
    expect(inferModelCategory(klingImage!)).toBe("image");

    for (const id of ["google/imagen4", "google/imagen4-fast", "google/imagen4-ultra"]) {
      const imagen = findMarketModel(id);
      expect(imagen, `${id} missing`).toBeTruthy();
      expect(inferModelCategory(imagen!)).toBe("image");
    }

    const suno = searchMarketModels({ search: "suno", limit: 5 });
    expect((suno.models[0].modelValues as string[])[0]).toBe("ai-music-api/generate");

    const sunoMusic = searchMarketModels({ search: "suno music", limit: 5 });
    expect((sunoMusic.models[0].modelValues as string[])[0]).toBe("ai-music-api/generate");

    const qwen3 = searchMarketModels({ search: "qwen 3", limit: 10 });
    expect(qwen3.models.flatMap((m) => m.modelValues as string[]).some((id) => id.startsWith("qwen2-1/"))).toBe(false);

    const seedream55 = searchMarketModels({ search: "seedream 5.5", limit: 10 });
    expect(seedream55.totalMatches).toBeGreaterThan(0);
    expect(seedream55.models.every((m) => (m.modelValues as string[]).some((id) => id.startsWith("seedream/5-5")))).toBe(
      true
    );

    const wanVideo = searchMarketModels({ search: "wan video", limit: 5 });
    expect((wanVideo.models[0].modelValues as string[])[0]).toMatch(/^wan\//);

    const page1 = searchMarketModels({ limit: 5, offset: 0 });
    const page2 = searchMarketModels({ limit: 5, offset: 5 });
    expect(page1.hasMore).toBe(true);
    expect(page1.models).toHaveLength(5);
    expect(page2.models[0].modelValues).not.toEqual(page1.models[0].modelValues);
  });

  it("compacts model schemas by stripping null metadata and generating an exampleInput skeleton", () => {
    const record = findMarketModel("seedream/5-5-text-to-image");
    expect(record).toBeTruthy();
    const compact = compactMarketModelRecord(record!);
    const fields = compact.input_fields as Array<Record<string, unknown>>;
    expect(fields.every((field) => Object.values(field).every((value) => value !== null))).toBe(true);
    expect(compact.exampleInput).toMatchObject({
      aspect_ratio: expect.any(String),
      prompt: expect.any(String)
    });
    expect(JSON.stringify(compact).length).toBeLessThan(JSON.stringify(record).length * 0.65);
  });

  it("generates a valid exampleInput skeleton for every model in the official catalog", () => {
    for (const record of marketModels) {
      const modelId = record.model_values[0];
      const compact = compactMarketModelRecord(record);
      expect(
        () => validateMarketInput(modelId, compact.exampleInput as Record<string, unknown>, marketModels),
        `exampleInput for ${modelId} failed validation`
      ).not.toThrow();
    }
  });

  it("suggests close model IDs when a lookup misses", () => {
    const suggestions = suggestMarketModels("seedream 5.5");
    expect(suggestions.length).toBeGreaterThan(0);
    expect(suggestions[0]).toMatch(/^seedream\/5-5/);

    const dashed = suggestMarketModels("seedream-5.5");
    expect(dashed[0]).toMatch(/^seedream\/5-5/);

    const sunoGenerate = suggestMarketModels("suno/generate");
    expect(sunoGenerate[0]).toBe("ai-music-api/generate");
  });

  it("validates integer and non-null object items inside array fields", () => {
    expect(() =>
      validateMarketInput("grok-imagine-image-2-0/segment-edit", {
        prompt: "Change color",
        task_id: "task_1",
        mask_indexs: [0, 1]
      })
    ).not.toThrow();

    expect(() =>
      validateMarketInput("elevenlabs/text-to-dialogue-v3", {
        dialogue: [null]
      })
    ).toThrow(/dialogue\[0\] must be object; received null/);
  });

  it("uses non-speech sample text on utility models and non-empty exampleInput on optional-only models", () => {
    const nsfw = compactMarketModelRecord(findMarketModel("kie/nsfw-moderation")!);
    expect((nsfw.exampleInput as Record<string, unknown>).text).toBe("Sample text");

    const sep = compactMarketModelRecord(findMarketModel("ai-music-api/separate-vocals")!);
    expect(Object.keys(sep.exampleInput as Record<string, unknown>).length).toBeGreaterThan(0);
  });

  it("validates required fields and official JSON Schema constraints for known models", () => {
    expect(() => validateMarketInput("qwen2/text-to-image", {})).toThrow(/prompt/);
    expect(() => validateMarketInput("qwen2/text-to-image", { prompt: "a neon library" })).not.toThrow();
    expect(() =>
      validateMarketInput("elevenlabs/text-to-speech-turbo-2-5", {
        text: "Read this",
        speed: 1.3
      })
    ).toThrow(/speed must be at most 1.2/);
    expect(() =>
      validateMarketInput("gpt-image-2-image-to-image", {
        prompt: "Edit this",
        input_urls: Array.from({ length: 17 }, (_, index) => `https://example.com/${index}.png`)
      })
    ).toThrow(/input_urls must contain at most 16/);
    expect(() =>
      validateMarketInput("gpt-image-2-image-to-image", {
        prompt: "Edit this",
        input_urls: ["not-a-url"]
      })
    ).toThrow(/input_urls\[0\] must be an absolute HTTP\(S\) URL/);
  });

  it("enforces GPT Image 2.5 aspect ratios from the refreshed catalog", () => {
    expect(() =>
      validateMarketInput("gpt-image-2-5-flare-text-to-image", { prompt: "Poster", aspect_ratio: "27:16" })
    ).not.toThrow();
    expect(() =>
      validateMarketInput("gpt-image-2-5-flare-text-to-image", { prompt: "Poster", aspect_ratio: "5:4" })
    ).toThrow(/aspect_ratio/);
  });

  it("rejects undocumented fields for known models with a forward-compatibility escape-hatch message", () => {
    expect(() =>
      validateMarketInput("qwen2/text-to-image", {
        prompt: "a neon library",
        invented_parameter: true
      })
    ).toThrow(/unknown field.*Documented fields:.*prompt.*validateKnownModel=false/);
  });

  it("allows unknown models to pass through", () => {
    expect(() => validateMarketInput("new-provider/future-model", {})).not.toThrow();
  });
});
