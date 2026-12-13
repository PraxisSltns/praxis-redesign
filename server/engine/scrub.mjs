/**
 * Cleans any text before it is kept or logged: a provider's error body, a reason, a log line. Pictures
 * and keys never survive it.
 *
 * - data URLs                      → [data-url]
 * - links (http, https, s3, gs)    → [link:<host>]   (the host is kept, the path and query are not)
 * - "Key …", "Bearer …", Google and AWS key shapes, key= in a query, and the engine's own key values → [key]
 * - any run of 64 or more base64 characters → [base64]
 * Then the whitespace is folded and the text cut to `max` characters.
 */

/** Environment variables whose values are secrets. */
export const SECRET_ENVS = ["FAL_KEY", "FASHN_API_KEY", "GEMINI_API_KEY", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];

/** How long a kept reason may be. */
export const REASON_MAX = 300;

function asText(value) {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (Buffer.isBuffer(value)) return "[bytes]";
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function scrub(value, { env = process.env, max = REASON_MAX } = {}) {
  let s = asText(value);
  for (const name of SECRET_ENVS) {
    const secret = String(env?.[name] ?? "").trim();
    if (secret.length >= 8) s = s.split(secret).join("[key]");
  }
  s = s
    .replace(/data:[a-z]+\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,[A-Za-z0-9+/=%_-]*/gi, "[data-url]")
    .replace(/\b(?:https?|s3|gs):\/\/([^\s/"'<>?#]+)[^\s"'<>]*/gi, (_, host) => `[link:${host.split("@").pop().toLowerCase()}]`)
    .replace(/\b(Key|Bearer)\s+[A-Za-z0-9._:+/=-]{8,}/g, "$1 [key]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[key]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{12,}/g, "[key]")
    .replace(/([?&](?:key|api_key|apikey|token|access_token)=)[^&\s"']+/gi, "$1[key]")
    .replace(/[A-Za-z0-9+/_-]{64,}={0,2}/g, "[base64]")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
