/**
 * One error mapping for every adapter (docs/ai-engine.md, "Failure handling"). The HTTP status decides
 * first; the body only refines it where the status alone can't say:
 *
 *   400, 422   validation_error; a 422 about content policy is provider_refused
 *   401, 403   not_configured; billing_required when the body mentions balance, locked or billing
 *   402        billing_required
 *   404        model_unavailable: try the next model in the list
 *   429        rate_limited (retryable); billing_required when the body says "limit: 0" (no quota at all)
 *              or FASHN's OutOfCredits (its documented 429 for no credits left)
 *   5xx        provider_error (retryable), as is a network failure or a time limit
 *
 * Two refinements by a provider's documented error name, since AWS answers throttling and access
 * errors as 400 (API_CompareFaces): ThrottlingException and ProvisionedThroughputExceededException are
 * rate_limited; AccessDeniedException and other signing errors are not_configured.
 *
 * Every error keeps its status and a trimmed reason, scrubbed of pictures, links and keys (scrub.mjs).
 * A Google 429 says "check your plan and billing details": matching "billing" there would make every
 * rate limit permanent, so 429 never looks for it.
 */
import { scrub } from "./scrub.mjs";

/** The codes an adapter can throw. */
export const CODES = [
  "validation_error",
  "provider_refused",
  "not_configured",
  "billing_required",
  "model_unavailable",
  "rate_limited",
  "provider_error",
  "billable_off",
  "budget_spent",
  "cancelled",
];

const RETRYABLE = new Set(["rate_limited", "provider_error"]);

export class EngineError extends Error {
  constructor(code, { status = null, reason = "", provider = "", model = "", retryable, costUsd = 0 } = {}) {
    const clean = scrub(reason);
    super(`${code}${status ? ` ${status}` : ""}${clean ? `: ${clean}` : ""}`);
    this.name = "EngineError";
    this.code = code;
    this.status = status;
    this.reason = clean;
    this.provider = provider;
    this.model = model;
    this.retryable = retryable ?? RETRYABLE.has(code);
    /** What the failed call may have cost: counted by the spend guard. */
    this.costUsd = costUsd;
  }

  toJSON() {
    return { code: this.code, status: this.status, reason: this.reason, provider: this.provider, model: this.model, retryable: this.retryable };
  }
}

/** Content policy refusals: fal's content_policy_violation, FASHN's ContentModerationError, Gemini's safety reasons. */
const CONTENT = /content[_ ]policy|content_policy_violation|ContentModeration|model_moderated|flagged by a content checker|\b(?:IMAGE_)?SAFETY\b|PROHIBITED_CONTENT|BLOCKLIST/i;
const BALANCE = /balance|locked|billing/i;
const NO_QUOTA = /limit:\s*0\b|OutOfCredits/;
const THROTTLED = /ThrottlingException|ProvisionedThroughputExceededException/;
const AUTH = /AccessDeniedException|UnrecognizedClientException|ExpiredTokenException|IncompleteSignature|InvalidSignatureException|MissingAuthenticationToken|NotAuthorized/;

function codeForStatus(status, text) {
  if (status === 422) return CONTENT.test(text) ? "provider_refused" : "validation_error";
  if (status === 400) return "validation_error";
  if (status === 401 || status === 403) return BALANCE.test(text) ? "billing_required" : "not_configured";
  if (status === 402) return "billing_required";
  if (status === 404) return "model_unavailable";
  if (status === 429) return NO_QUOTA.test(text) ? "billing_required" : "rate_limited";
  if (status === 408 || status >= 500) return "provider_error";
  return "validation_error";
}

/** The error for an HTTP answer that wasn't ok. `body` is its text or parsed JSON. */
export function mapHttpError(status, body, { provider = "", model = "", costUsd = 0 } = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body ?? "");
  let code = codeForStatus(status, text);
  if ((code === "validation_error" || code === "provider_error") && THROTTLED.test(text)) code = "rate_limited";
  if (code === "validation_error" && AUTH.test(text)) code = "not_configured";
  return new EngineError(code, { status, reason: text, provider, model, costUsd });
}

/** The error for a call that never got an answer: stopped by the caller, out of time, or the network. */
export function networkError(e, { cancelled = false, timedOut = false, timeoutMs = 0, provider = "", model = "", costUsd = 0 } = {}) {
  if (cancelled) return new EngineError("cancelled", { reason: "stopped by the caller", provider, model, retryable: false, costUsd });
  if (timedOut) return new EngineError("provider_error", { reason: `no answer within ${timeoutMs} ms`, provider, model, costUsd });
  return new EngineError("provider_error", { reason: `network: ${e?.cause?.code ?? e?.code ?? e?.message ?? "failed"}`, provider, model, costUsd });
}

/**
 * A job the provider accepted but couldn't finish (HTTP 200 with a failure inside): FASHN's failed
 * predictions, Gemini's blocked prompts and empty answers.
 */
export function mapRunFailure(name, message, { provider = "", model = "", costUsd = 0 } = {}) {
  const text = `${name ?? ""}: ${message ?? ""}`;
  let code = "provider_error";
  if (CONTENT.test(String(name ?? "")) || /ContentModerationError/.test(text)) code = "provider_refused";
  else if (/InputValidationError|ImageLoadError/.test(text)) code = "validation_error";
  return new EngineError(code, { reason: text, provider, model, costUsd });
}
