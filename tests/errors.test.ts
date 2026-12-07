import { describe, expect, it } from "vitest";
import { classifyError, KieApiError, KieError, normalizeError } from "../src/errors.js";

describe("error classification", () => {
  it.each([
    [new KieApiError("Bad API key", { status: 401 }), "auth", false],
    [new KieApiError("Insufficient credits", { status: 402 }), "credits", false],
    [new KieApiError("Too many requests", { status: 429 }), "rate_limit", true],
    [new KieApiError("Maintenance", { status: 200, code: 455 }), "server", true],
    [new KieApiError("Server exploded", { status: 503 }), "server", true],
    [new KieApiError("Gateway timeout", { status: 504 }), "timeout", true],
    [new KieApiError("prompt is required", { status: 400 }), "input", false],
    [new KieApiError("balance too low", { status: 400 }), "credits", false],
    [new Error("Timed out waiting for KIE task task_1 after 1000ms."), "timeout", true],
    [new Error("Stopped waiting for KIE task task_1 because the client cancelled the request."), "cancelled", false],
    [new Error("Request cancelled before it reached KIE."), "cancelled", false],
    [new TypeError("fetch failed"), "network", true],
    [new TypeError("Cannot read properties of undefined (reading 'foo')"), "unknown", false],
    [new Error("Seedance 2 lastFrameUrl requires firstFrameUrl."), "input", false]
  ])("classifies %s", (error, category, retryable) => {
    expect(classifyError(error)).toMatchObject({ category, retryable });
  });

  it("honours explicit KieError category, retryable, and nextStep overrides", () => {
    const error = new KieError("Create socket reset", {
      category: "network",
      retryable: false,
      nextStep: "Check KIE logs before resubmitting."
    });
    expect(classifyError(error)).toEqual({
      category: "network",
      retryable: false,
      nextStep: "Check KIE logs before resubmitting."
    });
  });

  it("gives every error an actionable next step", () => {
    const normalized = normalizeError(new KieApiError("Too many requests", { status: 429, retryAfterMs: 2000 }));

    expect(normalized).toMatchObject({
      name: "KieApiError",
      status: 429,
      retryAfterMs: 2000,
      category: "rate_limit",
      retryable: true
    });
    expect(String(normalized.nextStep).length).toBeGreaterThan(0);
  });

  it("never resubmits after a timeout, because the paid task is still running", () => {
    expect(classifyError(new Error("Timed out waiting for KIE task task_9 after 600000ms.")).nextStep).toContain(
      "kie_get_creation"
    );
  });

  it("classifies Undici and stream transport errors even when not TypeError", () => {
    const bodyTimeout = Object.assign(new Error("Body Timeout Error"), {
      name: "BodyTimeoutError",
      code: "UND_ERR_BODY_TIMEOUT"
    });
    expect(classifyError(bodyTimeout)).toMatchObject({ category: "timeout", retryable: true });

    const socketErr = Object.assign(new Error("other side closed"), {
      name: "SocketError",
      code: "UND_ERR_SOCKET"
    });
    expect(classifyError(socketErr)).toMatchObject({ category: "network", retryable: true });

    const wrappedCause = new Error("Request stream ended", {
      cause: Object.assign(new Error("Premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" })
    });
    expect(classifyError(wrappedCause)).toMatchObject({ category: "network", retryable: true });
  });
});
