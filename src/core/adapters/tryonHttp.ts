/**
 * The try-on adapter for the AI engine. It talks to this app's own server (server/engine/routes.mjs),
 * never to a provider directly, so no provider key is ever in the page.
 *
 * A try-on is a job: POST /api/jobs starts it and answers its id at once, GET /api/jobs/:id is asked
 * about once a second for its stage and progress text, and DELETE /api/jobs/:id stops it when the
 * customer does. A job that failed with an error that can be retried is carried on with
 * POST /api/jobs/:id/retry, from the stage that failed, so nothing already made is paid for twice.
 *
 * A selfie is two jobs: an avatar job draws a full-length body from it and scores the drawings, then a
 * try-on job dresses the best one. The drawings stay on the server; the try-on names one by number. The
 * answer then says the body is drawn.
 *
 * Every answer is checked here before the screen sees it. Billable: it only runs when the deployment
 * allows paid image calls, and the server has its own switches as well.
 */
import { newId } from "../ids";
import type { GeneratedImage, TryOnAdapter, TryOnInput } from "../vision";
import { createJobsClient, JOB_POLL_MS, JOBS_ENDPOINT, JobStopped, type JobView } from "./jobsHttp";

export { JOBS_ENDPOINT, JOB_POLL_MS };

export const ENGINE_ID = "praxis-engine";

const STATUSES = new Set(["ready", "pending", "failed", "disabled"]);
/** Codes that mean no picture can be made here at all, rather than that this one went wrong. */
const NOT_ON = new Set(["billable_off", "not_configured", "budget_spent", "no_provider"]);

/** Checks a picture answer. Anything that does not fit becomes a failed result, never a crash. */
export function readGeneratedImage(raw: unknown, fallback: { outfitId: string; garmentIds: string[] }): GeneratedImage {
  const failed = (code: string, message: string): GeneratedImage => ({
    imageId: newId("img"),
    outfitId: fallback.outfitId,
    kind: "try_on",
    sourceGarmentIds: fallback.garmentIds,
    provider: "unknown",
    modelVersion: "unknown",
    status: "failed",
    error: { code, message, retryable: true },
    createdAt: new Date().toISOString(),
    retention: { deletable: true },
  });
  if (!raw || typeof raw !== "object") return failed("bad_response", "The try-on service sent something unreadable.");
  const r = raw as Partial<GeneratedImage>;
  if (typeof r.status !== "string" || !STATUSES.has(r.status)) return failed("bad_response", "The try-on service sent an unknown status.");
  if (r.outfitId !== fallback.outfitId) return failed("wrong_outfit", "The try-on service answered for a different look.");
  if (r.status === "ready" && (typeof r.storageRef !== "string" || !/^(https:|data:image\/)/.test(r.storageRef))) return failed("bad_response", "The try-on service sent no picture.");
  return {
    imageId: typeof r.imageId === "string" ? r.imageId : newId("img"),
    outfitId: r.outfitId,
    kind: "try_on",
    sourceGarmentIds: Array.isArray(r.sourceGarmentIds) ? r.sourceGarmentIds.map(String) : fallback.garmentIds,
    provider: typeof r.provider === "string" ? r.provider : "unknown",
    modelVersion: typeof r.modelVersion === "string" ? r.modelVersion : "unknown",
    status: r.status,
    error: r.error && typeof r.error === "object" ? { code: String(r.error.code), message: String(r.error.message), retryable: Boolean(r.error.retryable) } : undefined,
    width: typeof r.width === "number" ? r.width : undefined,
    height: typeof r.height === "number" ? r.height : undefined,
    storageRef: r.storageRef,
    ...(typeof r.jobId === "string" ? { jobId: r.jobId } : {}),
    ...(typeof r.bodyDrawn === "boolean" ? { bodyDrawn: r.bodyDrawn } : {}),
    createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date().toISOString(),
    retention: r.retention && typeof r.retention === "object" ? { deletable: Boolean(r.retention.deletable), deleteAfter: r.retention.deleteAfter } : { deletable: true },
  };
}

export function createHttpTryOn(endpoint = JOBS_ENDPOINT, fetcher: typeof fetch = (...a) => fetch(...a), pollMs = JOB_POLL_MS): TryOnAdapter {
  const { start, follow, resume, settled } = createJobsClient(endpoint, fetcher, pollMs);

  const device = (input: TryOnInput) => input.device ?? (typeof window !== "undefined" && window.matchMedia?.("(min-width: 1024px)").matches ? "desktop" : "phone");

  async function dress(input: TryOnInput, from: { avatarJob: string; candidate: number } | null, signal?: AbortSignal, onProgress?: (text: string) => void) {
    const job = await start(
      {
        kind: "tryon",
        outfitId: input.outfitId,
        garmentIds: input.garmentIds,
        consentVersion: input.person.consentVersion,
        ...(from ? from : input.avatar === "approved" ? { avatar: "approved" } : { person: input.person.ref }),
        ...(input.pieces?.length ? { pieces: input.pieces } : {}),
        ...(input.scene ? { scene: input.scene } : {}),
        device: device(input),
      },
      signal,
    );
    return settled(await follow(job, signal, onProgress));
  }

  /** From a finished avatar job to the try-on of its best drawing. */
  async function fromAvatar(avatar: JobView, input: TryOnInput, signal?: AbortSignal, onProgress?: (text: string) => void) {
    const best = avatar.result?.best ?? 0;
    return dress(input, { avatarJob: avatar.id, candidate: best }, signal, onProgress);
  }

  return {
    id: "http-try-on",
    version: "2.0.0",
    billable: true,
    async tryOn(input, options) {
      const signal = options?.signal;
      const onProgress = options?.onProgress;
      const answer = (job: JobView): GeneratedImage =>
        readGeneratedImage(
          {
            imageId: newId("img"),
            jobId: job.id,
            outfitId: job.result?.outfitId,
            kind: "try_on",
            sourceGarmentIds: job.result?.sourceGarmentIds,
            provider: ENGINE_ID,
            modelVersion: "jobs-1",
            status: "ready",
            storageRef: job.result?.image,
            width: job.result?.width ?? undefined,
            height: job.result?.height ?? undefined,
            bodyDrawn: job.result?.bodyDrawn,
            createdAt: new Date().toISOString(),
            retention: { deletable: true },
          },
          input,
        );
      try {
        if (input.resumeJob) {
          const resumed = settled(await follow(await resume(input.resumeJob, signal), signal, onProgress));
          return answer(resumed.kind === "avatar" ? await fromAvatar(resumed, input, signal, onProgress) : resumed);
        }
        if (input.framing === "selfie") {
          const avatar = await start({ kind: "avatar", photo: input.person.ref, body: input.body, consentVersion: input.person.consentVersion }, signal);
          return answer(await fromAvatar(settled(await follow(avatar, signal, onProgress)), input, signal, onProgress));
        }
        return answer(await dress(input, null, signal, onProgress));
      } catch (e) {
        if (!(e instanceof JobStopped)) throw e;
        return readGeneratedImage(
          {
            status: NOT_ON.has(e.error.code) ? "disabled" : "failed",
            outfitId: input.outfitId,
            sourceGarmentIds: input.garmentIds,
            provider: ENGINE_ID,
            modelVersion: "jobs-1",
            error: e.error,
            ...(e.jobId ? { jobId: e.jobId } : {}),
          },
          input,
        );
      }
    },
  };
}

export const httpTryOn = createHttpTryOn();
