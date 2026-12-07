import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";

describe("configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("loads and trims the optional local upload root", () => {
    vi.stubEnv("KIE_LOCAL_UPLOAD_ROOT", "  /safe/media  ");

    expect(loadConfig().localUploadRoot).toBe("/safe/media");
  });

  it("does not expose an empty local upload root", () => {
    vi.stubEnv("KIE_LOCAL_UPLOAD_ROOT", "   ");

    expect(loadConfig().localUploadRoot).toBeUndefined();
  });

  it("allows explicit zero values for optional disable-able knobs", () => {
    vi.stubEnv("KIE_POLL_FIRST_DELAY_MS", "0");
    vi.stubEnv("KIE_GENERATION_MAX_RETRIES", "0");
    vi.stubEnv("KIE_MAX_CONCURRENT_REQUESTS", "0");
    vi.stubEnv("KIE_SUBMISSION_TTL_MS", "0");
    vi.stubEnv("KIE_RESULT_CACHE_TTL_MS", "0");

    const loaded = loadConfig();
    expect(loaded.pollFirstDelayMs).toBe(0);
    expect(loaded.generationMaxRetries).toBe(0);
    expect(loaded.maxConcurrentRequests).toBe(0);
    expect(loaded.submissionTtlMs).toBe(0);
    expect(loaded.resultCacheTtlMs).toBe(0);
  });
});
