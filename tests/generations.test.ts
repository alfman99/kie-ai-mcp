import { describe, expect, it } from "vitest";
import { KieApiError } from "../src/errors.js";
import {
  generationFromTask,
  GenerationResultSchema,
  generationToolResult,
  pendingGenerationAfterPollError
} from "../src/generations.js";

describe("generation results", () => {
  it("does not convert null progress or credit usage to zero", () => {
    const generation = generationFromTask({
      taskId: "task_nulls",
      payload: { data: { status: "generating", progress: null, creditsConsumed: null } }
    });

    expect(generation).not.toHaveProperty("progress");
    expect(generation).not.toHaveProperty("creditsConsumed");
  });

  it("uses a URL-derived MIME type and exposes taskIds", () => {
    const result = generationToolResult([{
      taskId: "task_mov",
      kind: "video",
      status: "success",
      outcome: "success",
      outputUrls: ["https://example.com/result.mov"]
    }]);

    expect(result.structuredContent).toMatchObject({ taskIds: ["task_mov"] });
    expect(result.content).toContainEqual(expect.objectContaining({
      type: "resource_link",
      uri: "https://example.com/result.mov",
      mimeType: "video/quicktime"
    }));
  });
});

describe("reading the finished asset out of a task record", () => {
  it("returns the documented result fields in order and ignores echoed input URLs", () => {
    const generation = generationFromTask({
      taskId: "task_urls",
      payload: {
        code: 200,
        data: {
          state: "success",
          param: JSON.stringify({
            model: "bytedance/seedance-2",
            input: { prompt: "a kite", first_frame_url: "https://cdn.test/INPUT-not-an-output.png" }
          }),
          resultJson: JSON.stringify({
            resultUrls: ["https://cdn.test/clip.mp4"],
            lastFrameUrl: ["https://cdn.test/last.png"]
          })
        }
      }
    });

    expect(generation.outcome).toBe("success");
    expect(generation.outputUrls).toEqual(["https://cdn.test/clip.mp4", "https://cdn.test/last.png"]);
  });

  it("keeps a non-URL resultObject instead of reporting an empty success", () => {
    const generation = generationFromTask({
      taskId: "task_object",
      payload: {
        data: { state: "success", resultJson: JSON.stringify({ resultObject: { subject_status: 1 } }) }
      }
    });

    expect(generation.resultObject).toEqual({ subject_status: 1 });
    expect(generation).not.toHaveProperty("warning");
  });

  it("flags a success that carried no result at all", () => {
    const generation = generationFromTask({
      taskId: "task_empty",
      payload: { data: { state: "success", resultJson: "{}" } }
    });

    expect(generation.outcome).toBe("success");
    expect(generation.warning).toMatch(/no result URLs/);
  });

  it("carries failCode, failMsg, errorCategory, retryable, and nextStep off a failed task and prints code in text", () => {
    const generation = generationFromTask({
      taskId: "task_fail",
      payload: { data: { state: "fail", failCode: "501", failMsg: "content policy" } }
    });

    expect(generation).toMatchObject({
      outcome: "failed",
      error: "content policy",
      errorCode: "501",
      errorCategory: "server",
      retryable: false,
      nextStep: expect.stringContaining("submit a new task")
    });
    const rendered = generationToolResult([generation]);
    expect((rendered.content[0] as { type: "text"; text: string }).text).toContain("code=501");
  });

  it("prefers the documented state field over a stale status field", () => {
    const generation = generationFromTask({
      taskId: "task_both",
      payload: { data: { state: "generating", status: "success" } }
    });

    expect(generation).toMatchObject({ status: "generating", outcome: "pending" });
  });

  it("truncates long prompts echoed in structured output", () => {
    const longPrompt = "A".repeat(400);
    const generation = generationFromTask({
      taskId: "task_long",
      prompt: longPrompt,
      payload: { data: { state: "success", resultJson: JSON.stringify({ resultUrls: ["https://cdn.test/a.png"] }) } }
    });

    expect(generation.prompt?.length).toBeLessThanOrEqual(240);
    expect(generation.prompt?.endsWith("…")).toBe(true);
  });

  it("does not fail outputSchema validation on unusual KIE media URLs", () => {
    const result = generationToolResult([
      {
        taskId: "task_quirky",
        kind: "image",
        status: "success",
        outcome: "success",
        outputUrls: ["https://cdn.test/path with spaces/img.png"]
      }
    ]);
    expect(() => GenerationResultSchema.parse(result.structuredContent)).not.toThrow();
  });

  it("includes deduplicated, category, retryable, warning nextStep, and resultObject in text output", () => {
    const result = generationToolResult([
      {
        taskId: "task_pending",
        kind: "video",
        status: "pending",
        outcome: "pending",
        outputUrls: [],
        deduplicated: true,
        errorCategory: "server",
        retryable: true,
        warning: "Bad Gateway",
        nextStep: "Retry polling with kie_get_creation."
      },
      {
        taskId: "task_mod",
        kind: "file",
        status: "success",
        outcome: "success",
        outputUrls: [],
        resultObject: { flagged: false }
      }
    ]);

    const text = (result.content[0] as { type: "text"; text: string }).text;
    expect(text).toContain("deduplicated");
    expect(text).toContain("category=server");
    expect(text).toContain("retryable=true");
    expect(text).toContain("Retry polling with kie_get_creation.");
    expect(text).toContain('{"flagged":false}');
  });

  it("prints nextStep in text output for submitted waitForResult=false rows and uses poll-only nextStep on poll errors", () => {
    const submitted = generationToolResult([
      {
        taskId: "task_vid_1",
        kind: "video",
        model: "bytedance/seedance-2",
        status: "submitted",
        outcome: "pending",
        outputUrls: [],
        nextStep: "Call kie_get_creation with this taskId to retrieve the result."
      }
    ]);
    expect((submitted.content[0] as { type: "text"; text: string }).text).toContain(
      "Call kie_get_creation with this taskId to retrieve the result."
    );

    const pollServerErr = pendingGenerationAfterPollError({
      taskId: "task_poll_502",
      error: new KieApiError("Bad Gateway", { status: 502 })
    });
    expect(pollServerErr.outcome).toBe("pending");
    expect(pollServerErr.nextStep).toContain("kie_get_creation");
    expect(pollServerErr.nextStep).toContain("task_poll_502");
    expect(pollServerErr.nextStep).toContain("instead of resubmitting");
  });
});
