/**
 * See it on me with the AI engine (VITE_TRYON_ADAPTER=http): his approved avatar is dressed in one look by a
 * try-on job (server/engine/pipelines.mjs), and the screen follows it stage by stage. Everything the screen
 * needs that isn't drawing lives here, so it can be tested without a browser:
 *
 *   - the words for every error code a job or a request can end with, sorted by what he can do about it;
 *   - the stages as he reads them;
 *   - the screen's states (tryOnJobReducer) and when Try again is offered;
 *   - starting and following the job, and reading or deleting his avatar (GET and DELETE /api/avatar).
 *
 * Wording rule: a drawn body is never called his own. The face is based on his selfie; the body is drawn
 * from the build and height he chose.
 */
import { createJobsClient, JobStopped, type JobError, type JobView } from "./adapters/jobsHttp";
import { apiUrl } from "./config";
import { AVATAR_CONSENT } from "./images";
import type { TryOnPiece, TryOnScene } from "./vision";

/* ------------------------------------------------------------ what went wrong, in his words */

/**
 * What he can do about it:
 *   photo   his photo was the problem: take a new one (on the avatar page), and here is why;
 *   avatar  he has no avatar, or must agree again: make it;
 *   ours    a problem on Praxis's side: try-on isn't available right now, and no Try again;
 *   wait    the service is busy: Try again in a minute;
 *   retry   a timeout or a provider's error: one Try again;
 *   look    this look can't be tried on: pick another;
 *   today   today's try-ons are used up;
 *   account he must sign in, or it is part of Premium;
 *   stopped he stopped it.
 */
export type ErrorKind = "photo" | "avatar" | "ours" | "wait" | "retry" | "look" | "today" | "account" | "stopped";
export interface ErrorCopy {
  kind: ErrorKind;
  title: string;
  body: string;
}

const OURS = "Nothing was made. It’s a problem on our side, not with you or your photo, and I can’t say yet when it will be back.";
const ONCE = "Nothing was made. You can try once more.";
const ours = (): ErrorCopy => ({ kind: "ours", title: "Try-on isn’t available right now.", body: OURS });
const photo = (body: string): ErrorCopy => ({ kind: "photo", title: "I need a new photo of you.", body });
const retry = (title: string): ErrorCopy => ({ kind: "retry", title, body: ONCE });

/** Every code a try-on job, its request or the page's own checks can end with. */
export const ERROR_COPY: Record<string, ErrorCopy> = {
  // His photo: a new one, and why.
  person_not_found: photo("I couldn’t see one face clearly in your photo. Take a new selfie facing the camera, in even light, with nothing covering your face."),
  person_not_allowed: photo("See it on me is for adults only, so I can’t use that photo."),
  photo_unsuitable: photo("That photo isn’t one I can use. Take a plain selfie of you on your own, facing the camera."),
  photo_retake: photo("Your photo is too dark, blurred or cut off. Take a new one in even light, with your whole face in it."),
  photo_missing: photo("Your photo didn’t arrive. Take it again."),
  photo_too_small: photo("Your photo is too small to work from. Take a new one with the camera, or use a larger photo."),
  too_large: photo("Your photo is too large to send. Use a smaller one."),
  unsupported_type: photo("I can’t read that kind of file. Use a JPEG, PNG or HEIC photo."),
  body_not_drawn: photo("I couldn’t draw a picture that looked enough like you. Take a new selfie, facing the camera in even light."),
  body_missing: photo("I need your build and height to draw you. Choose them with your photo, then try again."),
  provider_refused: photo("The picture service wouldn’t work with that photo. Take a different one."),
  // His avatar.
  avatar_missing: { kind: "avatar", title: "Make your avatar first.", body: "See it on me dresses your avatar. Make it once from a selfie, then come back to this look." },
  consent_missing: { kind: "avatar", title: "I need your agreement again.", body: "The wording about how your photo is used has changed. Read it and agree on the avatar page, then come back to this look." },
  // Praxis's side: no Try again.
  billing_required: ours(),
  not_configured: ours(),
  model_unavailable: ours(),
  billable_off: ours(),
  no_provider: ours(),
  validation_error: ours(),
  invalid_request: ours(),
  avatar_unreadable: ours(),
  not_connected: ours(),
  // Busy: a minute.
  rate_limited: { kind: "wait", title: "The try-on service is busy.", body: "Nothing was made. Try again in a minute." },
  // A timeout or a provider's error: once more.
  timed_out: retry("The try-on took too long."),
  provider_error: retry("The try-on service had a problem."),
  network: retry("I couldn’t reach the try-on service."),
  bad_response: retry("The try-on service sent something I couldn’t read."),
  check_failed: retry("I couldn’t get this look right on your avatar."),
  scene_not_made: retry("I couldn’t set this look in the place and light you chose."),
  wrong_outfit: retry("The answer was for a different look."),
  not_found: retry("That try-on has expired."),
  failed: retry("The try-on didn’t work this time."),
  // The look.
  garments_unavailable: { kind: "look", title: "This look can’t be tried on yet.", body: "One of its pieces isn’t ready for try-on. Go back and pick another look." },
  garments_missing: { kind: "look", title: "This look can’t be tried on yet.", body: "It needs a top and trousers to put on. Go back and pick another look." },
  outfit_missing: { kind: "look", title: "I lost track of the look.", body: "Go back to your looks and choose it again." },
  // The day's limit.
  budget_spent: { kind: "today", title: "That’s all the try-ons for today.", body: "Nothing was made. You can try this look again tomorrow." },
  account_daily_cap: { kind: "today", title: "That’s all the try-ons for today.", body: "Nothing was made. You can try this look again tomorrow." },
  // The account.
  sign_in_required: { kind: "account", title: "Sign in to see a look on you.", body: "Your avatar is kept in your account, so See it on me needs you signed in." },
  premium_required: { kind: "account", title: "See it on me is part of Premium.", body: "Your avatar and every try-on come with Premium." },
  // He stopped it.
  cancelled: { kind: "stopped", title: "Stopped.", body: "Nothing more was made. Start it again whenever you like." },
};

/** The words for a code. An unknown code (http_502 and the like) reads as a provider's error: one Try again. */
export function errorCopy(code: string | undefined): ErrorCopy {
  return (code && Object.prototype.hasOwnProperty.call(ERROR_COPY, code) ? ERROR_COPY[code] : null) ?? ERROR_COPY.failed;
}

/** How long rate_limited waits before Try again. */
export const WAIT_MS = 60_000;

/* ------------------------------------------------------------ the stages, as he reads them */

export type StageView = { name: string; status: string; attempts: number };
export type StageLine = { name: string; label: string; state: "done" | "now" | "next" };

const LABELS: Record<string, string> = {
  trousers: "The trousers",
  inner: "The shirt",
  top: "The top",
  shoes: "The shoes",
  venue: "The place and the light",
  check: "A last check",
};

/** The stages he sees: the skipped ones left out; a top over a shirt called the jacket. */
export function stageLines(stages: StageView[]): StageLine[] {
  const layered = stages.some((s) => s.name === "inner" && s.status !== "skipped");
  let seenNow = false;
  return stages
    .filter((s) => s.status !== "skipped" && Object.prototype.hasOwnProperty.call(LABELS, s.name))
    .map((s) => {
      const state: StageLine["state"] = s.status === "done" ? "done" : !seenNow && (s.status === "running" || s.status === "failed") ? "now" : "next";
      if (state === "now") seenNow = true;
      return { name: s.name, label: s.name === "top" && layered ? "The jacket" : LABELS[s.name], state };
    });
}

/** Before the server's first answer: the stages a look with these pieces goes through. */
export function plannedStages(pieces: TryOnPiece[]): StageView[] {
  const tops = pieces.filter((p) => p.slot === "top");
  const layered = tops.some((p) => p.layer === "outer") && tops.length > 1;
  const wait = (name: string, on = true): StageView => ({ name, status: on ? "waiting" : "skipped", attempts: 0 });
  return [wait("trousers"), wait("inner", layered), wait("top"), wait("shoes", pieces.some((p) => p.slot === "shoes")), wait("venue"), wait("check")];
}

/* ------------------------------------------------------------ his avatar */

export const AVATAR_ENDPOINT = apiUrl("/api/avatar");

export interface AvatarMeta {
  avatarId: string;
  build: string;
  stature: string;
  buildFrom?: string;
  /** "drawn": from a selfie, the body drawn; "photo": from his own full-length photo. */
  source: "drawn" | "photo" | string;
  approvedAt: string;
}

/** How the picture of him came about, never calling a drawn body his own. */
export function avatarWords(avatar: Pick<AvatarMeta, "source"> | null): string {
  return avatar?.source === "photo" ? "Your avatar is from your full-length photo." : "The face is based on your selfie. The body is drawn from the build and height you chose.";
}

export type AvatarAnswer = { ok: true; avatar: AvatarMeta | null; durable: boolean } | { ok: false; error: JobError };

const failed = (code: string, retryable = true): { ok: false; error: JobError } => ({ ok: false, error: { code, message: "", retryable } });

/** Whether he has an approved avatar (GET /api/avatar). */
export async function loadAvatar(fetcher: typeof fetch = fetch): Promise<AvatarAnswer> {
  try {
    const res = await fetcher(AVATAR_ENDPOINT, { credentials: "include", headers: { Accept: "application/json" } });
    const body = await res.json().catch(() => null);
    if (!res.ok) return failed(typeof body?.error?.code === "string" ? body.error.code : `http_${res.status}`, res.status >= 500);
    const a = body?.avatar;
    const avatar = a && typeof a.avatarId === "string" ? { avatarId: a.avatarId, build: String(a.build ?? ""), stature: String(a.stature ?? ""), buildFrom: a.buildFrom, source: String(a.source ?? "drawn"), approvedAt: String(a.approvedAt ?? "") } : null;
    return { ok: true, avatar, durable: Boolean(body?.durable) };
  } catch {
    return failed("network");
  }
}

/** His avatar's picture, as an object URL for an <img>; null when it can't be read. Revoke it when done. */
export async function avatarPicture(fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    const res = await fetcher(`${AVATAR_ENDPOINT}/image`, { credentials: "include" });
    if (!res.ok || !/^image\//.test(res.headers.get("content-type") ?? "")) return null;
    return URL.createObjectURL(await res.blob());
  } catch {
    return null;
  }
}

/** Deletes his avatar (DELETE /api/avatar). */
export async function deleteAvatar(fetcher: typeof fetch = fetch): Promise<{ ok: true } | { ok: false; error: JobError }> {
  try {
    const res = await fetcher(AVATAR_ENDPOINT, { method: "DELETE", credentials: "include" });
    if (!res.ok) return failed(`http_${res.status}`);
    return { ok: true };
  } catch {
    return failed("network");
  }
}

/* ------------------------------------------------------------ the job */

export interface DressInput {
  outfitId: string;
  garmentIds: string[];
  pieces: TryOnPiece[];
  scene?: TryOnScene;
  device: "phone" | "desktop";
}

export type Dressed = { ok: true; jobId: string; image: string } | { ok: false; error: JobError; jobId?: string };

type Client = Pick<ReturnType<typeof createJobsClient>, "start" | "follow" | "resume" | "settled">;

/** The body of POST /api/jobs: his approved avatar, the look's pieces by id, the moment's ids. */
export const dressRequest = (input: DressInput) => ({
  kind: "tryon",
  avatar: "approved",
  consentVersion: AVATAR_CONSENT,
  outfitId: input.outfitId,
  garmentIds: input.garmentIds,
  // None named: the server takes the garment ids as the library pieces they stand for.
  ...(input.pieces.length ? { pieces: input.pieces } : {}),
  ...(input.scene ? { scene: input.scene } : {}),
  device: input.device,
});

/**
 * Dresses his avatar in the look, or carries a failed job on from the stage that failed (`resumeJob`).
 * Always resolves, except when stopped, which rejects with an AbortError (the job is stopped on the server).
 */
export async function dressAvatar(input: DressInput, options: { signal?: AbortSignal; onJob?: (job: JobView) => void; resumeJob?: string; client?: Client } = {}): Promise<Dressed> {
  const client = options.client ?? createJobsClient();
  try {
    const started = options.resumeJob ? await client.resume(options.resumeJob, options.signal) : await client.start(dressRequest(input), options.signal);
    const job = client.settled(await client.follow(started, options.signal, undefined, options.onJob));
    const image = job.result?.image;
    if (job.result?.outfitId !== undefined && job.result.outfitId !== input.outfitId) return { ok: false, error: { code: "wrong_outfit", message: "", retryable: true }, jobId: job.id };
    if (typeof image !== "string" || !/^data:image\/(jpeg|png|webp);base64,/.test(image)) return { ok: false, error: { code: "bad_response", message: "", retryable: false }, jobId: job.id };
    return { ok: true, jobId: job.id, image };
  } catch (e) {
    if (e instanceof JobStopped) return { ok: false, error: e.error, jobId: e.jobId };
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    return { ok: false, error: { code: "network", message: "", retryable: true } };
  }
}

/* ------------------------------------------------------------ the screen's states */

export type TryOnJobState =
  | { step: "checking" }
  | { step: "no_avatar" }
  | { step: "ready"; avatar: AvatarMeta }
  | { step: "running"; avatar: AvatarMeta; stages: StageView[]; retried: boolean }
  | { step: "result"; avatar: AvatarMeta; image: string; jobId: string }
  | { step: "stopped"; avatar: AvatarMeta; retried: boolean }
  | { step: "failed"; avatar: AvatarMeta | null; error: JobError; jobId?: string; retried: boolean; at: number };

export type TryOnJobEvent =
  | { type: "AVATAR"; answer: AvatarAnswer; at: number }
  | { type: "START"; stages: StageView[] }
  | { type: "RETRY"; stages: StageView[] }
  | { type: "JOB"; job: JobView }
  | { type: "DONE"; dressed: Dressed; at: number }
  | { type: "STOPPED" };

export function tryOnJobReducer(state: TryOnJobState, event: TryOnJobEvent): TryOnJobState {
  switch (event.type) {
    case "AVATAR":
      if (!event.answer.ok) return { step: "failed", avatar: null, error: event.answer.error, retried: true, at: event.at };
      return event.answer.avatar ? { step: "ready", avatar: event.answer.avatar } : { step: "no_avatar" };
    case "START":
      return state.step === "ready" || state.step === "stopped" || state.step === "result" ? { step: "running", avatar: state.avatar, stages: event.stages, retried: state.step === "stopped" && state.retried } : state;
    case "RETRY":
      return state.step === "failed" && state.avatar ? { step: "running", avatar: state.avatar, stages: event.stages, retried: true } : state;
    case "JOB":
      return state.step === "running" && Array.isArray(event.job.stages) && event.job.stages.length ? { ...state, stages: event.job.stages } : state;
    case "DONE":
      if (state.step !== "running") return state;
      return event.dressed.ok
        ? { step: "result", avatar: state.avatar, image: event.dressed.image, jobId: event.dressed.jobId }
        : { step: "failed", avatar: state.avatar, error: event.dressed.error, jobId: event.dressed.jobId, retried: state.retried, at: event.at };
    case "STOPPED":
      return state.step === "running" ? { step: "stopped", avatar: state.avatar, retried: state.retried } : state;
  }
}

/**
 * Whether Try again is offered, and from when. A timeout or a provider's error: once. Busy: after a minute.
 * A problem on Praxis's side, with his photo, his avatar, the look or today's limit: never here.
 */
export function retryFrom(state: TryOnJobState): number | null {
  if (state.step !== "failed" || !state.avatar) return null;
  const { kind } = errorCopy(state.error.code);
  if (kind === "wait") return state.at + WAIT_MS;
  if (kind === "retry" && !state.retried) return state.at;
  return null;
}
