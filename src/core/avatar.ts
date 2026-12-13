/**
 * Making his avatar, from the page's side (docs/ai-engine.md, "Avatar pipeline"): the request, the job
 * that draws the candidates, and the picker's steps.
 *
 * His weight goes in the one request that starts the job, so the server can work out his build class;
 * it is never written to this tab, to analytics or to the record of his choice. The selfie stays in the
 * page's memory. When he picks, the server keeps that drawing, encrypted, in his account (POST
 * /api/avatar/approve) and drops his photo and the other drawings; this tab keeps only the job and the
 * drawing's number, no picture.
 */
import { ALLOW_BILLABLE_IMAGES, TRYON_ADAPTER, apiUrl } from "./config";
import { readJson, session, writeJson } from "./ids";
import { AVATAR_CONSENT, IMAGE_KEYS } from "./images";
import type { BuildId } from "../shared/body.mjs";
import { createJobsClient, JobStopped, type AvatarCandidate, type JobError } from "./adapters/jobsHttp";

export interface AvatarDetails {
  heightCm: number;
  weightKg: number;
  /** His own pick wins over the build his weight suggests; null leaves it to the weight. */
  build: BuildId | null;
}

/** The body of POST /api/jobs for an avatar. The only place his weight is put. */
export function avatarRequest(photo: string, details: AvatarDetails, consentVersion: string = AVATAR_CONSENT) {
  return {
    kind: "avatar" as const,
    photo,
    consentVersion,
    body: { heightCm: details.heightCm, weightKg: details.weightKg, ...(details.build ? { build: details.build } : {}) },
  };
}

/** Avatars need the engine on the server, and paid image calls allowed. */
export const avatarsOn = (adapter: string = TRYON_ADAPTER, billable: boolean = ALLOW_BILLABLE_IMAGES) => adapter === "http" && billable;

export type Drawn = { ok: true; jobId: string; candidates: AvatarCandidate[] } | { ok: false; error: JobError; jobId?: string };

type Client = Pick<ReturnType<typeof createJobsClient>, "start" | "follow" | "resume" | "settled">;

/**
 * Starts the avatar job (or carries a failed one on) and follows it to its drawings. Always resolves,
 * except when stopped, which rejects with an AbortError.
 */
export async function drawAvatar(
  input: { photo: string; details: AvatarDetails } | { resumeJob: string },
  options: { signal?: AbortSignal; onProgress?: (text: string) => void; client?: Client; on?: boolean } = {},
): Promise<Drawn> {
  if (!(options.on ?? avatarsOn())) return { ok: false, error: { code: "not_connected", message: "Avatars aren’t switched on.", retryable: false } };
  const client = options.client ?? createJobsClient();
  try {
    const started = "resumeJob" in input ? await client.resume(input.resumeJob, options.signal) : await client.start(avatarRequest(input.photo, input.details), options.signal);
    const job = client.settled(await client.follow(started, options.signal, options.onProgress));
    return { ok: true, jobId: job.id, candidates: job.result?.candidates ?? [] };
  } catch (e) {
    if (e instanceof JobStopped) return { ok: false, error: e.error, jobId: e.jobId };
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return { ok: false, error: { code: "network", message: "The service could not be reached.", retryable: true } };
  }
}

/* ------------------------------------------------------------ his choice */

export interface AvatarChoice {
  jobId: string;
  candidate: number;
  chosenAt: string;
}

const CHOICE_KEY = IMAGE_KEYS.avatar as string;

/** The drawing he picked, kept in this tab: a job and a number, never a picture or his weight. */
export function writeAvatarChoice(choice: AvatarChoice | null, tab: () => Storage | undefined = session): boolean {
  return writeJson(tab(), CHOICE_KEY, choice ? { jobId: choice.jobId, candidate: choice.candidate, chosenAt: choice.chosenAt } : null);
}

export function readAvatarChoice(tab: () => Storage | undefined = session): AvatarChoice | null {
  const c = readJson<AvatarChoice>(tab(), CHOICE_KEY);
  return c && typeof c.jobId === "string" && Number.isInteger(c.candidate) ? c : null;
}

/* ------------------------------------------------------------ keeping it */

export const AVATAR_ENDPOINT = apiUrl("/api/avatar");

/** Where his avatar is kept: his account, or (a developer's machine) the server's memory for now. */
export type Kept = "account" | "visit";
export type Approved = { ok: true; kept: Kept } | { ok: false; error: JobError };

/** Asks the server to keep the drawing he picked. Sends the job and the number only: no picture goes up. */
export async function approveAvatar(jobId: string, candidate: number, { fetcher = fetch, consentVersion = AVATAR_CONSENT }: { fetcher?: typeof fetch; consentVersion?: string } = {}): Promise<Approved> {
  let res: Response;
  try {
    res = await fetcher(`${AVATAR_ENDPOINT}/approve`, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jobId, candidate, consentVersion }) });
  } catch {
    return { ok: false, error: { code: "not_connected", message: "The server couldn't be reached.", retryable: true } };
  }
  const body = await res.json().catch(() => null);
  if (res.ok && body?.avatar) return { ok: true, kept: body.durable ? "account" : "visit" };
  const e = body?.error;
  return { ok: false, error: { code: typeof e?.code === "string" ? e.code : "provider_error", message: typeof e?.message === "string" ? e.message : "Your avatar wasn't kept.", retryable: res.status >= 500 } };
}

/* ------------------------------------------------------------ the picker's steps */

export type AvatarStep =
  | { step: "details" }
  | { step: "drawing"; requestId: string; progress: string | null }
  | { step: "choosing"; jobId: string; candidates: AvatarCandidate[]; selected: number; saveError?: JobError }
  | { step: "saving"; jobId: string; candidates: AvatarCandidate[]; selected: number }
  | { step: "approved"; jobId: string; candidate: number; image?: string; kept: Kept }
  | { step: "failed"; error: JobError; jobId?: string };

export type AvatarEvent =
  | { type: "SUBMIT"; requestId: string }
  | { type: "PROGRESS"; requestId: string; text: string }
  | { type: "ANSWERED"; requestId: string; drawn: Drawn }
  | { type: "SELECT"; candidate: number }
  | { type: "APPROVE" }
  | { type: "SAVED"; kept: Kept }
  | { type: "SAVE_FAILED"; error: JobError }
  | { type: "NEW_PHOTO" }
  | { type: "CANCEL" };

const NONE_PASSED: JobError = { code: "body_not_drawn", message: "None of the drawings matched well enough.", retryable: false };

export function avatarReducer(state: AvatarStep, event: AvatarEvent): AvatarStep {
  switch (event.type) {
    case "SUBMIT":
      return state.step === "details" || state.step === "failed" ? { step: "drawing", requestId: event.requestId, progress: null } : state;
    case "PROGRESS":
      return state.step === "drawing" && state.requestId === event.requestId ? { ...state, progress: event.text } : state;
    case "ANSWERED": {
      // A late answer to a request he has moved on from is ignored.
      if (state.step !== "drawing" || state.requestId !== event.requestId) return state;
      const d = event.drawn;
      if (!d.ok) return { step: "failed", error: d.error, jobId: d.jobId };
      const shown = d.candidates.filter((c) => c.passed && typeof c.image === "string" && /^data:image\//.test(c.image));
      if (!shown.length) return { step: "failed", error: NONE_PASSED, jobId: d.jobId };
      return { step: "choosing", jobId: d.jobId, candidates: shown, selected: shown[0].candidate };
    }
    case "SELECT":
      return state.step === "choosing" && state.candidates.some((c) => c.candidate === event.candidate) ? { ...state, selected: event.candidate, saveError: undefined } : state;
    case "APPROVE":
      return state.step === "choosing" ? { step: "saving", jobId: state.jobId, candidates: state.candidates, selected: state.selected } : state;
    case "SAVED":
      return state.step === "saving" ? { step: "approved", jobId: state.jobId, candidate: state.selected, image: state.candidates.find((c) => c.candidate === state.selected)?.image, kept: event.kept } : state;
    case "SAVE_FAILED":
      if (state.step !== "saving") return state;
      // The drawings have expired on the server: only a new photo helps. Anything else: pick again.
      if (event.error.code === "avatar_missing") return { step: "failed", error: event.error };
      return { step: "choosing", jobId: state.jobId, candidates: state.candidates, selected: state.selected, saveError: event.error };
    case "NEW_PHOTO":
      return { step: "details" };
    case "CANCEL":
      return state.step === "drawing" ? { step: "details" } : state;
  }
}

/** Whether Try again (carry the job on) makes sense, rather than a new photo. */
export const canResume = (state: AvatarStep) => state.step === "failed" && Boolean(state.jobId) && state.error.retryable;
