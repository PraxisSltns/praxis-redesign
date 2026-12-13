/** The AI engine's one error mapping (server/engine/errors.mjs): status first, then the body. */
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { EngineError, mapHttpError, mapRunFailure, networkError } from "../../../server/engine/errors.mjs";

const code = (status: number, body: unknown) => mapHttpError(status, body).code;

describe("the error mapping, by status first", () => {
  it("400 and 422 are validation errors; a 422 about content policy is a refusal", () => {
    expect(code(400, { detail: "Bad request" })).toBe("validation_error");
    expect(code(422, { detail: [{ type: "value_error", msg: "bad value" }] })).toBe("validation_error");
    expect(code(422, { detail: [{ type: "content_policy_violation", msg: "flagged by a content checker" }] })).toBe("provider_refused");
    expect(code(422, "ContentModerationError: flagged")).toBe("provider_refused");
  });

  it("401 and 403 are configuration, unless the body is about balance, a lock or billing", () => {
    expect(code(401, { error: "UnauthorizedAccess", message: "Unauthorized: Invalid token" })).toBe("not_configured");
    expect(code(403, { error: { message: "Permission denied" } })).toBe("not_configured");
    expect(code(403, { detail: "User is locked. Reason: Exhausted balance." })).toBe("billing_required");
    expect(code(401, "The billing account is closed")).toBe("billing_required");
  });

  it("402 is billing, 404 is a model that's gone", () => {
    expect(code(402, "")).toBe("billing_required");
    expect(code(404, { error: { status: "NOT_FOUND" } })).toBe("model_unavailable");
  });

  it("a 429 is a rate limit even when Google's message mentions billing; only limit: 0 or OutOfCredits means no quota", () => {
    const google = { error: { code: 429, message: "You exceeded your current quota, please check your plan and billing details.", status: "RESOURCE_EXHAUSTED" } };
    const e = mapHttpError(429, google);
    expect(e.code).toBe("rate_limited");
    expect(e.retryable).toBe(true);
    expect(code(429, { error: { message: "Quota exceeded for metric: x, limit: 0, model: gemini-2.5-flash" } })).toBe("billing_required");
    expect(code(429, { error: "OutOfCredits", message: "No credits remaining" })).toBe("billing_required");
    expect(mapHttpError(429, "limit: 0").retryable).toBe(false);
  });

  it("5xx is a provider error that can be retried", () => {
    for (const s of [500, 502, 503, 504]) {
      const e = mapHttpError(s, "overloaded");
      expect(e.code).toBe("provider_error");
      expect(e.retryable).toBe(true);
    }
  });

  it("AWS's documented 400 throttling and access errors are read by name", () => {
    expect(code(400, { __type: "ThrottlingException", message: "Rate exceeded" })).toBe("rate_limited");
    expect(code(400, { __type: "ProvisionedThroughputExceededException" })).toBe("rate_limited");
    expect(code(500, { __type: "ThrottlingException" })).toBe("rate_limited");
    expect(code(400, { __type: "AccessDeniedException" })).toBe("not_configured");
    expect(code(400, { __type: "InvalidParameterException", message: "There are no faces in the image." })).toBe("validation_error");
  });

  it("keeps the status and a scrubbed, trimmed reason", () => {
    const pic = `data:image/jpeg;base64,${"A".repeat(500)}`;
    const e = mapHttpError(422, { detail: [{ type: "image_load_error", input: pic, url: "https://fal.media/files/x/y.png?token=abc" }], key: "Key abcdefgh:12345678" });
    expect(e).toBeInstanceOf(EngineError);
    expect(e.status).toBe(422);
    expect(e.reason).not.toMatch(/data:image|AAAAAAAA|files\/x|abcdefgh/);
    expect(e.reason).toMatch(/\[data-url\]/);
    expect(e.reason).toMatch(/\[link:fal\.media\]/);
    expect(mapHttpError(500, "x".repeat(2000)).reason.length).toBeLessThanOrEqual(300);
    expect(e.message).not.toMatch(/base64,/);
    expect(JSON.parse(JSON.stringify(e))).toEqual({ code: "validation_error", status: 422, reason: e.reason, provider: "", model: "", retryable: false });
  });

  it("network failures and time limits are retryable; a Stop is not", () => {
    expect(networkError(new Error("ECONNRESET")).code).toBe("provider_error");
    expect(networkError(new Error("x")).retryable).toBe(true);
    const late = networkError(new Error("aborted"), { timedOut: true, timeoutMs: 1000 });
    expect(late.code).toBe("provider_error");
    expect(late.reason).toMatch(/1000 ms/);
    const stop = networkError(new Error("aborted"), { cancelled: true });
    expect(stop.code).toBe("cancelled");
    expect(stop.retryable).toBe(false);
  });

  it("reads a failed job's error name", () => {
    expect(mapRunFailure("ContentModerationError", "flagged").code).toBe("provider_refused");
    expect(mapRunFailure("InputValidationError", "too small").code).toBe("validation_error");
    expect(mapRunFailure("ImageLoadError", "can't load").code).toBe("validation_error");
    expect(mapRunFailure("PipelineError", "oops").code).toBe("provider_error");
    expect(mapRunFailure("ThirdPartyError", "down").retryable).toBe(true);
  });
});
