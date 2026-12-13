/** Nothing kept or logged by the AI engine holds a picture or a key (server/engine/scrub.mjs). */
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { REASON_MAX, scrub } from "../../../server/engine/scrub.mjs";

const env = { FAL_KEY: "fal-secret-1234:abcdef", GEMINI_API_KEY: "", AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG" };

describe("scrub", () => {
  it("replaces data URLs, whatever their type", () => {
    expect(scrub(`bad picture data:image/png;base64,iVBORw0KGgo= here`, { env })).toBe("bad picture [data-url] here");
    expect(scrub("data:application/octet-stream;base64,AAAA", { env })).toBe("[data-url]");
  });

  it("replaces links, keeping only the host", () => {
    expect(scrub("see https://v3.fal.media/files/abc/out.png?sig=1", { env })).toBe("see [link:v3.fal.media]");
    expect(scrub("http://user:pass@cdn.fashn.ai/x.jpg", { env })).toBe("[link:cdn.fashn.ai]");
    expect(scrub("s3://bucket/key.jpg and gs://b/o", { env })).toBe("[link:bucket] and [link:b]");
  });

  it("replaces keys: by shape, in a query, and the server's own values", () => {
    expect(scrub("Authorization: Key abcd1234:efgh5678", { env })).toBe("Authorization: Key [key]");
    expect(scrub("Bearer sk_live_1234567890", { env })).toBe("Bearer [key]");
    expect(scrub("key AIzaSyA1234567890abcdefghijklmno", { env })).toBe("key [key]");
    expect(scrub("id AKIAIOSFODNN7EXAMPLE", { env })).toBe("id [key]");
    expect(scrub("models?key=secret123&x=1", { env })).toBe("models?key=[key]&x=1");
    expect(scrub("echo fal-secret-1234:abcdef and wJalrXUtnFEMI/K7MDENG", { env })).toBe("echo [key] and [key]");
  });

  it("replaces runs of 64 base64 characters or more, and leaves shorter ones", () => {
    expect(scrub("x".repeat(63), { env })).toBe("x".repeat(63));
    expect(scrub(`a ${"Q".repeat(64)} b`, { env })).toBe("a [base64] b");
    expect(scrub(`${"ab+/".repeat(40)}==`, { env })).toBe("[base64]");
  });

  it("reads objects and buffers without their contents", () => {
    expect(scrub({ error: { message: "no", image: `data:image/jpeg;base64,${"Z".repeat(100)}` } }, { env })).toBe('{"error":{"message":"no","image":"[data-url]"}}');
    expect(scrub(Buffer.from("picture"), { env })).toBe("[bytes]");
    expect(scrub(undefined, { env })).toBe("");
  });

  it("folds whitespace, trims long text, and leaves plain text alone", () => {
    expect(scrub("  The model is\n overloaded.  ", { env })).toBe("The model is overloaded.");
    const long = scrub("word ".repeat(200), { env });
    expect(long.length).toBe(REASON_MAX);
    expect(long.endsWith("…")).toBe(true);
    expect(scrub("Rate limit exceeded, limit: 0", { env })).toBe("Rate limit exceeded, limit: 0");
  });
});
