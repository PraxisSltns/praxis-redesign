/**
 * fal: one synchronous call to a model endpoint (https://fal.run/<endpoint-id>, "Authorization: Key …").
 * Parameter names are the models' own (config.mjs). A 5xx or a time limit may come after fal did the
 * work, so such a failure counts the call's list price; a 4xx was refused before it and counts nothing.
 */
import { call } from "../http.mjs";

export async function falRun(endpointId, input, { provider, signal, timeoutMs, fetcher, listPriceUsd = 0 }) {
  const { json } = await call(
    `${provider.base}/${endpointId}`,
    { method: "POST", headers: { ...provider.headers, "Content-Type": "application/json" }, body: JSON.stringify(input) },
    { provider: "fal", model: endpointId, signal, timeoutMs, fetcher, costOnFailure: listPriceUsd },
  );
  return json;
}
