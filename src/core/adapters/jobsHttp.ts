/**
 * The page's side of the AI engine's jobs (server/engine/routes.mjs): start one, ask how it is going about
 * once a second, stop it on the server when he stops, and carry a failed one on from the stage that failed.
 * Used by the try-on adapter (tryonHttp.ts) and the avatar page (src/core/avatar.ts).
 */
import { apiUrl } from "../config";

export const JOBS_ENDPOINT = apiUrl("/api/jobs");
/** How often a running job is asked how it is going. */
export const JOB_POLL_MS = 1000;

/** One drawing from an avatar job. The image comes only with a drawing that passed the checks. */
export interface AvatarCandidate {
  candidate: number;
  similarity: number;
  passed: boolean;
  image?: string;
}

/** A job as the server reports it (jobView in server/engine/routes.mjs). */
export interface JobView {
  id: string;
  kind: "avatar" | "tryon" | "garment";
  status: "running" | "succeeded" | "failed" | "cancelled";
  stage: string | null;
  progress: string;
  /** Every stage, in order: waiting, running, done, skipped, failed or cancelled. */
  stages?: { name: string; status: string; attempts: number }[];
  error: { code: string; message: string; retryable: boolean } | null;
  result: null | {
    image?: string;
    width?: number | null;
    height?: number | null;
    outfitId?: string;
    bodyDrawn?: boolean;
    sourceGarmentIds?: string[];
    candidates?: AvatarCandidate[];
    best?: number;
    /** A garment job: whether his piece is try-on ready, and if not, why and what to do. */
    ready?: boolean;
    reason?: string | null;
    retake?: { title: string; hint: string } | null;
  };
}

export type JobError = { code: string; message: string; retryable: boolean };

const isJob = (v: unknown): v is JobView => Boolean(v && typeof v === "object" && typeof (v as JobView).id === "string" && typeof (v as JobView).status === "string");
const errorOf = (v: unknown): JobError | null => {
  const e = v && typeof v === "object" ? (v as { error?: unknown }).error : null;
  return e && typeof e === "object" ? { code: String((e as { code?: unknown }).code ?? "failed"), message: String((e as { message?: unknown }).message ?? ""), retryable: Boolean((e as { retryable?: unknown }).retryable) } : null;
};

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((done, stop) => {
    if (signal?.aborted) return stop(new DOMException("aborted", "AbortError"));
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), stop(new DOMException("aborted", "AbortError"))), { once: true });
  });

/** A job that ended without its result, or a request the server refused: its code, and the job when there is one. */
export class JobStopped extends Error {
  constructor(
    readonly error: JobError,
    readonly jobId?: string,
  ) {
    super(error.code);
  }
}

export function createJobsClient(endpoint = JOBS_ENDPOINT, fetcher: typeof fetch = (...a) => fetch(...a), pollMs = JOB_POLL_MS) {
  // The session cookie: a paid job runs only for a signed-in Premium account.
  const send = async (url: string, init: RequestInit): Promise<{ ok: boolean; status: number; body: unknown }> => {
    const res = await fetcher(url, { credentials: "include", ...init });
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      // Read as unreadable below.
    }
    return { ok: res.ok, status: res.status, body };
  };

  /**
   * Asks how a job is going until it ends; stops it on the server when the customer stops. `onJob` sees each
   * answer whole (its stages), for a screen that shows progress stage by stage.
   */
  async function follow(job: JobView, signal: AbortSignal | undefined, onProgress?: (text: string) => void, onJob?: (job: JobView) => void): Promise<JobView> {
    let current = job;
    const stop = () => void fetcher(`${endpoint}/${current.id}`, { method: "DELETE", credentials: "include" }).catch(() => undefined);
    signal?.addEventListener("abort", stop, { once: true });
    try {
      for (;;) {
        if (current.progress) onProgress?.(current.progress);
        onJob?.(current);
        if (current.status !== "running") return current;
        await pause(pollMs, signal);
        const r = await send(`${endpoint}/${current.id}`, { method: "GET", signal });
        if (!isJob(r.body)) throw new JobStopped(errorOf(r.body) ?? { code: `http_${r.status}`, message: "The service did not answer.", retryable: r.status >= 500 }, current.id);
        current = r.body;
      }
    } finally {
      signal?.removeEventListener("abort", stop);
    }
  }

  /** Starts a job. Throws JobStopped when the server refuses it (with its code: body_missing, budget_spent…). */
  async function start(body: Record<string, unknown>, signal?: AbortSignal): Promise<JobView> {
    const r = await send(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, signal, body: JSON.stringify(body) });
    if (!isJob(r.body)) throw new JobStopped(errorOf(r.body) ?? { code: `http_${r.status}`, message: "The service did not answer.", retryable: r.status >= 500 });
    return r.body;
  }

  /** Carries a failed job on from the stage that failed. */
  async function resume(id: string, signal?: AbortSignal): Promise<JobView> {
    const r = await send(`${endpoint}/${encodeURIComponent(id)}/retry`, { method: "POST", signal });
    if (!isJob(r.body)) throw new JobStopped(errorOf(r.body) ?? { code: `http_${r.status}`, message: "The service did not answer.", retryable: false });
    return r.body;
  }

  /** The finished job, or JobStopped with the job that failed (so it can be resumed); an AbortError when stopped. */
  const settled = (job: JobView): JobView => {
    if (job.status === "succeeded") return job;
    if (job.status === "cancelled") throw new DOMException("aborted", "AbortError");
    throw new JobStopped(job.error ?? { code: "failed", message: "It did not work.", retryable: true }, job.id);
  };

  return { start, follow, resume, settled };
}
