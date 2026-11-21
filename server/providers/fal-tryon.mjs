/**
 * Try-on with FASHN on fal.ai (fal-ai/fashn/tryon/v1.6): the customer's photo wearing the look's top,
 * then its trousers. Chosen with TRYON_PROVIDER=fal-tryon. Paid, $0.075 a picture by fal's model page
 * (2026-11-21), so a look costs at most two.
 *
 * Off until every lock is open (server/tryon.mjs): ALLOW_BILLABLE_IMAGES=true, a signed-in Premium
 * account, and a try-on budget the owner has set (TRYON_BUDGET_USD and TRYON_DAILY_USD, both 0 by
 * default, so nothing runs). FAL_KEY is read here and never reaches the page.
 *
 * What is sent: the customer's photo (a data URL, as the page sent it) and the piece's picture. The piece's
 * picture comes from Praxis's own library photograph by the piece's id (src/shared/references.mjs), never
 * from what the browser sends. A look with no top or no trousers that the server can picture is refused
 * before anything is paid.
 *
 * sync_mode is on: fal returns the picture in the answer and, by its docs, keeps it out of the request
 * history. The picture goes back to the page in the answer; no fal address is ever shown to the customer.
 * Nothing is written to disk and nothing about the photo is logged.
 *
 * Before switching it on, confirm against fal's docs: the address (FAL_API_BASE, default https://fal.run)
 * and the key header ("Authorization: Key <FAL_KEY>"), and how long fal keeps inputs.
 */
import { referencePiece } from "../../src/shared/references.mjs";
import { referencePhoto } from "./gemini-image.mjs";

export const id = "fal-tryon";
export const billable = true;
export const MODEL = (process.env.FAL_TRYON_MODEL ?? "").trim() || "fal-ai/fashn/tryon/v1.6";
export const version = MODEL;
export const COST_PER_PICTURE_USD = 0.075;
/** The top, then the trousers. */
export const maxCostPerRequestUsd = COST_PER_PICTURE_USD * 2;

const base = () => (process.env.FAL_API_BASE ?? "").trim().replace(/\/+$/, "") || "https://fal.run";
const DATA_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

/**
 * The pieces fal is asked to put on, in order: the outermost top (the jacket over the shirt), then the
 * bottom. Only Praxis's reference pieces with a library photograph; null when either is missing.
 */
export function piecesToWear(garmentIds) {
  const pieces = garmentIds.map((g) => referencePiece(g)).filter((p) => p?.region);
  const tops = pieces.filter((p) => p.slot === "top");
  const top = tops.find((p) => p.layer === "outer") ?? tops[0];
  const bottom = pieces.find((p) => p.slot === "bottom");
  return top && bottom ? [{ piece: top, category: "tops" }, { piece: bottom, category: "bottoms" }] : null;
}

async function wear(modelImage, garmentImage, category, { signal, fetcher }) {
  const res = await fetcher(`${base()}/${MODEL}`, {
    method: "POST",
    signal,
    headers: { Authorization: `Key ${process.env.FAL_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model_image: modelImage, garment_image: garmentImage, category, mode: "balanced", garment_photo_type: "model", num_samples: 1, output_format: "jpeg", sync_mode: true }),
  });
  if (!res.ok) throw Object.assign(new Error(`fal ${res.status}`), { status: res.status });
  const out = await res.json();
  const url = out?.images?.[0]?.url;
  if (typeof url !== "string" || !DATA_URL.test(url)) throw new Error("fal sent no picture");
  return url;
}

/** One try-on. `costUsd` is what was paid, for the budget (server/tryon.mjs). */
export async function tryOn(request, { signal, fetcher = (...a) => fetch(...a) } = {}) {
  const fail = (code, message, retryable, costUsd = 0) => ({ status: "failed", error: { code, message, retryable }, costUsd });
  if (!process.env.FAL_KEY) return fail("not_configured", "The try-on service isn't set up on this server.", false);
  const plan = piecesToWear(request.garmentIds);
  if (!plan) return fail("garments_unavailable", "This look's pieces can't be tried on yet.", false);
  let picture = request.person.image;
  let costUsd = 0;
  try {
    for (const { piece, category } of plan) {
      const garment = `data:image/jpeg;base64,${(await referencePhoto({ file: piece.src, region: piece.region })).toString("base64")}`;
      // Counted before the answer: a call that fails part way may still be charged.
      costUsd += COST_PER_PICTURE_USD;
      picture = await wear(picture, garment, category, { signal, fetcher });
    }
  } catch (e) {
    if (signal?.aborted) throw e;
    return fail("provider_error", "The try-on service couldn't make the picture.", true, costUsd);
  }
  return {
    status: "ready",
    storageRef: picture,
    width: 864,
    height: 1296,
    modelVersion: MODEL,
    sourceGarmentIds: plan.map((p) => p.piece.id),
    retention: { deletable: true },
    costUsd,
  };
}
