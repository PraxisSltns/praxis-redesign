/**
 * Gemini: one JSON answer to a fixed schema (models/<model>:generateContent with responseMimeType
 * application/json and responseSchema). The models are tried in order; only a 404 (retired or renamed)
 * moves on to the next. A blocked prompt or a safety stop is provider_refused; an answer that isn't
 * JSON is provider_error.
 */
import { EngineError } from "../errors.mjs";
import { call } from "../http.mjs";

const SAFETY = /SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT/;

/** A picture as a Gemini part. */
export const inlinePart = (bytes, mimeType) => ({ inlineData: { mimeType, data: bytes.toString("base64") } });

export async function geminiJson(parts, schema, { provider, models, settings = {}, signal, timeoutMs, fetcher }) {
  let last = null;
  for (const model of models) {
    try {
      const { json } = await call(
        `${provider.base}/models/${encodeURIComponent(model)}:generateContent`,
        {
          method: "POST",
          headers: { ...provider.headers, "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ role: "user", parts }], generationConfig: { responseMimeType: "application/json", responseSchema: schema, ...settings } }),
        },
        { provider: "gemini", model, signal, timeoutMs, fetcher },
      );
      const blocked = json?.promptFeedback?.blockReason;
      const cand = json?.candidates?.[0];
      const finish = String(cand?.finishReason ?? "");
      if (blocked || SAFETY.test(finish)) throw new EngineError("provider_refused", { reason: `blocked: ${blocked ?? finish}`, provider: "gemini", model });
      const text = (cand?.content?.parts ?? []).map((p) => p?.text ?? "").join("");
      try {
        return { answer: JSON.parse(text), model };
      } catch {
        throw new EngineError("provider_error", { reason: `the answer wasn't JSON${finish ? ` (${finish})` : ""}`, provider: "gemini", model });
      }
    } catch (e) {
      if (e?.code !== "model_unavailable") throw e;
      last = e;
    }
  }
  throw last ?? new EngineError("model_unavailable", { reason: "no Gemini model is listed", provider: "gemini" });
}
