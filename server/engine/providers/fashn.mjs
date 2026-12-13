/**
 * FASHN's own API (docs.fashn.ai): POST /v1/run { model_name, inputs } answers a prediction id; GET
 * /v1/status/<id> answers its status (starting, in_queue, processing, completed, failed) until it is done.
 * A failed prediction carries { name, message } and, by FASHN's docs, uses no credits.
 *
 * The cost is the x-fashn-credits-used header times the dollars per credit (config.mjs), or the
 * credits the config expects when the header isn't there.
 */
import { EngineError, mapRunFailure } from "../errors.mjs";
import { call } from "../http.mjs";
import { PROVIDERS } from "../config.mjs";

const wait = (ms, signal) =>
  new Promise((done, stop) => {
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), stop(signal.reason)), { once: true });
  });

const DONE = new Set(["completed", "failed"]);

export async function fashnRun(modelName, inputs, options) {
  try {
    return await runAndPoll(modelName, inputs, options);
  } catch (e) {
    // Each call gets only the time left, so a late one says the whole limit, not what remained of it.
    if (e?.code === "provider_error" && /^no answer within/.test(e.reason ?? "")) throw new EngineError("provider_error", { reason: `no answer within ${options.timeoutMs} ms`, provider: "fashn", model: modelName });
    throw e;
  }
}

async function runAndPoll(modelName, inputs, { provider, signal, timeoutMs, fetcher, pollMs = PROVIDERS.fashn.pollMs, expectedCredits = 0 }) {
  const ctx = { provider: "fashn", model: modelName, signal, fetcher };
  const started = Date.now();
  const left = () => Math.max(1, timeoutMs - (Date.now() - started));
  const headers = { ...provider.headers, "Content-Type": "application/json" };
  const run = await call(`${provider.base}${PROVIDERS.fashn.runPath}`, { method: "POST", headers, body: JSON.stringify({ model_name: modelName, inputs }) }, { ...ctx, timeoutMs: left() });
  const id = run.json?.id;
  if (typeof id !== "string" || !id) throw new EngineError("provider_error", { reason: "no prediction id in the answer", provider: "fashn", model: modelName });

  for (;;) {
    if (Date.now() - started >= timeoutMs) throw new EngineError("provider_error", { reason: `no answer within ${timeoutMs} ms`, provider: "fashn", model: modelName });
    try {
      await wait(pollMs, signal);
    } catch {
      throw new EngineError("cancelled", { reason: "stopped by the caller", provider: "fashn", model: modelName, retryable: false });
    }
    const status = await call(`${provider.base}${PROVIDERS.fashn.statusPath(id)}`, { method: "GET", headers: provider.headers }, { ...ctx, timeoutMs: left() });
    const s = status.json?.status;
    if (!DONE.has(s)) continue;
    if (s === "failed") throw mapRunFailure(status.json?.error?.name, status.json?.error?.message, { provider: "fashn", model: modelName });
    const header = status.headers.get(PROVIDERS.fashn.creditsHeader) ?? run.headers.get(PROVIDERS.fashn.creditsHeader);
    const credits = header === null || header === "" ? NaN : Number(header);
    const used = Number.isFinite(credits) && credits >= 0 ? credits : expectedCredits;
    return { output: Array.isArray(status.json?.output) ? status.json.output : [], costUsd: Math.round(used * PROVIDERS.fashn.usdPerCredit * 10000) / 10000 };
  }
}
