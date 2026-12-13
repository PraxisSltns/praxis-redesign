/** The avatar from the page's side (src/core/avatar.ts): the request, his choice, and the picker's states. */
import { describe, expect, it } from "vitest";
import { avatarReducer, avatarRequest, avatarsOn, canResume, drawAvatar, readAvatarChoice, writeAvatarChoice, type AvatarStep, type Drawn } from "../avatar";
import { JobStopped, type AvatarCandidate, type JobView } from "../adapters/jobsHttp";
import { AVATAR_CONSENT, IMAGE_POLICIES, disclosure } from "../images";

const PIC = "data:image/jpeg;base64,AAAA";
const candidates: AvatarCandidate[] = [
  { candidate: 0, similarity: 96, passed: true, image: PIC },
  { candidate: 1, similarity: 91, passed: true, image: PIC },
  { candidate: 2, similarity: 60, passed: false },
  { candidate: 3, similarity: 88, passed: true, image: PIC },
];
const drawn: Drawn = { ok: true, jobId: "job_1", candidates };

function memoryTab() {
  const data = new Map<string, string>();
  const storage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    clear: () => data.clear(),
    key: () => null,
    length: 0,
  } as unknown as Storage;
  return { data, tab: () => storage };
}

describe("the request", () => {
  it("carries his weight once, to work out his build, under the avatar consent", () => {
    const body = avatarRequest(PIC, { heightCm: 178, weightKg: 82.5, build: null });
    expect(body).toEqual({ kind: "avatar", photo: PIC, consentVersion: AVATAR_CONSENT, body: { heightCm: 178, weightKg: 82.5 } });
    expect(avatarRequest(PIC, { heightCm: 178, weightKg: 82.5, build: "athletic" }).body).toEqual({ heightCm: 178, weightKg: 82.5, build: "athletic" });
  });

  it("keeps only the job and the drawing's number once he picks: no picture, no weight", () => {
    const { data, tab } = memoryTab();
    writeAvatarChoice({ jobId: "job_1", candidate: 3, chosenAt: "2026-12-11T10:00:00.000Z", ...({ weightKg: 82, image: PIC } as object) }, tab);
    const kept = [...data.values()].join("");
    expect(kept).not.toMatch(/weight|82|data:image/);
    expect(readAvatarChoice(tab)).toEqual({ jobId: "job_1", candidate: 3, chosenAt: "2026-12-11T10:00:00.000Z" });
    writeAvatarChoice(null, tab);
    expect(readAvatarChoice(tab)).toBeNull();
  });

  it("is only sent when the engine is on the server and paid image calls are allowed", () => {
    expect(avatarsOn("http", true)).toBe(true);
    expect(avatarsOn("mock", true)).toBe(false);
    expect(avatarsOn("http", false)).toBe(false);
  });
});

describe("the avatar consent", () => {
  it("names every service that sees his photo, and that the avatar he picks stays in his account until he deletes it", () => {
    const d = disclosure("avatar");
    expect(IMAGE_POLICIES.avatar.consentVersion).toBe(AVATAR_CONSENT);
    for (const name of ["fal.ai", "FASHN", "Google"]) expect(d.leaves).toContain(name);
    // The face match runs on Praxis's own servers: no other company sees his face for it.
    expect(d.leaves).toContain("compared with your selfie on Praxis’s own servers");
    expect(d.leaves).not.toMatch(/Amazon|AWS|Rekognition/);
    expect(d.kept).toBe("Kept in your Praxis account.");
    expect(`${d.kept} ${d.deletion}`).toBe("Kept in your Praxis account. The avatar you pick stays there until you delete it. The selfie and the drawings you don’t pick are deleted within a day.");
    expect(`${d.why} ${d.use} ${d.leaves} ${d.deletion}`).not.toMatch(/your body|\bcolor|favorite/i);
  });
});

describe("the picker's states", () => {
  const start: AvatarStep = { step: "details" };
  const drawing = avatarReducer(start, { type: "SUBMIT", requestId: "r1" });

  it("goes from his details to drawing, with each stage's progress", () => {
    expect(drawing).toEqual({ step: "drawing", requestId: "r1", progress: null });
    const going = avatarReducer(drawing, { type: "PROGRESS", requestId: "r1", text: "Checking the drawings against your photo." });
    expect(going).toMatchObject({ progress: "Checking the drawings against your photo." });
    expect(avatarReducer(going, { type: "PROGRESS", requestId: "old", text: "x" })).toBe(going);
  });

  it("shows only the drawings that passed, with the best one chosen", () => {
    const choosing = avatarReducer(drawing, { type: "ANSWERED", requestId: "r1", drawn });
    expect(choosing).toMatchObject({ step: "choosing", jobId: "job_1", selected: 0 });
    expect(choosing.step === "choosing" && choosing.candidates.map((c) => c.candidate)).toEqual([0, 1, 3]);
  });

  it("ignores a late answer to a request he moved on from", () => {
    expect(avatarReducer(drawing, { type: "ANSWERED", requestId: "old", drawn })).toBe(drawing);
    expect(avatarReducer(start, { type: "ANSWERED", requestId: "r1", drawn })).toBe(start);
  });

  it("lets him look at each drawing, then This is me keeps the one shown", () => {
    let s = avatarReducer(drawing, { type: "ANSWERED", requestId: "r1", drawn });
    s = avatarReducer(s, { type: "SELECT", candidate: 3 });
    expect(s).toMatchObject({ selected: 3 });
    // A drawing that didn't pass can't be picked.
    expect(avatarReducer(s, { type: "SELECT", candidate: 2 })).toBe(s);
    const saving = avatarReducer(s, { type: "APPROVE" });
    expect(saving).toMatchObject({ step: "saving", jobId: "job_1", selected: 3 });
    expect(avatarReducer(saving, { type: "SAVED", kept: "account" })).toEqual({ step: "approved", jobId: "job_1", candidate: 3, image: PIC, kept: "account" });
  });

  it("goes back to the drawings when keeping fails, and to a new photo when they have expired", () => {
    const saving = avatarReducer(avatarReducer(drawing, { type: "ANSWERED", requestId: "r1", drawn }), { type: "APPROVE" });
    const again = avatarReducer(saving, { type: "SAVE_FAILED", error: { code: "sign_in_required", message: "", retryable: false } });
    expect(again).toMatchObject({ step: "choosing", selected: 0, saveError: { code: "sign_in_required" } });
    expect(avatarReducer(again, { type: "SELECT", candidate: 1 })).toMatchObject({ selected: 1, saveError: undefined });
    expect(avatarReducer(saving, { type: "SAVE_FAILED", error: { code: "avatar_missing", message: "", retryable: false } })).toMatchObject({ step: "failed", error: { code: "avatar_missing" } });
    // A late answer once he has moved on changes nothing.
    expect(avatarReducer({ step: "details" }, { type: "SAVED", kept: "account" })).toEqual({ step: "details" });
  });

  it("asks the server to keep the drawing by job and number only, never a picture", async () => {
    const { approveAvatar } = await import("../avatar");
    const sent: string[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      sent.push(`${url} ${init.body}`);
      return new Response(JSON.stringify({ avatar: { avatarId: "av_1" }, durable: true }), { status: 201 });
    }) as unknown as typeof fetch;
    expect(await approveAvatar("job_1", 2, { fetcher })).toEqual({ ok: true, kept: "account" });
    expect(sent[0]).toMatch(/\/api\/avatar\/approve /);
    expect(JSON.parse(sent[0].split(" ").slice(1).join(" "))).toEqual({ jobId: "job_1", candidate: 2, consentVersion: "avatar-2026-12-12" });
    const refused = (async () => new Response(JSON.stringify({ error: { code: "sign_in_required", message: "Sign in." } }), { status: 401 })) as unknown as typeof fetch;
    expect(await approveAvatar("job_1", 2, { fetcher: refused })).toMatchObject({ ok: false, error: { code: "sign_in_required", retryable: false } });
  });

  it("Try a new photo starts again from any step, and Stop goes back to his details", () => {
    const choosing = avatarReducer(drawing, { type: "ANSWERED", requestId: "r1", drawn });
    expect(avatarReducer(choosing, { type: "NEW_PHOTO" })).toEqual({ step: "details" });
    expect(avatarReducer({ step: "approved", jobId: "j", candidate: 0, kept: "account" }, { type: "NEW_PHOTO" })).toEqual({ step: "details" });
    expect(avatarReducer(drawing, { type: "CANCEL" })).toEqual({ step: "details" });
    expect(avatarReducer(choosing, { type: "CANCEL" })).toBe(choosing);
  });

  it("fails with the job's code, and with body_not_drawn when no drawing passed", () => {
    const failed = avatarReducer(drawing, { type: "ANSWERED", requestId: "r1", drawn: { ok: false, error: { code: "rate_limited", message: "", retryable: true }, jobId: "job_2" } });
    expect(failed).toMatchObject({ step: "failed", error: { code: "rate_limited" }, jobId: "job_2" });
    expect(canResume(failed)).toBe(true);
    const none = avatarReducer(drawing, { type: "ANSWERED", requestId: "r1", drawn: { ok: true, jobId: "job_3", candidates: [{ candidate: 0, similarity: 40, passed: false }] } });
    expect(none).toMatchObject({ step: "failed", error: { code: "body_not_drawn", retryable: false } });
    expect(canResume(none)).toBe(false);
    // Try again from a failure starts a new request.
    expect(avatarReducer(failed, { type: "SUBMIT", requestId: "r2" })).toMatchObject({ step: "drawing", requestId: "r2" });
  });
});

describe("drawing the avatar", () => {
  const job = (over: Partial<JobView>): JobView => ({ id: "job_1", kind: "avatar", status: "running", stage: null, progress: "Starting with your photo.", error: null, result: null, ...over });
  const client = (end: JobView, sent: unknown[] = []) => ({
    start: async (body: Record<string, unknown>) => (sent.push(body), job({})),
    resume: async (id: string) => (sent.push({ resume: id }), job({ id })),
    follow: async (_j: JobView, _s?: AbortSignal, onProgress?: (t: string) => void) => (onProgress?.("Drawing a full-length picture from your photo."), end),
    settled: (j: JobView) => {
      if (j.status === "succeeded") return j;
      throw new JobStopped(j.error ?? { code: "failed", message: "", retryable: true }, j.id);
    },
  });

  it("starts the job and returns its drawings, passing on the progress", async () => {
    const sent: unknown[] = [];
    const progress: string[] = [];
    const out = await drawAvatar({ photo: PIC, details: { heightCm: 180, weightKg: 80, build: null } }, { on: true, client: client(job({ status: "succeeded", result: { candidates } }), sent), onProgress: (t) => progress.push(t) });
    expect(out).toEqual({ ok: true, jobId: "job_1", candidates });
    expect(sent).toEqual([{ kind: "avatar", photo: PIC, consentVersion: AVATAR_CONSENT, body: { heightCm: 180, weightKg: 80 } }]);
    expect(progress).toEqual(["Drawing a full-length picture from your photo."]);
  });

  it("answers a failure with its code and job, and carries that job on without sending the photo or weight again", async () => {
    const failed = await drawAvatar({ photo: PIC, details: { heightCm: 180, weightKg: 80, build: null } }, { on: true, client: client(job({ status: "failed", error: { code: "provider_error", message: "", retryable: true } })) });
    expect(failed).toEqual({ ok: false, error: { code: "provider_error", message: "", retryable: true }, jobId: "job_1" });
    const sent: unknown[] = [];
    const again = await drawAvatar({ resumeJob: "job_1" }, { on: true, client: client(job({ status: "succeeded", result: { candidates } }), sent) });
    expect(again.ok).toBe(true);
    expect(sent).toEqual([{ resume: "job_1" }]);
  });

  it("sends nothing while avatars aren't switched on", async () => {
    const sent: unknown[] = [];
    const out = await drawAvatar({ photo: PIC, details: { heightCm: 180, weightKg: 80, build: null } }, { on: false, client: client(job({}), sent) });
    expect(out).toMatchObject({ ok: false, error: { code: "not_connected" } });
    expect(sent).toEqual([]);
  });
});
