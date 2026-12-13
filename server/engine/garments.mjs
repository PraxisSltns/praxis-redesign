/**
 * The garment pipeline (docs/ai-engine.md, "Garment pipeline"): makes a piece try-on ready, once per piece.
 *
 *   check   Gemini: the slot (top, outer layer, bottom, shoes), flat-lay or on-model, and quality (sharp,
 *           whole, one piece). It runs first, on his photo, so a photo that fails costs about $0.003 and
 *           not a cut-out too (agreed 2026-12-11: a change to the design's order).
 *   cutout  FASHN Background Remove, only for a photo that passed.
 *   keep    the check and the cut-out, with the piece (garment-store.mjs).
 *
 * Three kinds of piece:
 *   - his wardrobe photos: a job (POST /api/jobs, kind "garment"). One that fails comes back with the
 *     reason and what to do, such as "Lay it flat on a plain surface", and he can try another photo.
 *   - Praxis library pieces and retailer products: a batch run by hand (scripts/garments.mjs), never on a
 *     request's path. One that fails is simply not offered for try-on.
 *
 * Only ids and the check's answers are logged; never a picture.
 */
import { referencePiece, REFERENCE_ROWS } from "../../src/shared/references.mjs";
import { estimateUsd } from "./config.mjs";
import { EngineError } from "./errors.mjs";
import { sniff } from "./http.mjs";

/* ------------------------------------------------------------ the verdict */

/** Why a piece isn't ready, in order of what to fix first. */
export const REASONS = ["not_clothing", "wrong_slot", "many_pieces", "cut_off", "blurry", "no_cutout"];

/**
 * What he is asked to do when his photo fails, by reason (UK English). The phone and the desktop are
 * both "the photo": he may have taken it either way.
 */
export const RETAKE = {
  not_clothing: { title: "I couldn’t see a piece of clothing.", hint: "Try a photo of one top, pair of trousers or pair of shoes." },
  wrong_slot: { title: "That looks like a different kind of piece.", hint: "Check the type you picked, or try a photo of the piece you meant." },
  many_pieces: { title: "There’s more than one piece in the photo.", hint: "Lay it flat on a plain surface, on its own." },
  cut_off: { title: "Part of the piece is out of the photo.", hint: "Lay it flat on a plain surface and get all of it in, with a little space around it." },
  blurry: { title: "The photo isn’t sharp enough.", hint: "Take it in good light and hold steady, so the fabric’s detail shows." },
  no_cutout: { title: "I couldn’t separate the piece from the background.", hint: "Lay it flat on a plain surface, in good light." },
};

const SLOT_OF = { top: { slot: "top", layer: "base" }, outer: { slot: "top", layer: "outer" }, bottom: { slot: "bottom", layer: null }, shoes: { slot: "shoes", layer: null } };

/**
 * Gemini's answer as a verdict: ready (for now: the cut-out comes next), the slot and layer, the photo type,
 * the quality and, when it fails, the first reason. `expect` is the slot he (or the catalogue) says it is.
 */
export function verdict(answer, { expect = null } = {}) {
  const kind = SLOT_OF[answer?.slot] ?? null;
  const quality = { sharp: answer?.sharp === true, whole: answer?.whole === true, onePiece: answer?.onePiece === true };
  const photoType = answer?.photoType === "on-model" ? "on-model" : "flat-lay";
  let reason = null;
  if (!kind) reason = "not_clothing";
  else if (expect && expect !== kind.slot) reason = "wrong_slot";
  else if (!quality.onePiece) reason = "many_pieces";
  else if (!quality.whole) reason = "cut_off";
  else if (!quality.sharp) reason = "blurry";
  return { ready: !reason, slot: kind?.slot ?? null, layer: kind?.layer ?? null, photoType, quality, reason };
}

/**
 * Checks one picture, then cuts it out if it passed. `call(capability, input)` is the runner's (a job) or a
 * plain adapter call (the batch). Answers the check, and the cut-out when ready.
 */
export async function prepareGarment(image, { call, expect = null }) {
  if (!Buffer.isBuffer(image) || !sniff(image)) throw new EngineError("validation_error", { reason: "the piece's photo isn't a JPEG, PNG or WebP picture", retryable: false });
  const check = verdict(await call("classifyPiece", { image }), { expect });
  if (!check.ready) return { check, cutout: null };
  try {
    return { check, cutout: await call("removeBackground", { image }) };
  } catch (e) {
    // FASHN couldn't tell the piece from what's around it: his photo's problem, not the service's.
    if (e?.code === "provider_refused" || e?.code === "validation_error") return { check: { ...check, ready: false, reason: "no_cutout" }, cutout: null };
    throw e;
  }
}

/** The most one piece can cost: the check and the cut-out. */
export const pieceEstimateUsd = () => estimateUsd("classifyPiece") + estimateUsd("removeBackground");

/* ------------------------------------------------------------ his wardrobe photo, as a job */

const WARDROBE_ID = /^wardrobe_[A-Za-z0-9_-]{1,80}$/;

export const garmentPipeline = {
  startText: "Checking your photo.",
  doneText: "Your piece is checked.",
  async prepare({ photo, wardrobeItemId, slot = null }) {
    if (!Buffer.isBuffer(photo) || !sniff(photo)) throw new EngineError("validation_error", { reason: "the photo is missing", retryable: false });
    if (!WARDROBE_ID.test(String(wardrobeItemId ?? ""))) throw new EngineError("validation_error", { reason: "the wardrobe piece is missing", retryable: false });
    return { photo, wardrobeItemId, slot: ["top", "bottom", "shoes"].includes(slot) ? slot : null };
  },
  stages: [
    {
      name: "check",
      progress: () => "Checking the photo of your piece.",
      estimateUsd: () => estimateUsd("classifyPiece"),
      async run(job, tools) {
        const check = verdict(await tools.call("classifyPiece", { image: job.input.photo }), { expect: job.input.slot });
        return { value: check, scores: { ...check.quality, flatLay: check.photoType === "flat-lay", ready: check.ready } };
      },
    },
    {
      name: "cutout",
      progress: () => "Cutting your piece out of its background.",
      estimateUsd: () => estimateUsd("removeBackground"),
      async run(job, tools) {
        if (!job.outputs.check.ready) return { value: null, scores: { skipped: true } };
        try {
          const cutout = await tools.call("removeBackground", { image: job.input.photo });
          return { value: cutout, scores: { cut: true } };
        } catch (e) {
          if (e?.code !== "provider_refused" && e?.code !== "validation_error") throw e;
          job.outputs.check = { ...job.outputs.check, ready: false, reason: "no_cutout" };
          return { value: null, scores: { cut: false } };
        }
      },
    },
    {
      name: "keep",
      progress: () => "Keeping it with your wardrobe.",
      estimateUsd: () => 0,
      async run(job, tools) {
        const store = tools.services?.garments?.store;
        if (!store) throw new EngineError("not_configured", { reason: "there's nowhere safe to keep a wardrobe piece on this server", retryable: false });
        const details = await store.save({ source: "wardrobe", pieceId: job.input.wardrobeItemId, owner: tools.owner, check: job.outputs.check, cutout: job.outputs.cutout });
        // His photo goes now; the job keeps only the answer.
        job.input = { ...job.input, photo: null };
        job.outputs.cutout = null;
        return { value: details, scores: { ready: details.ready } };
      },
    },
  ],
  result(job) {
    const d = job.outputs.keep;
    return { ...d, retake: d.ready ? null : RETAKE[d.reason] ?? RETAKE.not_clothing };
  },
};

/* ------------------------------------------------------------ library and retailer pieces, in a batch */

/** The library pieces the try-on could put on: tops, bottoms and shoes with a crop of their photograph. */
export function libraryPieces() {
  return Object.entries(REFERENCE_ROWS).flatMap(([outfitId, rows]) => rows.map((r) => referencePiece(`ref_${outfitId}_${r[0]}`))).filter((p) => p && p.region && ["top", "bottom", "shoes"].includes(p.slot));
}

/**
 * Checks and cuts out a list of pieces, within a spend limit. Each piece: { source, pieceId, expect, photo() }
 * where photo() answers its picture's bytes. Pieces already checked are skipped unless `again`.
 * Answers a report: ready, failed (with reasons), skipped, errors, spent.
 */
export async function prepareBatch(pieces, { adapters, store, maxUsd = Infinity, again = false, log = () => {}, pollMs = undefined }) {
  const report = { ready: [], failed: [], skipped: 0, errors: [], spentUsd: 0, stoppedAt: null };
  const hold = pieceEstimateUsd();
  for (const piece of pieces) {
    if (!again && (await store.details(piece.source, piece.pieceId))) {
      report.skipped += 1;
      continue;
    }
    if (report.spentUsd + hold > maxUsd) {
      report.stoppedAt = piece.pieceId;
      log(`stopped before ${piece.pieceId}: $${report.spentUsd.toFixed(4)} spent, the next could pass the $${maxUsd} limit`);
      break;
    }
    let spent = 0;
    const call = async (capability, input) => {
      try {
        const r = await adapters[capability](input, pollMs ? { pollMs } : {});
        spent += Number(r.costUsd) || 0;
        return r.output;
      } catch (e) {
        spent += Number(e?.costUsd) || 0;
        throw e;
      }
    };
    try {
      const { check, cutout } = await prepareGarment(await piece.photo(), { call, expect: piece.expect });
      await store.save({ source: piece.source, pieceId: piece.pieceId, check, cutout });
      (check.ready ? report.ready : report.failed).push(check.ready ? piece.pieceId : { pieceId: piece.pieceId, reason: check.reason });
      log(`${piece.pieceId} ${check.ready ? "ready" : `not ready: ${check.reason}`} (${check.slot ?? "?"}${check.layer ? `/${check.layer}` : ""}, ${check.photoType})`);
    } catch (e) {
      report.errors.push({ pieceId: piece.pieceId, code: e?.code ?? "error" });
      log(`${piece.pieceId} error: ${e?.code ?? "error"}`);
    } finally {
      report.spentUsd = Math.round((report.spentUsd + spent) * 10000) / 10000;
    }
  }
  return report;
}
