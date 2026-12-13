/**
 * The avatar on the server, end to end on stand-ins: the job (server/engine/pipelines.mjs: check, describe,
 * draw, score), the encrypted store (avatar-store.mjs) and its routes (avatar-routes.mjs). Every call goes
 * through a fetcher that refuses any host but this machine: nothing reaches a real provider or costs anything.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { createStandin, poseAnswer } from "../../../scripts/tryon-standin.mjs";
// @ts-expect-error plain JavaScript module
import { AVATAR_CONSENT, createEngine, handleJobs } from "../../../server/engine/routes.mjs";
// @ts-expect-error plain JavaScript module
import { handleAvatar } from "../../../server/engine/avatar-routes.mjs";
// @ts-expect-error plain JavaScript module
import { createAvatarStore, masterKey, memoryAvatarRows, memoryObjects, seal, unseal } from "../../../server/engine/avatar-store.mjs";
// @ts-expect-error plain JavaScript module
import { avatarPrompt, faceCrop, poseCheck, templateFor } from "../../../server/engine/pipelines.mjs";
// @ts-expect-error plain JavaScript module
import { JOBS } from "../../../server/engine/config.mjs";
// @ts-expect-error plain JavaScript module
import { makeTemplates, TEMPLATE_SET, templatePrompt } from "../../../scripts/body-templates.mjs";
// @ts-expect-error plain JavaScript module
import { createAdapters } from "../../../server/engine/adapters.mjs";
import { readBody } from "../../shared/body.mjs";

const BYTES = readFileSync(new URL("../../../public/images/date_sharper_01.jpg", import.meta.url));
const PHOTO = `data:image/jpeg;base64,${BYTES.toString("base64")}`;

type Call = { provider: string; path: string; outcome: string };
type Job = { id: string; status: string; stages: { name: string; status: string; attempts: number }[]; error: { code: string; retryable: boolean } | null; result: { candidates: { candidate: number; similarity: number; passed: boolean; image?: string }[]; best: number } | null };

const standin = createStandin({ slowMs: 50 });
const lines: Record<string, unknown>[] = [];
let api: Server;
let base = "";
let env: Record<string, string> = {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let engine: any;
let who = "acct_1";
let avatars: { store: ReturnType<typeof createAvatarStore>; durable: boolean } | null;
const objects = memoryObjects();
const rows = memoryAvatarRows();

const localOnly = ((url: string | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  if (u.hostname !== "127.0.0.1") throw new Error(`a test tried to reach ${u.hostname}`);
  return fetch(url, init);
}) as typeof fetch;

beforeAll(async () => {
  await new Promise<void>((r) => standin.server.listen(0, "127.0.0.1", r));
  env = { AI_ENGINE: "standin", AI_ENGINE_STANDIN_URL: `http://127.0.0.1:${(standin.server.address() as AddressInfo).port}` };
  engine = await createEngine({ env, fetcher: localOnly, sleep: async () => {}, log: (f: Record<string, unknown>) => lines.push(f), settings: { ...JOBS, backoffMs: 1, providerPollMs: 5 } });
  api = createServer((req, res) => {
    const opts = { engine: Promise.resolve(engine), who };
    void handleAvatar(req, res, { ...opts, avatars }).then((handled: boolean) => (handled ? undefined : handleJobs(req, res, opts)));
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => api.close(r));
  await new Promise((r) => standin.server.close(r));
});
beforeEach(() => {
  standin.reset();
  lines.length = 0;
  who = "acct_1";
  avatars = { store: createAvatarStore({ objects, rows, key: { id: "k1", key: Buffer.alloc(32, 7) } }), durable: true };
});

const post = (path: string, body: unknown) => localOnly(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const avatarJob = async (body: unknown = { build: "athletic", stature: "medium" }): Promise<Job> => {
  const started = await (await post("/api/jobs", { kind: "avatar", photo: PHOTO, consentVersion: AVATAR_CONSENT, body })).json();
  await engine.runner.done(started.id);
  return (await localOnly(`${base}/api/jobs/${started.id}`)).json();
};
const calls = (provider: string) => (standin.calls as Call[]).filter((c) => c.provider === provider);
const pose = (kind: string, change: (a: ReturnType<typeof poseAnswer>) => void = () => {}) => {
  const a = poseAnswer(kind);
  change(a);
  return { kind: "ok", answer: a };
};
const PLAIN_PHOTO = pose("photo");
const notPlain = { kind: "ok", answer: { plainClothes: false, plausibleAnatomy: true, noGlitches: true } };

/* ------------------------------------------------------------ the job */

describe("the avatar job", () => {
  it("checks the photo, describes the body, draws four in one call at 9:16, and keeps the best two that pass", async () => {
    const job = await avatarJob();
    expect(job.status).toBe("succeeded");
    expect(job.stages.map((s) => [s.name, s.status])).toEqual([
      ["check", "done"],
      ["describe", "done"],
      ["draw", "done"],
      ["score", "done"],
    ]);
    expect(calls("fal")).toHaveLength(1);
    expect(calls("fal")[0].path).toBe("/fal/google/nano-banana-2.1/edit");
    // Pose on his photo, then on each drawing; a face match and a Gemini check for each that is whole.
    expect(calls("ai")).toHaveLength(5);
    expect(calls("face")).toHaveLength(4);
    expect(job.result?.candidates).toHaveLength(2);
    expect(job.result?.candidates.every((c) => c.passed && /^data:image\/jpeg/.test(c.image ?? ""))).toBe(true);
    const score = lines.find((l) => l.stage === "score");
    expect(score?.scores).toEqual({ similarity: [92.5, 92.5, 92.5, 92.5], fullLength: 4, onePerson: 4, plain: 4, passed: 4 });
    expect(lines.find((l) => l.stage === "describe")?.scores).toEqual({ template: false, fullLength: false, pickedBuild: true });
  });

  it("turns height and weight into a build, and his own pick wins over it", async () => {
    await avatarJob({ heightCm: 183, weightKg: 97.3 });
    expect(lines.find((l) => l.stage === "describe")?.scores).toMatchObject({ pickedBuild: false });
    lines.length = 0;
    await avatarJob({ heightCm: 183, weightKg: 97.3, build: "slim" });
    expect(lines.find((l) => l.stage === "describe")?.scores).toMatchObject({ pickedBuild: true });
    expect(JSON.stringify(lines)).not.toMatch(/97\.3|weight/i);
  });

  it("drops a drawing with two people, or with the feet or head out of the picture, before paying to check its face", async () => {
    standin.queue(
      "ai",
      PLAIN_PHOTO,
      pose("candidate", (a) => {
        a.persons = 2;
        a.poses.push(a.poses[0]);
      }),
      pose("candidate", (a) => {
        a.poses[0].keypoints.left_ankle.y = 1.02;
        a.poses[0].keypoints.left_heel.y = 1.04;
        a.poses[0].keypoints.left_foot_index.visibility = 0.1;
      }),
      pose("candidate", (a) => {
        a.poses[0].keypoints.nose.y = 0.05;
      }),
    );
    const job = await avatarJob();
    expect(job.status).toBe("succeeded");
    expect(job.result?.candidates).toHaveLength(1);
    expect(calls("face")).toHaveLength(1);
    expect(lines.find((l) => l.stage === "score")?.scores).toMatchObject({ fullLength: 1, onePerson: 3, passed: 1 });
  });

  it("drops a drawing whose face doesn't match, or that isn't plain or has glitches", async () => {
    standin.queue("face", "refuse");
    standin.queue("gemini", "ok", notPlain);
    const job = await avatarJob();
    expect(job.result?.candidates).toHaveLength(2);
    expect(lines.find((l) => l.stage === "score")?.scores).toMatchObject({ similarity: [92.5, 92.5, 92.5, 0], plain: 2, passed: 2 });
  });

  it("draws once more when none pass, and keeps what passes the second time", async () => {
    standin.queue("face", "refuse", "refuse", "refuse", "refuse");
    const job = await avatarJob();
    expect(job.status).toBe("succeeded");
    expect(calls("fal")).toHaveLength(2);
    expect(job.stages.find((s) => s.name === "draw")?.attempts).toBe(2);
    expect(lines.map((l) => l.outcome)).toContain("rerun:draw");
  });

  it("asks for a new photo when none pass twice: no third drawing, and nothing to pick", async () => {
    standin.queue("face", ...Array(8).fill("refuse"));
    const job = await avatarJob();
    expect(job.status).toBe("failed");
    expect(job.error).toMatchObject({ code: "photo_retake", retryable: false });
    expect(calls("fal")).toHaveLength(2);
    expect(job.result).toBeNull();
    // Both drawings are counted.
    expect(engine.guard.snapshot().totalUsd).toBeGreaterThan(0);
  });

  it("doesn't draw a full-length photo: it goes through the same checks and is the one to approve", async () => {
    standin.queue("ai", pose("candidate"));
    const job = await avatarJob();
    expect(job.status).toBe("succeeded");
    expect(calls("fal")).toHaveLength(0);
    expect(job.result?.candidates).toHaveLength(1);
    expect(calls("face")).toHaveLength(1);
    expect(calls("gemini")).toHaveLength(2);
    expect(lines.find((l) => l.stage === "draw")?.costUsd).toBe(0);

    const res = await post("/api/avatar/approve", { jobId: job.id, candidate: 0, consentVersion: AVATAR_CONSENT });
    expect(res.status).toBe(201);
    expect((await res.json()).avatar).toMatchObject({ source: "photo", build: "athletic", stature: "medium" });
  });

  it("asks for a new photo, without drawing, when a full-length photo fails the checks", async () => {
    standin.queue("ai", pose("candidate"));
    standin.queue("gemini", "ok", notPlain);
    const job = await avatarJob();
    expect(job.error).toMatchObject({ code: "photo_retake", retryable: false });
    expect(calls("fal")).toHaveLength(0);
  });

  it("stops a photo that isn't clearly of an adult before anything is drawn", async () => {
    standin.queue("gemini", { kind: "ok", answer: { onePerson: true, faceVisible: true, adult: false, suitable: true, problems: [] } });
    const job = await avatarJob();
    expect(job.error).toMatchObject({ code: "person_not_allowed" });
    expect(calls("ai")).toHaveLength(0);
    expect(calls("fal")).toHaveLength(0);
  });

  it("retries the pose service when it is busy, and logs no picture anywhere", async () => {
    standin.queue("ai", "503");
    const job = await avatarJob();
    expect(job.status).toBe("succeeded");
    expect(lines.find((l) => l.stage === "describe")?.attempts).toBe(2);
    expect(JSON.stringify(lines)).not.toMatch(/data:|base64|\/9j\//);
  });
});

/* ------------------------------------------------------------ pose, the crop and the templates */

describe("pose, the face crop and the templates", () => {
  it("calls him whole only when one person's head and both feet are inside the picture", () => {
    expect(poseCheck(poseAnswer("candidate"))).toEqual({ onePerson: true, fullLength: true });
    expect(poseCheck(poseAnswer("photo"))).toEqual({ onePerson: true, fullLength: false });
    expect(poseCheck({ persons: 0, poses: [] })).toEqual({ onePerson: false, fullLength: false });
    const one = poseAnswer("candidate");
    one.poses[0].keypoints.right_ankle.visibility = 0.2;
    expect(poseCheck(one).fullLength).toBe(true); // the heel still shows the foot
    for (const k of ["right_ankle", "right_heel", "right_foot_index"]) one.poses[0].keypoints[k].visibility = 0.2;
    expect(poseCheck(one).fullLength).toBe(false);
  });

  it("cuts the face at full resolution, centred on the nose; the whole picture when no face was found", async () => {
    const big = await sharp({ create: { width: 900, height: 1600, channels: 3, background: "#ccbbaa" } }).jpeg().toBuffer();
    const crop = await faceCrop(big, poseAnswer("candidate"));
    const m = await sharp(crop).metadata();
    // The ears are 0.08 of 900 px apart: 72 px, times 2.6, at the picture's own scale.
    expect([m.width, m.height]).toEqual([187, 187]);
    const blind = poseAnswer("candidate");
    blind.poses[0].keypoints.nose.visibility = 0.1;
    expect(await faceCrop(big, blind)).toBe(big);
  });

  it("follows a body template when there is one, and the words alone when there isn't", () => {
    const body = readBody({ build: "broad", stature: "tall" });
    expect(avatarPrompt(body, { template: true })).toMatch(/Image 2 shows the body shape/);
    expect(avatarPrompt(body)).not.toMatch(/Image 2/);
    expect(avatarPrompt(body)).toMatch(/plain fitted white crew neck t-shirt.*light grey.*white leather trainers/s);
    expect(avatarPrompt(body)).toMatch(/9:16.*top of his head to the soles of his shoes/s);
    expect(templateFor("broad", "tall", new URL("../../../public/images/", import.meta.url))).toBeNull();
  });

  it("makes the template set once, every build and height band, and stops at the spending limit", async () => {
    expect(TEMPLATE_SET).toHaveLength(20);
    expect(new Set(TEMPLATE_SET.map((t: { name: string }) => t.name)).size).toBe(20);
    expect(templatePrompt(TEMPLATE_SET[0].build, TEMPLATE_SET[0].stature)).toMatch(/9:16/);
    const kept: string[] = [];
    const out = await makeTemplates({ adapters: createAdapters({ env, fetcher: localOnly }), maxUsd: 0.2, write: (name: string) => kept.push(name), log: () => {} });
    // $0.05 held a picture: four fit under $0.20.
    expect(out.made).toHaveLength(4);
    expect(kept).toEqual(out.made);
    expect(calls("fal").every((c) => c.path === "/fal/google/nano-banana-2.1")).toBe(true);
  });
});

/* ------------------------------------------------------------ the store */

describe("the encrypted avatar store", () => {
  const key = { id: "k1", key: Buffer.alloc(32, 9) };

  it("seals each picture with its own key, bound to its owner", () => {
    const a = seal(key.key, BYTES, "praxis-avatar:acct_1:av_1");
    expect(unseal(key.key, a, "praxis-avatar:acct_1:av_1").equals(BYTES)).toBe(true);
    expect(() => unseal(key.key, a, "praxis-avatar:acct_2:av_1")).toThrow();
    expect(() => unseal(Buffer.alloc(32, 1), a, "praxis-avatar:acct_1:av_1")).toThrow();
    const tampered = Buffer.from(a);
    tampered[40] ^= 1;
    expect(() => unseal(key.key, tampered, "praxis-avatar:acct_1:av_1")).toThrow();
  });

  it("reads the master key from the environment, 32 bytes or nothing", () => {
    expect(masterKey({})).toBeNull();
    expect(masterKey({ AVATAR_STORE_KEY: Buffer.alloc(32, 2).toString("base64") })).toMatchObject({ id: "k1" });
    expect(() => masterKey({ AVATAR_STORE_KEY: "short" })).toThrow(/32 bytes/);
  });

  it("keeps only ciphertext, one avatar an owner, and deletes the old one when he approves another", async () => {
    const objs = memoryObjects();
    const r = memoryAvatarRows();
    const store = createAvatarStore({ objects: objs, rows: r, key });
    const first = await store.save("acct_1", { picture: BYTES, build: "slim", stature: "short", consentVersion: AVATAR_CONSENT });
    const keys = await objs.list("avatars/");
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain("acct_1");
    const sealed = await objs.getBytes(keys[0]);
    expect(sealed.includes(BYTES.subarray(0, 64))).toBe(false);
    expect(sealed.subarray(0, 4).toString()).toBe("PXA1");

    const second = await store.save("acct_1", { picture: BYTES, build: "broad", stature: "tall", consentVersion: AVATAR_CONSENT });
    expect(second.avatarId).not.toBe(first.avatarId);
    expect(await objs.list("avatars/")).toHaveLength(1);
    expect((await store.open("acct_1")).bytes.equals(BYTES)).toBe(true);
    expect(await store.open("acct_2")).toBeNull();
    expect(JSON.stringify(await store.meta("acct_1"))).not.toMatch(/wrapped|object|key/i);
  });

  it("can't be opened when its row is moved to another owner", async () => {
    const objs = memoryObjects();
    const r = memoryAvatarRows();
    const store = createAvatarStore({ objects: objs, rows: r, key });
    await store.save("acct_1", { picture: BYTES, build: "slim", stature: "short", consentVersion: AVATAR_CONSENT });
    const row = await r.get("acct_1");
    await r.replace({ ...row, owner_user_id: "acct_2" });
    await expect(store.open("acct_2")).rejects.toThrow();
  });

  it("deletes the row and the sealed picture", async () => {
    const objs = memoryObjects();
    const store = createAvatarStore({ objects: objs, rows: memoryAvatarRows(), key });
    await store.save("acct_1", { picture: BYTES, build: "slim", stature: "short", consentVersion: AVATAR_CONSENT });
    expect(await store.remove("acct_1")).toBe(true);
    expect(objs.size()).toBe(0);
    expect(await store.meta("acct_1")).toBeNull();
    expect(await store.remove("acct_1")).toBe(false);
  });
});

/* ------------------------------------------------------------ the routes */

describe("approving, opening and deleting his avatar", () => {
  const approve = (jobId: string, candidate = 0, consentVersion = AVATAR_CONSENT) => post("/api/avatar/approve", { jobId, candidate, consentVersion });

  it("keeps the drawing he picked, drops the job with his photo, and opens it only for him", async () => {
    const job = await avatarJob();
    const picked = job.result!.candidates[1];
    const res = await approve(job.id, 1);
    expect(res.status).toBe(201);
    const { avatar, durable } = await res.json();
    expect(durable).toBe(true);
    expect(avatar).toMatchObject({ build: "athletic", stature: "medium", buildFrom: "picked", source: "drawn", consentVersion: AVATAR_CONSENT });
    // The job, his photo and the drawings he didn't pick are gone.
    expect((await localOnly(`${base}/api/jobs/${job.id}`)).status).toBe(404);
    expect((await approve(job.id, 0)).status).toBe(404);

    const image = await localOnly(`${base}/api/avatar/image`);
    expect(image.status).toBe(200);
    expect(image.headers.get("cache-control")).toBe("private, no-store");
    expect(`data:image/jpeg;base64,${Buffer.from(await image.arrayBuffer()).toString("base64")}`).toBe(picked.image);
    expect(await (await localOnly(`${base}/api/avatar`)).json()).toMatchObject({ avatar: { build: "athletic" } });

    who = "acct_2";
    expect((await localOnly(`${base}/api/avatar/image`)).status).toBe(404);
    expect(await (await localOnly(`${base}/api/avatar`)).json()).toMatchObject({ avatar: null });
  });

  it("refuses someone else's job, a drawing that didn't pass, a missing consent and an unknown job", async () => {
    const job = await avatarJob();
    expect((await approve(job.id, 0, "tryon-server-2026-12-03")).status).toBe(400);
    expect((await approve(job.id, 5)).status).toBe(404);
    expect((await approve("00000000-0000-0000-0000-000000000000")).status).toBe(404);
    who = "acct_2";
    expect((await approve(job.id, 0)).status).toBe(404);
  });

  it("deletes his avatar", async () => {
    const job = await avatarJob();
    await approve(job.id, 0);
    const res = await localOnly(`${base}/api/avatar`, { method: "DELETE" });
    expect(await res.json()).toEqual({ deleted: true });
    expect((await localOnly(`${base}/api/avatar/image`)).status).toBe(404);
    expect(await (await localOnly(`${base}/api/avatar`, { method: "DELETE" })).json()).toEqual({ deleted: false });
  });

  it("says so when the server has nowhere safe to keep it", async () => {
    avatars = null;
    expect((await localOnly(`${base}/api/avatar`)).status).toBe(503);
  });
});
