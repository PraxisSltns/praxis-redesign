/**
 * The engine's HTTP calls and pictures. Every provider client goes through `call`, so every failure is
 * mapped the same way (errors.mjs), and every picture in or out goes through `dataUrl` and `pictureFrom`.
 * Pictures are Buffers in memory only: nothing here writes or logs one.
 */
import { EngineError, mapHttpError, networkError } from "./errors.mjs";

/** The largest picture read back from a provider's link. */
export const MAX_PICTURE_BYTES = 30 * 1024 * 1024;

/** The picture's type from its first bytes, or null. */
export function sniff(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/** A picture as a data URL, for the providers that take one. Refuses anything that isn't a JPEG, PNG or WebP. */
export function dataUrl(bytes, { provider = "", model = "" } = {}) {
  const type = sniff(bytes);
  if (!type) throw new EngineError("validation_error", { reason: "the picture isn't a JPEG, PNG or WebP", provider, model });
  return `data:${type};base64,${bytes.toString("base64")}`;
}

const isLoopback = (host) => host === "127.0.0.1" || host === "localhost" || host === "[::1]";
const hostAllowed = (host, allowed) => allowed.some((a) => host === a || host.endsWith(`.${a}`));

/**
 * One request to a provider. Answers `{ json, headers, status }` (or `{ bytes, headers, status }` with
 * `binary`, for an answer that is a picture) or throws an EngineError. `signal` is the caller's (Stop);
 * `timeoutMs` is this call's own limit.
 */
export async function call(url, init, { provider, model = "", signal, timeoutMs = 30_000, fetcher = fetch, costOnFailure = 0, binary = false } = {}) {
  const timer = AbortSignal.timeout(timeoutMs);
  const both = signal ? AbortSignal.any([signal, timer]) : timer;
  const why = (e) => networkError(e, { cancelled: Boolean(signal?.aborted), timedOut: timer.aborted, timeoutMs, provider, model, costUsd: costOnFailure });
  let res;
  let text;
  let bytes = null;
  try {
    res = await fetcher(url, { ...init, signal: both });
    if (binary) {
      bytes = Buffer.from(await res.arrayBuffer());
      text = res.ok ? "" : bytes.toString("utf8");
    } else text = await res.text();
  } catch (e) {
    throw why(e);
  }
  if (!res.ok) {
    // A 5xx may come after the work was done and paid for; a 4xx was refused before it.
    throw mapHttpError(res.status, text, { provider, model, costUsd: res.status >= 500 ? costOnFailure : 0 });
  }
  if (binary) return { bytes, headers: res.headers, status: res.status };
  try {
    return { json: text ? JSON.parse(text) : {}, headers: res.headers, status: res.status };
  } catch {
    throw new EngineError("provider_error", { status: res.status, reason: "the answer wasn't JSON", provider, model, costUsd: costOnFailure });
  }
}

/**
 * A picture a provider sent back: a data URL in the answer, or a link on one of the provider's own hosts
 * (https only; plain http only to this machine, for the stand-in). Answers `{ bytes, type }`.
 */
export async function pictureFrom(ref, { allowedHosts = [], standin = false, provider = "", model = "", signal, timeoutMs = 30_000, fetcher = fetch } = {}) {
  const fail = (reason) => new EngineError("provider_error", { reason, provider, model });
  if (typeof ref !== "string" || !ref) throw fail("no picture in the answer");
  const inline = /^data:(image\/[a-z0-9.+-]+)(?:;[^,;]*)*;base64,([A-Za-z0-9+/=\s]+)$/i.exec(ref);
  if (inline) {
    const bytes = Buffer.from(inline[2], "base64");
    if (!sniff(bytes)) throw fail("the picture in the answer couldn't be read");
    return { bytes, type: sniff(bytes) };
  }
  let u;
  try {
    u = new URL(ref);
  } catch {
    throw fail("no picture in the answer");
  }
  const local = standin && u.protocol === "http:" && isLoopback(u.hostname);
  if (!local && !(u.protocol === "https:" && hostAllowed(u.hostname, allowedHosts))) throw fail(`a picture link on a host that isn't the provider's: ${u.hostname}`);
  const timer = AbortSignal.timeout(timeoutMs);
  let res;
  let bytes;
  try {
    res = await fetcher(u.href, { signal: signal ? AbortSignal.any([signal, timer]) : timer, redirect: "error" });
    if (!res.ok) throw fail(`the picture link answered ${res.status}`);
    const size = Number(res.headers.get("content-length") ?? 0);
    if (size > MAX_PICTURE_BYTES) throw fail("the picture is too large");
    bytes = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    if (e instanceof EngineError) throw e;
    throw networkError(e, { cancelled: Boolean(signal?.aborted), timedOut: timer.aborted, timeoutMs, provider, model });
  }
  if (bytes.length > MAX_PICTURE_BYTES || !sniff(bytes)) throw fail("the picture link didn't give a picture");
  return { bytes, type: sniff(bytes) };
}
