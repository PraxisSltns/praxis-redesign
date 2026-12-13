/**
 * Making one of his wardrobe pieces try-on ready (server/engine/garments.mjs): his photo of the piece goes to
 * a garment job once, under its own consent (WARDROBE_TRYON_CONSENT). The answer is ready, or the reason it
 * isn't and what to do ("Lay it flat on a plain surface"). Nothing is written here: the server keeps the
 * check and the cut-out with the piece, and the photo stays in this tab as before.
 */
import { createJobsClient, JobStopped, type JobError } from "./adapters/jobsHttp";
import { WARDROBE_TRYON_CONSENT } from "./images";
import type { Slot } from "./contracts";

export type PieceChecked =
  | { ok: true; ready: true }
  | { ok: true; ready: false; reason: string; title: string; hint: string }
  | { ok: false; error: JobError };

type Client = Pick<ReturnType<typeof createJobsClient>, "start" | "follow" | "settled">;

/** The body of POST /api/jobs for a wardrobe piece. Ids and the photo only: never his name for it. */
export const pieceRequest = (photo: string, wardrobeItemId: string, slot: Slot) => ({
  kind: "garment",
  photo,
  wardrobeItemId,
  ...(slot === "top" || slot === "bottom" || slot === "shoes" ? { slot } : {}),
  consentVersion: WARDROBE_TRYON_CONSENT,
});

/** Checks his piece and follows the job to its answer. Always resolves, except when stopped (AbortError). */
export async function checkPiece(
  input: { photo: string; wardrobeItemId: string; slot: Slot },
  options: { signal?: AbortSignal; onProgress?: (text: string) => void; client?: Client } = {},
): Promise<PieceChecked> {
  const client = options.client ?? createJobsClient();
  try {
    const started = await client.start(pieceRequest(input.photo, input.wardrobeItemId, input.slot), options.signal);
    const job = client.settled(await client.follow(started, options.signal, options.onProgress));
    const r = job.result;
    if (r?.ready === true) return { ok: true, ready: true };
    return { ok: true, ready: false, reason: r?.reason ?? "not_clothing", title: r?.retake?.title ?? "I couldn’t use that photo.", hint: r?.retake?.hint ?? "Lay it flat on a plain surface, in good light." };
  } catch (e) {
    if (e instanceof JobStopped) return { ok: false, error: e.error };
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return { ok: false, error: { code: "network", message: "The service could not be reached.", retryable: true } };
  }
}
