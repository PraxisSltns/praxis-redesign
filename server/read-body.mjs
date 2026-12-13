/**
 * Reads a request's body as text, refusing it part way once it passes `max` bytes (code "too_large"),
 * so a huge upload is never held whole. Shared by every JSON route.
 */

/** A 1280 px JPEG is well under 1 MB as a data URL; anything far larger is refused before it is read. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;

export function readBody(req, max = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > max) {
        reject(Object.assign(new Error("too large"), { code: "too_large" }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
