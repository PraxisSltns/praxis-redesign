/**
 * The try-on screen's logic (src/core/tryonJob.ts): words for every error code the engine can end with,
 * sorted by what he can do; when Try again is offered; the stages as he reads them; the screen's states;
 * and the calls that start the job and read or delete his avatar. No server, no browser.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  avatarWords,
  deleteAvatar,
  dressAvatar,
  dressRequest,
  ERROR_COPY,
  errorCopy,
  loadAvatar,
  plannedStages,
  retryFrom,
  stageLines,
  tryOnJobReducer,
  WAIT_MS,
  type AvatarMeta,
  type TryOnJobState,
} from "../tryonJob";
import { JobStopped, type JobView } from "../adapters/jobsHttp";
import { AVATAR_CONSENT } from "../images";

const ENGINE = new URL("../../../server/engine/", import.meta.url);
/** Every code the engine's files can send: thrown, answered, or returned by a request check. */
function serverCodes(): string[] {
  const codes = new Set<string>();
  for (const f of readdirSync(ENGINE).filter((n) => n.endsWith(".mjs"))) {
    const text = readFileSync(new URL(f, ENGINE), "utf8");
    for (const m of text.matchAll(/(?:EngineError\(|fail\()\s*"([a-z_]+)"/g)) codes.add(m[1]);
    if (f === "routes.mjs") for (const m of text.matchAll(/return "([a-z]+_[a-z_]+)";/g)) codes.add(m[1]);
    if (f === "errors.mjs") for (const m of /CODES = \[([^\]]+)\]/.exec(text)![1].matchAll(/"([a-z_]+)"/g)) codes.add(m[1]);
  }
  return [...codes].sort();
}
/** The page's own codes (src/core/tryonJob.ts, jobsHttp.ts). */
const PAGE_CODES = ["network", "bad_response", "wrong_outfit", "failed", "not_connected"];

const avatar: AvatarMeta = { avatarId: "av_1", build: "athletic", stature: "medium", source: "drawn", approvedAt: "2026-12-11T10:00:00.000Z" };
const failedWith = (code: string, over: Partial<Extract<TryOnJobState, { step: "failed" }>> = {}): TryOnJobState => ({ step: "failed", avatar, error: { code, message: "", retryable: true }, retried: false, at: 1000, ...over });
const ALL_COPY = () => JSON.stringify([ERROR_COPY, avatarWords(avatar), avatarWords({ source: "photo" })]);

describe("every error code has words", () => {
  it("covers each code the engine and the page can send, with its own entry", () => {
    const codes = [...serverCodes(), ...PAGE_CODES];
    // The scan found the codes it should: a sign the patterns still match the files.
    expect(codes).toEqual(expect.arrayContaining(["rate_limited", "billing_required", "check_failed", "avatar_missing", "garments_unavailable", "consent_missing", "timed_out"]));
    const missing = codes.filter((c) => !Object.prototype.hasOwnProperty.call(ERROR_COPY, c));
    expect(missing).toEqual([]);
    for (const c of codes) {
      expect(ERROR_COPY[c].title, c).toMatch(/\S/);
      expect(ERROR_COPY[c].body, c).toMatch(/\S/);
    }
  });

  it("reads an unknown code as a provider's error, with one Try again", () => {
    expect(errorCopy("http_502")).toEqual(ERROR_COPY.failed);
    expect(errorCopy(undefined).kind).toBe("retry");
  });

  it("asks for a new photo, with the reason, when his photo was the problem", () => {
    const photo = ["person_not_found", "person_not_allowed", "photo_unsuitable", "photo_retake", "photo_too_small", "body_not_drawn"];
    for (const c of photo) expect(ERROR_COPY[c].kind, c).toBe("photo");
    // Each says why: no two reasons are the same words.
    expect(new Set(photo.map((c) => ERROR_COPY[c].body)).size).toBe(photo.length);
    expect(ERROR_COPY.photo_retake.body).toMatch(/too dark, blurred or cut off/);
    for (const c of photo) expect(retryFrom(failedWith(c))).toBeNull();
  });

  it("says try-on isn't available right now, with no Try again, when the problem is on our side", () => {
    for (const c of ["billing_required", "not_configured", "model_unavailable"]) {
      expect(ERROR_COPY[c]).toMatchObject({ kind: "ours", title: "Try-on isn’t available right now." });
      expect(ERROR_COPY[c].body).not.toMatch(/try again/i);
      expect(retryFrom(failedWith(c))).toBeNull();
    }
  });

  it("asks him to try again in a minute when the service is busy", () => {
    expect(ERROR_COPY.rate_limited.body).toMatch(/Try again in a minute/);
    expect(retryFrom(failedWith("rate_limited"))).toBe(1000 + WAIT_MS);
    // Busy is busy, even after a retry.
    expect(retryFrom(failedWith("rate_limited", { retried: true }))).toBe(1000 + WAIT_MS);
  });

  it("offers one retry for a timeout or a provider's error, and no second", () => {
    for (const c of ["timed_out", "provider_error", "network"]) {
      expect(retryFrom(failedWith(c))).toBe(1000);
      expect(retryFrom(failedWith(c, { retried: true }))).toBeNull();
    }
  });

  it("is in UK English, and never calls a drawn body his own", () => {
    const text = ALL_COPY();
    expect(text).not.toMatch(/\b(colou?r(?<!colour)|center|favorite|gray|canceled|realiz|organiz|analyz)/i);
    expect(text).not.toMatch(/\byour (own )?body\b/i);
    expect(avatarWords(avatar)).toBe("The face is based on your selfie. The body is drawn from the build and height you chose.");
  });
});

describe("the stages he sees", () => {
  const stages = (over: Record<string, string>) => ["trousers", "inner", "top", "shoes", "venue", "check"].map((name) => ({ name, status: over[name] ?? "waiting", attempts: 0 }));

  it("leaves out skipped stages and calls the top over a shirt the jacket", () => {
    expect(stageLines(stages({ trousers: "done", inner: "running" }))).toEqual([
      { name: "trousers", label: "The trousers", state: "done" },
      { name: "inner", label: "The shirt", state: "now" },
      { name: "top", label: "The jacket", state: "next" },
      { name: "shoes", label: "The shoes", state: "next" },
      { name: "venue", label: "The place and the light", state: "next" },
      { name: "check", label: "A last check", state: "next" },
    ]);
    const plain = stageLines(stages({ inner: "skipped", shoes: "skipped" }));
    expect(plain.map((l) => l.label)).toEqual(["The trousers", "The top", "The place and the light", "A last check"]);
  });

  it("shows a stage being run again as in progress, not done", () => {
    const rerun = stageLines(stages({ trousers: "running", inner: "done", top: "done", shoes: "done", venue: "waiting", check: "waiting" }));
    expect(rerun.filter((l) => l.state === "now").map((l) => l.name)).toEqual(["trousers"]);
  });

  it("plans the stages from the look before the server answers", () => {
    const planned = plannedStages([
      { source: "reference", id: "a", slot: "top", layer: "outer" },
      { source: "reference", id: "b", slot: "top", layer: "base" },
      { source: "reference", id: "c", slot: "bottom" },
    ]);
    expect(planned.map((s) => `${s.name}:${s.status}`)).toEqual(["trousers:waiting", "inner:waiting", "top:waiting", "shoes:skipped", "venue:waiting", "check:waiting"]);
  });
});

describe("the screen's states", () => {
  const job = (stages: JobView["stages"]): JobView => ({ id: "j1", kind: "tryon", status: "running", stage: "trousers", progress: "", error: null, result: null, stages });

  it("goes from checking to no avatar, or to ready", () => {
    expect(tryOnJobReducer({ step: "checking" }, { type: "AVATAR", answer: { ok: true, avatar: null, durable: true }, at: 0 })).toEqual({ step: "no_avatar" });
    expect(tryOnJobReducer({ step: "checking" }, { type: "AVATAR", answer: { ok: true, avatar, durable: true }, at: 0 })).toEqual({ step: "ready", avatar });
    const down = tryOnJobReducer({ step: "checking" }, { type: "AVATAR", answer: { ok: false, error: { code: "not_configured", message: "", retryable: false } }, at: 5 });
    expect(down).toMatchObject({ step: "failed", avatar: null, error: { code: "not_configured" } });
    expect(retryFrom(down)).toBeNull();
  });

  it("runs, follows the stages, and ends in a picture, a failure or a stop", () => {
    const planned = plannedStages([]);
    let s = tryOnJobReducer({ step: "ready", avatar }, { type: "START", stages: planned });
    expect(s).toMatchObject({ step: "running", retried: false });
    s = tryOnJobReducer(s, { type: "JOB", job: job([{ name: "trousers", status: "running", attempts: 1 }]) });
    expect(s.step === "running" && s.stages).toEqual([{ name: "trousers", status: "running", attempts: 1 }]);
    expect(tryOnJobReducer(s, { type: "DONE", dressed: { ok: true, jobId: "j1", image: "data:image/jpeg;base64,AA" }, at: 9 })).toMatchObject({ step: "result", image: "data:image/jpeg;base64,AA" });
    expect(tryOnJobReducer(s, { type: "STOPPED" })).toEqual({ step: "stopped", avatar, retried: false });
    const failed = tryOnJobReducer(s, { type: "DONE", dressed: { ok: false, error: { code: "timed_out", message: "", retryable: true }, jobId: "j1" }, at: 9 });
    expect(failed).toMatchObject({ step: "failed", jobId: "j1", retried: false, at: 9 });
    // The one retry is spent: the next failure offers none.
    const again = tryOnJobReducer(failed, { type: "RETRY", stages: planned });
    expect(again).toMatchObject({ step: "running", retried: true });
    const twice = tryOnJobReducer(again, { type: "DONE", dressed: { ok: false, error: { code: "timed_out", message: "", retryable: true } }, at: 20 });
    expect(retryFrom(twice)).toBeNull();
  });

  it("ignores answers that come after a stop", () => {
    const stopped: TryOnJobState = { step: "stopped", avatar, retried: false };
    expect(tryOnJobReducer(stopped, { type: "DONE", dressed: { ok: true, jobId: "j", image: "x" }, at: 1 })).toBe(stopped);
    expect(tryOnJobReducer(stopped, { type: "JOB", job: job([]) })).toBe(stopped);
  });
});

describe("the job and his avatar, over the wire", () => {
  const input = { outfitId: "o1", garmentIds: ["g1"], pieces: [{ source: "reference" as const, id: "ref_a", slot: "top" as const }], scene: { venue: "BAR", time: "NIGHT" }, device: "phone" as const };
  const done = (result: JobView["result"]): JobView => ({ id: "j1", kind: "tryon", status: "succeeded", stage: null, progress: "", error: null, result, stages: [] });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Fn = (...args: any[]) => Promise<JobView>;
  const client = (over: Partial<Record<"start" | "resume" | "follow", Fn>> = {}) => {
    const calls: string[] = [];
    return {
      calls,
      start: async (body: Record<string, unknown>) => (calls.push(`start ${JSON.stringify(body)}`), done(null)),
      resume: async (id: string) => (calls.push(`resume ${id}`), done(null)),
      follow: async (j: JobView, _s?: AbortSignal, _p?: unknown, onJob?: (j: JobView) => void) => (onJob?.(j), done({ image: "data:image/jpeg;base64,AA", outfitId: "o1" })),
      settled: (j: JobView) => {
        if (j.status !== "succeeded") throw new JobStopped(j.error!, j.id);
        return j;
      },
      ...over,
    };
  };

  it("asks for his approved avatar under the avatar's consent, with the look's pieces", () => {
    expect(dressRequest(input)).toEqual({ kind: "tryon", avatar: "approved", consentVersion: AVATAR_CONSENT, outfitId: "o1", garmentIds: ["g1"], pieces: input.pieces, scene: input.scene, device: "phone" });
    expect(dressRequest({ ...input, pieces: [] })).not.toHaveProperty("pieces");
  });

  it("answers the picture, or the job's code, and carries a failed job on when asked", async () => {
    const c = client();
    expect(await dressAvatar(input, { client: c })).toEqual({ ok: true, jobId: "j1", image: "data:image/jpeg;base64,AA" });
    await dressAvatar(input, { client: c, resumeJob: "j0" });
    expect(c.calls[1]).toBe("resume j0");
    const busy = client({ follow: async () => ({ ...done(null), status: "failed", error: { code: "rate_limited", message: "", retryable: true } }) });
    expect(await dressAvatar(input, { client: busy })).toEqual({ ok: false, error: { code: "rate_limited", message: "", retryable: true }, jobId: "j1" });
    const refused = client({
      start: async () => {
        throw new JobStopped({ code: "avatar_missing", message: "", retryable: false });
      },
    });
    expect(await dressAvatar(input, { client: refused })).toMatchObject({ ok: false, error: { code: "avatar_missing" } });
  });

  it("refuses an answer for another look, or without a picture it can show", async () => {
    expect(await dressAvatar(input, { client: client({ follow: async () => done({ image: "data:image/jpeg;base64,AA", outfitId: "other" }) }) })).toMatchObject({ ok: false, error: { code: "wrong_outfit" } });
    expect(await dressAvatar(input, { client: client({ follow: async () => done({ image: "https://elsewhere.example/x.jpg", outfitId: "o1" }) }) })).toMatchObject({ ok: false, error: { code: "bad_response" } });
  });

  it("stops when he stops: an AbortError, not a failure", async () => {
    const stopping = client({
      follow: async () => {
        throw new DOMException("aborted", "AbortError");
      },
    });
    await expect(dressAvatar(input, { client: stopping })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("reads and deletes his avatar", async () => {
    const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } })) as unknown as typeof fetch;
    expect(await loadAvatar(answer(200, { avatar, durable: true }))).toEqual({ ok: true, avatar: { ...avatar, buildFrom: undefined }, durable: true });
    expect(await loadAvatar(answer(200, { avatar: null, durable: true }))).toEqual({ ok: true, avatar: null, durable: true });
    expect(await loadAvatar(answer(401, { error: { code: "sign_in_required" } }))).toMatchObject({ ok: false, error: { code: "sign_in_required" } });
    expect(await deleteAvatar(answer(200, { deleted: true }))).toEqual({ ok: true });
    expect(await deleteAvatar(answer(500, {}))).toMatchObject({ ok: false });
  });
});
