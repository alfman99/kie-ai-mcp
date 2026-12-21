import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { classifyError, KieError } from "./errors.js";
import {
  classifyTaskState,
  failedGeneration,
  GenerationKindSchema,
  GenerationResultSchema,
  generationFromTask,
  pendingGenerationAfterPollError,
  safeGenerationTool,
  summarizePrompt,
  type GenerationKind,
  type GenerationView
} from "./generations.js";
import { pollPlanFromConfig } from "./config.js";
import type { KieHttpClient } from "./http.js";
import { createAndMaybeWaitForMarketTask } from "./market.js";
import { createBatchProgressTracker, createProgressReporter } from "./progress.js";
import type { TaskStore } from "./task-store.js";
import { getMarketTaskCached, waitForMarketTask, type MarketTaskProgress } from "./task.js";
import type { KieConfig, MarketModelRecord } from "./types.js";

const JsonRecordSchema = z.record(z.string(), z.unknown());
const HttpUrlSchema = z
  .string()
  .url()
  .refine((value) => /^https?:\/\//i.test(value), "Use an http:// or https:// URL.");
const PENDING_POLL_CATEGORIES = new Set(["timeout", "network", "rate_limit", "server", "cancelled"]);

const IMAGE_FAMILY_MODELS = {
  "gpt-image-2-6/flare": {
    t2i: "gpt-image-2-6/flare-text-to-image",
    i2i: "gpt-image-2-6/flare-image-to-image"
  },
  "gpt-image-2-6/sunburst": {
    t2i: "gpt-image-2-6/sunburst-text-to-image",
    i2i: "gpt-image-2-6/sunburst-image-to-image"
  },
  "seedream/5-5": {
    t2i: "seedream/5-5-text-to-image",
    i2i: "seedream/5-5-image-to-image"
  },
  "seedream/5-pro": {
    t2i: "seedream/5-pro-text-to-image",
    i2i: "seedream/5-pro-image-to-image"
  },
  "seedream/5-flash": {
    t2i: "seedream/5-flash-text-to-image",
    i2i: "seedream/5-flash-image-to-image"
  }
} as const;

const LEGACY_IMAGE_MODELS = [
  "gpt-image-2-text-to-image",
  "gpt-image-2-image-to-image",
  "gpt-image-2-5-flare-text-to-image",
  "gpt-image-2-5-flare-image-to-image",
  "gpt-image-2-5-sunburst-text-to-image",
  "gpt-image-2-5-sunburst-image-to-image"
] as const;

const EXPLICIT_FAMILY_IMAGE_MODELS = [
  "gpt-image-2-6/flare-text-to-image",
  "gpt-image-2-6/flare-image-to-image",
  "gpt-image-2-6/sunburst-text-to-image",
  "gpt-image-2-6/sunburst-image-to-image",
  "seedream/5-5-text-to-image",
  "seedream/5-5-image-to-image",
  "seedream/5-pro-text-to-image",
  "seedream/5-pro-image-to-image",
  "seedream/5-flash-text-to-image",
  "seedream/5-flash-image-to-image"
] as const;

const ImageModelSchema = z.enum([
  ...LEGACY_IMAGE_MODELS,
  "gpt-image-2-6/flare",
  "gpt-image-2-6/sunburst",
  "seedream/5-5",
  "seedream/5-pro",
  "seedream/5-flash",
  "nano-banana-3",
  ...EXPLICIT_FAMILY_IMAGE_MODELS
]);

const VIDEO_MODELS = [
  "bytedance/seedance-2",
  "bytedance/seedance-2-fast",
  "bytedance/seedance-2-mini",
  "bytedance/seedance-2-5",
  "bytedance/seedance-2-5-flash",
  "bytedance/seedance-2-6",
  "wan/3-0-video",
  "wan/3-0-video-prime",
  "google/gemini-omni-flash-1-1",
  "google/gemini-omni-flash-1-2"
] as const;

const VideoModelSchema = z.enum(VIDEO_MODELS);

const SPEECH_MODELS = [
  "elevenlabs/text-to-speech-turbo-2-5",
  "elevenlabs/text-to-speech-v4",
  "elevenlabs/text-to-speech-v4-turbo"
] as const;

const SpeechModelSchema = z.enum(SPEECH_MODELS);

/** Every official catalog model ID targeted by the friendly creation tools. */
export const FRIENDLY_CATALOG_MODELS: readonly string[] = [
  ...LEGACY_IMAGE_MODELS,
  ...Object.values(IMAGE_FAMILY_MODELS).flatMap((pair) => [pair.t2i, pair.i2i]),
  "nano-banana-3",
  ...VIDEO_MODELS,
  ...SPEECH_MODELS
];

const VideoInputSchema = z.object({
  prompt: z
    .string()
    .min(3)
    .max(30000)
    .describe(
      "Plain-language description of the video, shot, motion, style, and subject. The per-model limit is enforced against the official catalog."
    ),
  aspectRatio: z.enum(["1:1", "4:3", "3:4", "16:9", "9:16", "21:9", "adaptive", "auto"]).default("16:9"),
  resolution: z.enum(["360p", "480p", "720p", "1080p", "4k"]).default("720p"),
  duration: z
    .union([z.literal(-1), z.number().int().min(2).max(30)])
    .optional()
    .describe(
      "Clip seconds, or -1 for auto where supported (Seedance 2: 4-15/-1; Seedance 2.5/2.6: 4-30/-1; Wan 3.0: 2-30/-1; Gemini Omni 1.1: 4/6/8/10; Gemini Omni 1.2: 3-15, 3-10 with both frames, omit in video-edit mode)."
    ),
  generateAudio: z.boolean().default(true),
  firstFrameUrl: HttpUrlSchema.optional(),
  lastFrameUrl: HttpUrlSchema.optional(),
  referenceImageUrls: z.array(HttpUrlSchema).min(1).max(30).optional(),
  referenceVideoUrls: z.array(HttpUrlSchema).min(1).max(10).optional(),
  referenceAudioUrls: z.array(HttpUrlSchema).min(1).max(10).optional(),
  outputFormat: z.enum(["mp4", "mov"]).optional(),
  model: VideoModelSchema.default("bytedance/seedance-2"),
  callBackUrl: HttpUrlSchema.optional(),
  additionalInput: JsonRecordSchema.default({})
});
const VideoBatchJobSchema = VideoInputSchema.extend({
  label: z.string().min(1).max(120).optional()
});
type VideoJob = z.infer<typeof VideoBatchJobSchema>;
type VideoInput = z.infer<typeof VideoInputSchema>;

const ImageInputSchema = z.object({
  prompt: z
    .string()
    .min(1)
    .max(32000)
    .describe("Plain-language image prompt. Per-model character limits are enforced against the official catalog."),
  aspectRatio: z
    .enum([
      "auto", "1:1", "3:2", "2:3", "4:3", "3:4", "5:4", "4:5", "16:9", "9:16", "2:1", "1:2", "3:1", "1:3", "21:9", "9:21",
      "27:16", "16:27", "9:8", "8:9"
    ])
    .default("1:1"),
  resolution: z.enum(["1K", "1.5K", "2K", "3K", "4K"]).default("1K"),
  inputUrls: z.array(HttpUrlSchema).min(1).max(16).optional(),
  model: ImageModelSchema.optional().describe(
    "Optional model or family name (such as seedream/5-5, seedream/5-pro, gpt-image-2-6/flare). Defaults to GPT Image 2; family names switch automatically to image-to-image when inputUrls is set."
  ),
  callBackUrl: HttpUrlSchema.optional(),
  additionalInput: JsonRecordSchema.default({})
});
const ImageBatchJobSchema = ImageInputSchema.extend({
  label: z.string().min(1).max(120).optional()
});
type ImageJob = z.infer<typeof ImageBatchJobSchema>;
type ImageInput = z.infer<typeof ImageInputSchema>;

const SpeechInputSchema = z.object({
  text: z.string().min(1).max(10000),
  voice: z.string().default("pNInz6obpgDQGcFmaJgB"),
  model: SpeechModelSchema.default("elevenlabs/text-to-speech-turbo-2-5"),
  languageCode: z.string().regex(/^[a-z]{2,3}$/).optional(),
  speed: z
    .number()
    .min(0.7)
    .max(1.2)
    .optional()
    .describe("Speech speed for ElevenLabs Turbo 2.5 (default 1). Omit for ElevenLabs V4 models."),
  callBackUrl: HttpUrlSchema.optional(),
  additionalInput: JsonRecordSchema.default({})
});
const SpeechBatchJobSchema = SpeechInputSchema.extend({
  label: z.string().min(1).max(120).optional()
});
type SpeechJob = z.infer<typeof SpeechBatchJobSchema>;
type SpeechInput = z.infer<typeof SpeechInputSchema>;

function imageModelFor(job: ImageInput): string {
  if (!job.model) {
    return job.inputUrls?.length ? "gpt-image-2-image-to-image" : "gpt-image-2-text-to-image";
  }
  if (job.model in IMAGE_FAMILY_MODELS) {
    const pair = IMAGE_FAMILY_MODELS[job.model as keyof typeof IMAGE_FAMILY_MODELS];
    return job.inputUrls?.length ? pair.i2i : pair.t2i;
  }
  return job.model;
}

function imageInput(job: ImageInput): Record<string, unknown> {
  const model = imageModelFor(job);
  if (model.startsWith("seedream/5-pro-")) {
    if (job.resolution !== "1K" && job.resolution !== "2K") {
      throw new KieError("Seedream 5.0 Pro supports 1K (basic) or 2K (high) resolution.", { category: "input" });
    }
    return {
      prompt: job.prompt,
      ...(job.inputUrls?.length ? { image_urls: job.inputUrls } : {}),
      aspect_ratio: job.aspectRatio,
      quality: job.resolution === "2K" ? "high" : "basic",
      ...job.additionalInput
    };
  }
  if (model.startsWith("seedream/")) {
    return {
      prompt: job.prompt,
      ...(job.inputUrls?.length ? { image_urls: job.inputUrls } : {}),
      aspect_ratio: job.aspectRatio,
      size: job.resolution,
      ...job.additionalInput
    };
  }
  if (model === "nano-banana-3") {
    return {
      prompt: job.prompt,
      ...(job.inputUrls?.length ? { image_input: job.inputUrls } : {}),
      aspect_ratio: job.aspectRatio,
      resolution: job.resolution,
      ...job.additionalInput
    };
  }
  return {
    prompt: job.prompt,
    ...(job.inputUrls?.length ? { input_urls: job.inputUrls } : {}),
    aspect_ratio: job.aspectRatio,
    resolution: job.resolution,
    ...job.additionalInput
  };
}

function speechInput(job: SpeechInput): Record<string, unknown> {
  const isV4 = job.model === "elevenlabs/text-to-speech-v4" || job.model === "elevenlabs/text-to-speech-v4-turbo";
  if (isV4) {
    if (job.speed !== undefined) {
      throw new KieError(
        "ElevenLabs V4 models do not accept speed; omit speed or use elevenlabs/text-to-speech-turbo-2-5.",
        { category: "input" }
      );
    }
    return {
      text: job.text,
      voice: job.voice,
      ...(job.languageCode ? { language_code: job.languageCode } : {}),
      ...job.additionalInput
    };
  }
  return {
    text: job.text,
    voice: job.voice,
    speed: job.speed ?? 1,
    ...(job.languageCode ? { language_code: job.languageCode } : {}),
    ...job.additionalInput
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validateImageCombination(model: string, input: Record<string, unknown>): void {
  const refs = Array.isArray(input.input_urls)
    ? input.input_urls
    : Array.isArray(input.image_urls)
      ? input.image_urls
      : [];
  if (model.endsWith("-text-to-image") && refs.length > 0) {
    const isLegacy = LEGACY_IMAGE_MODELS.includes(model as (typeof LEGACY_IMAGE_MODELS)[number]);
    throw new KieError(
      isLegacy
        ? `${model} does not accept inputUrls; use ${model.replace(/-text-to-image$/, "-image-to-image")}.`
        : `${model} does not accept reference images; use ${model.replace(/-text-to-image$/, "-image-to-image")} or pass inputUrls with ${model.replace(/-text-to-image$/, "")}.`,
      { category: "input" }
    );
  }
  if (model.endsWith("-image-to-image") && refs.length === 0) {
    throw new KieError(`${model} requires at least one inputUrls entry.`, { category: "input" });
  }
  if (model === "seedream/5-5-image-to-image" && input.size === "3K" && input.aspect_ratio === "auto") {
    throw new KieError(
      "Seedream 5.5 image-to-image at 3K requires a fixed aspectRatio. Choose a ratio other than auto.",
      { category: "input" }
    );
  }
  // Only GPT Image 2 has the extra aspect-ratio/resolution exclusion matrix; 2.5, 2.6, and Seedream
  // enforce their exact per-model enums via the official catalog validator.
  if (model !== "gpt-image-2-text-to-image" && model !== "gpt-image-2-image-to-image") {
    return;
  }
  const unsupported: Record<string, string[]> = {
    "2K": ["5:4", "4:5", "3:1", "1:3", "9:21"],
    "4K": ["3:1", "1:3", "9:21"]
  };
  if (unsupported[String(input.resolution)]?.includes(String(input.aspect_ratio))) {
    throw new KieError(`GPT Image 2 does not support ${String(input.aspect_ratio)} at ${String(input.resolution)}.`, {
      category: "input"
    });
  }
}

function validateVideoCombination(model: string, input: Record<string, unknown>): void {
  if (input.last_frame_url && !input.first_frame_url) {
    throw new KieError(`${model} lastFrameUrl requires firstFrameUrl.`, { category: "input" });
  }
  if (model === "google/gemini-omni-flash-1-1") {
    if (
      input.first_frame_url &&
      ["image_urls", "audio_ids", "video_list", "character_ids"].some(
        (field) => Array.isArray(input[field]) && input[field].length > 0
      )
    ) {
      throw new KieError("Gemini Omni firstFrameUrl and reference media are mutually exclusive.", {
        category: "input"
      });
    }
    return;
  }
  if (model === "google/gemini-omni-flash-1-2") {
    const hasVideoList = Array.isArray(input.video_list) && input.video_list.length > 0;
    if (
      input.first_frame_url &&
      ["image_urls", "video_list", "character_ids"].some(
        (field) => Array.isArray(input[field]) && input[field].length > 0
      )
    ) {
      throw new KieError("Gemini Omni 1.2 firstFrameUrl and reference media are mutually exclusive.", {
        category: "input"
      });
    }
    if (hasVideoList && input.duration !== undefined) {
      throw new KieError(
        "Gemini Omni 1.2 video-edit mode does not accept duration. Omit duration so output matches the input video.",
        { category: "input" }
      );
    }
    if (input.first_frame_url && input.last_frame_url && typeof input.duration === "number" && input.duration > 10) {
      throw new KieError(
        "Gemini Omni 1.2 duration with both firstFrameUrl and lastFrameUrl must be between 3 and 10 seconds.",
        { category: "input" }
      );
    }
    return;
  }
  if (model.startsWith("wan/")) {
    if (
      (input.first_frame_url || input.last_frame_url) &&
      Object.entries(input).some(
        ([field, value]) => field.startsWith("reference_") && Array.isArray(value) && value.length > 0
      )
    ) {
      throw new KieError("Wan first/last frames and reference media are mutually exclusive.", { category: "input" });
    }
    const duration = Number(input.duration);
    if (duration !== -1 && (duration < 2 || duration > 30)) {
      throw new KieError("Wan 3.0 duration must be -1 or between 2 and 30 seconds.", { category: "input" });
    }
    return;
  }
  if (!model.startsWith("bytedance/seedance")) {
    return;
  }
  const label =
    model === "bytedance/seedance-2-6"
      ? "Seedance 2.6"
      : model === "bytedance/seedance-2-5"
        ? "Seedance 2.5"
        : model === "bytedance/seedance-2-5-flash"
          ? "Seedance 2.5 Flash"
          : model === "bytedance/seedance-2-fast"
            ? "Seedance 2 Fast"
            : model === "bytedance/seedance-2-mini"
              ? "Seedance 2 Mini"
              : "Seedance 2";

  // Only cross-field rules live here. Per-field limits (resolution and output_format enums,
  // prompt length, reference-array sizes, fields a model does not accept) are validated against
  // the official catalog by validateMarketInput, so they stay correct across catalog refreshes
  // instead of drifting out of sync with hardcoded copies.
  const hasFrames = Boolean(input.first_frame_url || input.last_frame_url);
  const hasReferences = ["reference_image_urls", "reference_video_urls", "reference_audio_urls"].some(
    (field) => Array.isArray(input[field]) && input[field].length > 0
  );
  if (hasFrames && hasReferences) {
    throw new KieError(
      `${label} frame-based and multimodal-reference modes are mutually exclusive; use first/last frames or reference media, not both.`,
      { category: "input" }
    );
  }

  // Duration bounds are documented in prose rather than in the model schema, so they have no
  // catalog counterpart and must be checked here.
  const duration = Number(input.duration);
  if (
    model === "bytedance/seedance-2-5" ||
    model === "bytedance/seedance-2-5-flash" ||
    model === "bytedance/seedance-2-6"
  ) {
    if (duration !== -1 && (duration < 4 || duration > 30)) {
      throw new KieError(`${label} duration must be -1 or between 4 and 30 seconds.`, { category: "input" });
    }
    return;
  }
  if (duration !== -1 && (duration < 4 || duration > 15)) {
    throw new KieError(`${label} duration must be -1 or between 4 and 15 seconds.`, { category: "input" });
  }
}

function videoInput(job: VideoInput): Record<string, unknown> {
  const frames = {
    ...(job.firstFrameUrl ? { first_frame_url: job.firstFrameUrl } : {}),
    ...(job.lastFrameUrl ? { last_frame_url: job.lastFrameUrl } : {})
  };
  if (job.model === "google/gemini-omni-flash-1-1") {
    if (job.referenceVideoUrls?.length || job.referenceAudioUrls?.length) {
      throw new KieError(
        "Gemini Omni requires additionalInput.video_list for video clips and additionalInput.audio_ids for audio references.",
        { category: "input" }
      );
    }
    // Gemini Omni 1.1: duration is a string enum, references are `image_urls`, no audio toggle.
    return {
      prompt: job.prompt,
      duration: String(job.duration ?? 6),
      aspect_ratio: job.aspectRatio,
      resolution: job.resolution,
      ...frames,
      ...(job.referenceImageUrls?.length ? { image_urls: job.referenceImageUrls } : {}),
      ...job.additionalInput
    };
  }
  if (job.model === "google/gemini-omni-flash-1-2") {
    if (job.referenceAudioUrls?.length) {
      throw new KieError("Gemini Omni 1.2 does not accept referenceAudioUrls.", { category: "input" });
    }
    const hasAdditionalVideoList =
      Array.isArray(job.additionalInput.video_list) && job.additionalInput.video_list.length > 0;
    const hasVideoList = Boolean(job.referenceVideoUrls?.length || hasAdditionalVideoList);
    if (hasVideoList && job.duration !== undefined) {
      throw new KieError(
        "Gemini Omni 1.2 video-edit mode does not accept duration. Omit duration so output matches the input video.",
        { category: "input" }
      );
    }
    // Gemini Omni 1.2: integer duration (3-15, omitted in video-edit mode), `image_urls`, `video_list`, no audio toggle.
    return {
      prompt: job.prompt,
      ...(!hasVideoList ? { duration: job.duration ?? 6 } : {}),
      aspect_ratio: job.aspectRatio,
      resolution: job.resolution,
      ...frames,
      ...(job.referenceImageUrls?.length ? { image_urls: job.referenceImageUrls } : {}),
      ...(job.referenceVideoUrls?.length ? { video_list: job.referenceVideoUrls } : {}),
      ...job.additionalInput
    };
  }
  const references = {
    ...(job.referenceImageUrls?.length ? { reference_image_urls: job.referenceImageUrls } : {}),
    ...(job.referenceVideoUrls?.length ? { reference_video_urls: job.referenceVideoUrls } : {}),
    ...(job.referenceAudioUrls?.length ? { reference_audio_urls: job.referenceAudioUrls } : {})
  };
  if (job.model.startsWith("wan/")) {
    // Wan 3.0: `audio` instead of `generate_audio`, uppercase resolution, no output_format.
    return {
      prompt: job.prompt,
      aspect_ratio: job.aspectRatio,
      resolution: job.resolution.toUpperCase(),
      duration: job.duration ?? 5,
      audio: job.generateAudio,
      ...frames,
      ...references,
      ...job.additionalInput
    };
  }
  return {
    prompt: job.prompt,
    aspect_ratio: job.aspectRatio,
    resolution: job.resolution,
    duration: job.duration ?? 5,
    generate_audio: job.generateAudio,
    ...frames,
    ...references,
    ...(job.outputFormat ? { output_format: job.outputFormat } : {}),
    ...job.additionalInput
  };
}

function generationFromFriendlyResult(args: {
  result: Record<string, unknown>;
  prompt: string;
  label?: string;
}): GenerationView {
  const taskId = typeof args.result.taskId === "string" ? args.result.taskId : "unavailable";
  const model = typeof args.result.model === "string" ? args.result.model : undefined;
  const kind = args.result.kind === "speech" ? "audio" : args.result.kind === "image" ? "image" : "video";
  const deduplicated = args.result.deduplicated === true ? { deduplicated: true } : {};
  if (args.result.result && taskId !== "unavailable") {
    return {
      ...generationFromTask({ taskId, payload: args.result.result, kind, prompt: args.prompt, label: args.label }),
      ...deduplicated
    };
  }
  const waitError = record(args.result.waitError);
  const waitCategory = typeof waitError?.category === "string" ? waitError.category : undefined;
  const waitRetryable = typeof waitError?.retryable === "boolean" ? waitError.retryable : undefined;
  const waitNextStep =
    typeof waitError?.nextStep === "string"
      ? waitError.nextStep
      : typeof args.result.nextStep === "string"
        ? args.result.nextStep
        : undefined;
  const rawStatus = typeof args.result.status === "string" ? args.result.status : "submitted";
  const prompt = summarizePrompt(args.prompt);

  // Waiting stopped after KIE already accepted the task and returned a taskId. Unless the wait
  // failed with an auth or input error, the job is still running at KIE: report outcome "pending"
  // with a warning rather than "failed" so automated callers poll kie_get_creation instead of
  // resubmitting and paying twice.
  if (rawStatus === "wait_failed" && taskId !== "unavailable" && waitCategory !== "auth" && waitCategory !== "input") {
    const warning =
      typeof waitError?.message === "string"
        ? `${waitError.message} Task ${taskId} remains available for kie_get_creation.`
        : typeof args.result.warning === "string"
          ? args.result.warning
          : `KIE accepted task ${taskId}, but waiting stopped. Use kie_get_creation with this taskId to continue.`;
    const pollNextStep =
      waitCategory === "rate_limit"
        ? `Wait for the reported delay, then poll kie_get_creation with taskId ${taskId} instead of resubmitting.`
        : `The task is still running at KIE. Poll kie_get_creation with taskId ${taskId} instead of resubmitting.`;
    return {
      taskId,
      ...(args.label ? { label: args.label } : {}),
      kind,
      ...(model ? { model } : {}),
      ...(prompt ? { prompt } : {}),
      status: "submitted",
      outcome: "pending",
      outputUrls: [],
      ...deduplicated,
      warning,
      ...(waitCategory ? { errorCategory: waitCategory } : {}),
      ...(waitRetryable !== undefined ? { retryable: waitRetryable } : {}),
      nextStep: pollNextStep
    };
  }

  const error =
    typeof waitError?.message === "string"
      ? taskId === "unavailable"
        ? waitError.message
        : `${waitError.message} Task ${taskId} remains available for kie_get_creation.`
      : typeof args.result.warning === "string"
        ? args.result.warning
        : undefined;
  // A task KIE accepted but whose id we never saw cannot be polled, so it is reported as failed
  // rather than left looking like work still in flight.
  const outcome =
    taskId === "unavailable" || rawStatus === "wait_failed" ? "failed" : classifyTaskState(rawStatus);
  return {
    taskId,
    ...(args.label ? { label: args.label } : {}),
    kind,
    ...(model ? { model } : {}),
    ...(prompt ? { prompt } : {}),
    status: rawStatus,
    outcome,
    outputUrls: [],
    ...deduplicated,
    ...(error ? { error } : {}),
    ...(waitCategory ? { errorCategory: waitCategory } : {}),
    ...(waitRetryable !== undefined ? { retryable: waitRetryable } : {}),
    ...(waitNextStep ? { nextStep: waitNextStep } : {})
  };
}

type BatchPlan<T> = {
  jobs: T[];
  kind: "image" | "video" | "speech";
  label: (job: T) => string | undefined;
  prompt: (job: T) => string;
  model: (job: T) => string;
  buildInput: (job: T) => Record<string, unknown>;
  callBackUrl: (job: T) => string | undefined;
};

type PreparedJob<T> = {
  job: T;
  input?: Record<string, unknown>;
  error?: unknown;
};

/**
 * Validate every job first, then fan out the accepted ones together. A job that fails validation
 * is reported on its own row instead of aborting the batch, so one bad prompt never wastes the
 * round trip for the other fifteen.
 */
function prepareBatch<T>(
  plan: BatchPlan<T>,
  validate?: (model: string, input: Record<string, unknown>) => void
): PreparedJob<T>[] {
  return plan.jobs.map((job) => {
    try {
      const input = plan.buildInput(job);
      validate?.(plan.model(job), input);
      return { job, input };
    } catch (error) {
      return { job, error };
    }
  });
}

const BatchControlSchema = {
  waitForResult: z
    .boolean()
    .default(true)
    .describe("Wait for the finished media. Set false to return task IDs immediately and collect them later with kie_get_creation."),
  idempotencyKey: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe(
      "Stable key identifying this submission. Reuse the same key when retrying an automated step: the original task is returned instead of paying for a second generation."
    ),
  intervalMs: z.number().int().positive().max(60000).optional(),
  timeoutMs: z.number().int().positive().max(60 * 60 * 1000).optional()
};

export function registerFriendlyTools(args: {
  server: McpServer;
  client: KieHttpClient;
  config: KieConfig;
  marketModels: MarketModelRecord[];
  store: TaskStore;
}): void {
  const { server, client, config, marketModels, store } = args;

  /** Fan a prepared batch out in parallel; the HTTP client caps real concurrency. */
  const runBatch = async <T>(bits: {
    plan: BatchPlan<T>;
    prepared: PreparedJob<T>[];
    waitForResult: boolean;
    idempotencyKey?: string;
    intervalMs?: number;
    timeoutMs?: number;
    track: (index: number, update: MarketTaskProgress) => Promise<void>;
    signal?: AbortSignal;
  }): Promise<GenerationView[]> => {
    const { plan, prepared } = bits;
    const settled = await Promise.allSettled(
      prepared.map(({ job, input, error }, index) =>
        input === undefined
          ? Promise.reject(error)
          : createAndMaybeWaitForMarketTask({
              client,
              config,
              kind: plan.kind,
              model: plan.model(job),
              input,
              callBackUrl: plan.callBackUrl(job),
              waitForResult: bits.waitForResult,
              intervalMs: bits.intervalMs,
              timeoutMs: bits.timeoutMs,
              marketModels,
              store,
              // Each job in a batch is a distinct intentional submission, so the caller's key is
              // scoped by media kind and position. Reusing a key across image/video/speech tools
              // never replays a task of the wrong kind, and two identical prompts in one call still
              // produce two tasks.
              ...(bits.idempotencyKey ? { idempotencyKey: `${plan.kind}:${bits.idempotencyKey}#${index}` } : {}),
              onProgress: (update) => bits.track(index, update),
              signal: bits.signal
            })
      )
    );

    return settled.map((result, index) => {
      const job = prepared[index].job;
      return result.status === "fulfilled"
        ? generationFromFriendlyResult({ result: result.value, prompt: plan.prompt(job), label: plan.label(job) })
        : failedGeneration({
            taskId: "unavailable",
            error: result.reason,
            label: plan.label(job),
            kind: plan.kind === "speech" ? "audio" : plan.kind,
            prompt: plan.prompt(job)
          });
    });
  };

  /** Register one create tool. Every create tool is batch-shaped so parallel work is the default. */
  const registerCreateTool = <T extends { label?: string }>(bits: {
    name: string;
    title: string;
    description: string;
    jobSchema: z.ZodTypeAny;
    maxJobs: number;
    waitByDefault: boolean;
    plan: (jobs: T[]) => BatchPlan<T>;
    validate?: (model: string, input: Record<string, unknown>) => void;
    progressLabel: string;
  }): void => {
    server.registerTool(
      bits.name,
      {
        title: bits.title,
        description: bits.description,
        inputSchema: {
          jobs: z
            .array(bits.jobSchema)
            .min(1)
            .max(bits.maxJobs)
            .describe(
              `One entry per asset, up to ${bits.maxJobs}. All entries are submitted in parallel; never call this tool once per asset.`
            ),
          ...BatchControlSchema,
          waitForResult: BatchControlSchema.waitForResult.default(bits.waitByDefault)
        },
        outputSchema: GenerationResultSchema,
        annotations: {
          title: bits.title,
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true
        }
      },
      async ({ jobs, waitForResult, idempotencyKey, intervalMs, timeoutMs }, extra) =>
        safeGenerationTool(async () => {
          const report = createProgressReporter(extra);
          const track = createBatchProgressTracker({ count: jobs.length, report, label: bits.progressLabel });
          await report({
            progress: 0,
            total: 100,
            message: `Submitting ${jobs.length} ${bits.progressLabel} job${jobs.length === 1 ? "" : "s"}`
          });
          const plan = bits.plan(jobs as T[]);
          const generations = await runBatch({
            plan,
            prepared: prepareBatch(plan, bits.validate),
            waitForResult,
            idempotencyKey,
            intervalMs,
            timeoutMs,
            track,
            signal: extra.signal
          });
          await report({
            progress: 100,
            total: 100,
            message: waitForResult ? `${bits.title} finished` : `${bits.title} submitted`
          });
          return generations;
        })
    );
  };

  registerCreateTool<ImageJob>({
    name: "kie_create_image",
    title: "Create KIE Images",
    description:
      "Create or edit images with GPT Image 2 (default), GPT Image 2.5/2.6 Flare or Sunburst, Seedream 5.5 / 5.0 Pro / 5.0 Flash, or Nano Banana 3. Put every independent image in one `jobs` call so they run in parallel. Pass reference image URLs in inputUrls to edit. Waits by default and returns task IDs and direct image URLs.",
    jobSchema: ImageBatchJobSchema,
    maxJobs: 16,
    waitByDefault: true,
    progressLabel: "image",
    validate: validateImageCombination,
    plan: (jobs) => ({
      jobs,
      kind: "image",
      label: (job) => job.label,
      prompt: (job) => job.prompt,
      model: (job) => imageModelFor(job),
      buildInput: (job) => imageInput(job),
      callBackUrl: (job) => job.callBackUrl
    })
  });

  registerCreateTool<VideoJob>({
    name: "kie_create_video",
    title: "Create KIE Videos",
    description:
      "Create videos with Seedance 2 (default), Seedance 2.5 / 2.5 Flash / 2.6, Wan 3.0 / 3.0 Prime, or Gemini Omni 1.1 / 1.2 Flash. Put every independent shot in one `jobs` call so they submit in parallel. Videos take minutes, so this returns task IDs right away by default; collect finished clips with kie_get_creation. Cheapest smoke test: model bytedance/seedance-2-mini, 480p, 4 seconds, generateAudio false.",
    jobSchema: VideoBatchJobSchema,
    maxJobs: 16,
    waitByDefault: false,
    progressLabel: "video",
    validate: validateVideoCombination,
    plan: (jobs) => ({
      jobs,
      kind: "video",
      label: (job) => job.label,
      prompt: (job) => job.prompt,
      model: (job) => job.model,
      buildInput: (job) => videoInput(job),
      callBackUrl: (job) => job.callBackUrl
    })
  });

  registerCreateTool<SpeechJob>({
    name: "kie_create_speech",
    title: "Create KIE Speech",
    description:
      "Create voiceover or narration with ElevenLabs Turbo 2.5 (default), ElevenLabs V4, or ElevenLabs V4 Turbo. Put every line of a script in one `jobs` call so they run in parallel. Waits by default and returns task IDs and direct audio URLs.",
    jobSchema: SpeechBatchJobSchema,
    maxJobs: 16,
    waitByDefault: true,
    progressLabel: "speech",
    plan: (jobs) => ({
      jobs,
      kind: "speech",
      label: (job) => job.label,
      prompt: (job) => job.text,
      model: (job) => job.model,
      buildInput: (job) => speechInput(job),
      callBackUrl: (job) => job.callBackUrl
    })
  });

  server.registerTool(
    "kie_get_creation",
    {
      title: "Get KIE Creations",
      description:
        "Check or wait for submitted KIE tasks, including kie_market_create_task tasks, and return their media URLs. Pass every task ID you are waiting on in one call; they are polled in parallel and one failure never hides the others. Finished tasks are cached, so checking again is free. Read `outcome` on each row, not `status`: \"success\" means ready, \"failed\" is final (`error`/`errorCode` say why), and \"pending\" is the only outcome worth another call. Download anything worth keeping: KIE documents result URLs as expiring in as little as 24 hours and deletes generated media after 14 days.",
      inputSchema: {
        taskIds: z
          .array(z.string().min(1))
          .min(1)
          .max(32)
          .describe("Task IDs returned by a create tool. Pass all of them in one call rather than one call each."),
        labels: z.array(z.string().min(1).max(120)).max(32).optional().describe("Optional names, positionally matched to taskIds."),
        kinds: z.array(GenerationKindSchema).max(32).optional().describe("Optional media kinds, positionally matched to taskIds."),
        waitForResult: z
          .boolean()
          .default(true)
          .describe("Wait until every task reaches a terminal status. Set false for a single immediate status snapshot."),
        intervalMs: z.number().int().positive().max(60000).optional(),
        timeoutMs: z.number().int().positive().max(60 * 60 * 1000).optional()
      },
      outputSchema: GenerationResultSchema,
      annotations: { title: "Get KIE Creations", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ taskIds, labels, kinds, waitForResult, intervalMs, timeoutMs }, extra) =>
      safeGenerationTool(async () => {
        const report = createProgressReporter(extra);
        const track = createBatchProgressTracker({ count: taskIds.length, report, label: "Creation" });
        await report({
          progress: 0,
          total: 100,
          message: `Checking ${taskIds.length} creation${taskIds.length === 1 ? "" : "s"}`
        });
        const plan = pollPlanFromConfig(config, intervalMs);
        const settled = await Promise.allSettled(
          taskIds.map((taskId, index) =>
            waitForResult
              ? waitForMarketTask({
                  client,
                  taskId,
                  intervalMs: plan.intervalMs,
                  timeoutMs: timeoutMs ?? config.pollTimeoutMs,
                  plan,
                  store,
                  onProgress: (update) => track(index, update),
                  signal: extra.signal
                })
              : getMarketTaskCached({ client, taskId, store, signal: extra.signal, timeoutMs: plan.requestTimeoutMs })
          )
        );
        const generations = settled.map((result, index) => {
          if (result.status === "fulfilled") {
            return generationFromTask({
              taskId: taskIds[index],
              payload: result.value,
              label: labels?.[index],
              kind: kinds?.[index] as GenerationKind | undefined
            });
          }
          const pollCategory = classifyError(result.reason).category;
          return PENDING_POLL_CATEGORIES.has(pollCategory)
            ? pendingGenerationAfterPollError({
                taskId: taskIds[index],
                error: result.reason,
                label: labels?.[index],
                kind: kinds?.[index] as GenerationKind | undefined
              })
            : failedGeneration({
                taskId: taskIds[index],
                error: result.reason,
                label: labels?.[index],
                kind: kinds?.[index] as GenerationKind | undefined
              });
        });
        await report({ progress: 100, total: 100, message: "Creation checks finished" });
        return generations;
      })
  );
}
