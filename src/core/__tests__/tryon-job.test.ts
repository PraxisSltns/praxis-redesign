/**
 * The try-on job (server/engine/pipelines.mjs), on stand-ins: it dresses his approved avatar in the look's
 * ready cut-outs, trousers, the shirt under a jacket, the jacket, the shoes, then sets the venue and the time
 * of day, then checks. Every way the check can fail reruns only the stage that caused it, once.
 *
 * Two halves: the job through POST /api/jobs against the stand-in gateway (scripts/tryon-standin.mjs), which
 * counts the calls and their settings; and the same pipeline on scripted adapters that label each picture,
 * to show which picture each pass dresses. Nothing reaches a real provider.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { createStandin } from "../../../scripts/tryon-standin.mjs";
// @ts-expect-error plain JavaScript module
import { AVATAR_CONSENT, createEngine, handleJobs, SELFIE_CONSENT } from "../../../server/engine/routes.mjs";
// @ts-expect-error plain JavaScript module
import { createGarmentStore, memoryGarmentRows } from "../../../server/engine/garment-store.mjs";
// @ts-expect-error plain JavaScript module
import { createAvatarStore, memoryAvatarRows, memoryObjects } from "../../../server/engine/avatar-store.mjs";
// @ts-expect-error plain JavaScript module
import { JOBS, shoesInScene } from "../../../server/engine/config.mjs";
// @ts-expect-error plain JavaScript module
import { PIPELINES, lookPieces, scenePrompt } from "../../../server/engine/pipelines.mjs";
// @ts-expect-error plain JavaScript module
import { createRunner } from "../../../server/engine/runner.mjs";
// @ts-expect-error plain JavaScript module
import { createMemoryJobStore } from "../../../server/engine/store.mjs";
// @ts-expect-error plain JavaScript module
import { createSpendGuard } from "../../../server/engine/spend.mjs";
// @ts-expect-error plain JavaScript module
import { sceneFor } from "../../../server/providers/scene.mjs";
import { tryOnPieces } from "../tryonReady";
import { createHttpTryOn } from "../adapters/tryonHttp";
import type { Garment } from "../contracts";

const image = (name: string) => readFileSync(new URL(`../../../public/images/${name}.jpg`, import.meta.url));
const AVATAR = image("date_relaxed_01");
const CUTOUT = image("date_sharper_01");
const LOOK = { outfitId: "date_sharper_01", garmentIds: ["date_sharper_01_top", "date_sharper_01_bottom", "date_sharper_01_shoes"], scene: { occasion: "DATE", venue: "RESTAURANT", time: "NIGHT" } };
const ALL_TRUE = { onePerson: true, trousers: true, trousersBefore: true, inner: true, innerBefore: true, top: true, topBefore: true, shoes: true, shoesBefore: true, timeOfDayMatches: true, venueMatches: true, clothesUnchanged: true, feetGrounded: true, lightingMatches: true, noTextOrLogos: true };
const verdict = (over: Record<string, boolean>) => ({ kind: "ok", answer: { ...ALL_TRUE, ...over } });
const face = (similarity: number) => ({ kind: "ok", answer: { similarity } });

type Call = { provider: string; path: string; model: string; settings: Record<string, string | number> };
type View = { id: string; status: string; stages: { name: string; status: string; attempts: number }[]; error: { code: string; retryable: boolean } | null; result: { image: string; bodyDrawn: boolean; sourceGarmentIds: string[] } | null };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Engine = any;

const standin = createStandin({ slowMs: 50 });
const lines: Record<string, unknown>[] = [];
const servers: Server[] = [];
let env: Record<string, string> = {};
let garments: { store: ReturnType<typeof createGarmentStore>; durable: boolean };
let avatars: { store: ReturnType<typeof createAvatarStore>; durable: boolean } | null;
/** The approved plates the scene step finds: none, unless a test gives some. */
let plates: (key: string, index: number) => Buffer | null = () => null;

const localOnly = ((url: string | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  if (u.hostname !== "127.0.0.1") throw new Error(`a test tried to reach ${u.hostname}`);
  return fetch(url, init);
}) as typeof fetch;

/** A server with its own engine: the same stand-in, and these environment switches. */
async function serve(extra: Record<string, string> = {}) {
  const services = {
    get garments() {
      return garments;
    },
    get avatars() {
      return avatars;
    },
    get plates() {
      return plates;
    },
  };
  const engine: Engine = await createEngine({ env: { ...env, ...extra }, fetcher: localOnly, sleep: async () => {}, log: (f: Record<string, unknown>) => lines.push(f), settings: { ...JOBS, backoffMs: 1, providerPollMs: 5 }, services });
  const api = createServer((req, res) => void handleJobs(req, res, { engine: Promise.resolve(engine), who: "acct_1" }));
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  servers.push(api);
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}/api/jobs`;
  const post = (body: Record<string, unknown>) => localOnly(base, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "tryon", avatar: "approved", consentVersion: AVATAR_CONSENT, ...LOOK, ...body }) });
  /** Starts a try-on and waits for it to end. */
  const tryOn = async (body: Record<string, unknown> = {}) => {
    const res = await post(body);
    const started = await res.json();
    if (res.status !== 202) return { status: res.status, view: started, job: null };
    await engine.runner.done(started.id);
    return { status: 202, view: (await (await localOnly(`${base}/${started.id}`)).json()) as View, job: await engine.runner.get(started.id) };
  };
  return { engine, base, tryOn };
}

let app: Awaited<ReturnType<typeof serve>>;

const seed = async () => {
  garments = { store: createGarmentStore({ objects: memoryObjects(), rows: memoryGarmentRows(), key: { id: "k", key: Buffer.alloc(32, 2) } }), durable: false };
  const ready = (part: string, slot: string, layer: string | null) => garments.store.save({ source: "reference", pieceId: `ref_date_sharper_01_${part}`, check: { ready: true, slot, layer, photoType: "flat-lay", quality: {} }, cutout: CUTOUT });
  await Promise.all([ready("outer", "top", "outer"), ready("base", "top", "base"), ready("bottom", "bottom", null), ready("shoes", "shoes", null)]);
  const store = createAvatarStore({ objects: memoryObjects(), rows: memoryAvatarRows(), key: { id: "k", key: Buffer.alloc(32, 3) } });
  await store.save("acct_1", { picture: AVATAR, build: "athletic", stature: "medium", consentVersion: AVATAR_CONSENT });
  avatars = { store, durable: false };
};

beforeAll(async () => {
  await new Promise<void>((r) => standin.server.listen(0, "127.0.0.1", r));
  env = { AI_ENGINE: "standin", AI_ENGINE_STANDIN_URL: `http://127.0.0.1:${(standin.server.address() as AddressInfo).port}` };
  app = await serve();
});
afterAll(async () => {
  for (const s of servers) await new Promise((r) => s.close(r));
  await new Promise((r) => standin.server.close(r));
});
beforeEach(async () => {
  standin.reset();
  lines.length = 0;
  plates = () => null;
  await seed();
});

const calls = () => standin.calls as Call[];
const FASHN_ON_FAL = "fal-ai/fashn/tryon/v1.6";
const NANO = "google/nano-banana-2.1/edit";
const IC_LIGHT = "fal-ai/iclight-v2";
/** The paid picture calls in order, as "what: setting". */
const pictureCalls = () =>
  calls()
    .filter((c) => c.model === FASHN_ON_FAL || c.model === NANO || c.model === "tryon-max" || c.model === IC_LIGHT || c.path === "/ai/cutout")
    .map((c) =>
      c.model === FASHN_ON_FAL ? `fashn ${c.settings.category}` : c.model === NANO ? `venue ${c.settings.resolution} x${c.settings.images}` : c.model === IC_LIGHT ? "relight" : c.path === "/ai/cutout" ? "cutout" : `shoes ${c.settings.generation_mode}`,
    );
const checks = () => calls().filter((c) => c.provider === "gemini").length;
const stageList = (v: View) => v.stages.map((s) => `${s.name}:${s.status}`);
const reruns = (job: { stages: { name: string; reruns: number }[] }) => Object.fromEntries(job.stages.filter((s) => s.reruns).map((s) => [s.name, s.reruns]));

const FIRST_PASS = ["fashn bottoms", "fashn tops", "fashn tops", "shoes fast", "venue 1K x1"];

/* ------------------------------------------------------------ the job */

describe("the try-on job", () => {
  it("dresses his approved avatar: trousers, the shirt, the jacket, the shoes, then the venue, then the check", async () => {
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(stageList(view)).toEqual(["trousers:done", "inner:done", "top:done", "shoes:done", "venue:done", "check:done"]);
    expect(pictureCalls()).toEqual(FIRST_PASS);
    // FASHN v1.6 in quality mode with the category named; Try-On Max at fast and 1k.
    const fashn = calls().filter((c) => c.model === FASHN_ON_FAL);
    expect(fashn.every((c) => c.settings.mode === "quality" && c.settings.garment_photo_type === "flat-lay")).toBe(true);
    expect(calls().find((c) => c.model === "tryon-max")?.settings).toMatchObject({ generation_mode: "fast", resolution: "1k" });
    // One check: Gemini on the pieces and the scene, the face match on his face against the avatar.
    expect(checks()).toBe(1);
    expect(calls().filter((c) => c.provider === "face")).toHaveLength(1);
    expect(job.input.person.equals(AVATAR)).toBe(true);
    expect(view.result).toMatchObject({ bodyDrawn: true, sourceGarmentIds: ["ref_date_sharper_01_bottom", "ref_date_sharper_01_base", "ref_date_sharper_01_outer", "ref_date_sharper_01_shoes"] });
    expect(view.result?.image).toMatch(/^data:image\//);
    // Inside the design's $0.37 a look, with the shirt's own pass.
    expect(job.costUsd).toBeGreaterThan(0.3);
    expect(job.costUsd).toBeLessThanOrEqual(0.37);
  });

  it("sets the venue at 2K on a desktop", async () => {
    const { job } = await app.tryOn({ device: "desktop" });
    expect(pictureCalls().at(-1)).toBe("venue 2K x1");
    expect(job.costUsd).toBeLessThanOrEqual(0.37);
  });

  it("puts a jacket on with no shirt pass when the shirt under it isn't ready", async () => {
    await garments.store.save({ source: "reference", pieceId: "ref_date_sharper_01_base", check: { ready: false, reason: "blurry" } });
    const { view } = await app.tryOn();
    expect(stageList(view)).toEqual(["trousers:done", "inner:skipped", "top:done", "shoes:done", "venue:done", "check:done"]);
    expect(pictureCalls()).toEqual(["fashn bottoms", "fashn tops", "shoes fast", "venue 1K x1"]);
  });

  it("asks for the prompt it was given: the same man and clothes, the venue, the time of day, no one else", () => {
    const night = scenePrompt(sceneFor(LOOK.scene), { plate: false });
    expect(night).toMatch(/same man exactly as he is/);
    expect(night).toMatch(/same face, hair, skin tone, body, pose, clothes and shoes/);
    expect(night).toMatch(/small tables for two, each with candles/);
    expect(night).toMatch(/Night: dark windows/);
    expect(night).toMatch(/No other people anywhere/);
    expect(scenePrompt(sceneFor({ occasion: "WEDDING", venue: "BEACH", time: "DAY" }), { plate: false })).toMatch(/Daytime: bright natural daylight/);
    expect(scenePrompt(sceneFor(LOOK.scene), { plate: false, shoes: true })).toMatch(/shoes shown in image 2/);
    expect(scenePrompt(sceneFor(LOOK.scene), { shoes: true })).toMatch(/shoes shown in image 3/);
  });

  it("writes one line per stage and per rerun, with no picture in any of them", async () => {
    standin.queue("face", face(40));
    await app.tryOn();
    expect(lines.map((l) => `${l.stage}:${l.outcome}`)).toEqual(["trousers:ok", "inner:ok", "top:ok", "shoes:ok", "venue:ok", "check:rerun:venue", "venue:ok", "check:ok"]);
    expect(JSON.stringify(lines)).not.toMatch(/data:image|base64|\/9j\//);
  });
});

/* ------------------------------------------------------------ what's refused */

describe("what the job refuses", () => {
  it("needs an approved avatar, the avatar's consent, and a server that can keep one", async () => {
    await avatars!.store.remove("acct_1");
    let r = await app.tryOn();
    expect([r.status, r.view.error.code]).toEqual([404, "avatar_missing"]);
    r = await app.tryOn({ consentVersion: SELFIE_CONSENT });
    expect([r.status, r.view.error.code]).toEqual([400, "invalid_request"]);
    r = await app.tryOn({ avatar: "someone-else" });
    expect(r.status).toBe(400);
    avatars = null;
    r = await app.tryOn();
    expect([r.status, r.view.error.code]).toEqual([503, "not_configured"]);
    expect(calls()).toHaveLength(0);
  });

  it("won't try on a look whose worn pieces aren't all ready", async () => {
    await garments.store.save({ source: "reference", pieceId: "ref_date_sharper_01_shoes", check: { ready: false, reason: "cut_off" } });
    const r = await app.tryOn();
    expect([r.status, r.view.error.code]).toEqual([400, "garments_unavailable"]);
    expect(calls()).toHaveLength(0);
  });

  it("needs a scene the catalogue offers: a known occasion, one of its venues, and a time it allows", async () => {
    for (const scene of [{ venue: "MOON" }, {}, { occasion: "DATE", venue: "MOON" }, { occasion: "DATE", venue: "BEACH" }, { occasion: "DINNER", venue: "BAR", time: "SUNRISE" }, { occasion: "WORK", venue: "OFFICE", time: "SUNSET" }, { occasion: "DATE", venue: "BAR", time: "NOON" }]) {
      const r = await app.tryOn({ scene });
      expect([r.status, r.view.error.code]).toEqual([400, "invalid_request"]);
    }
    expect(calls()).toHaveLength(0);
  });

  it("takes the occasion's own time when he didn't give one", async () => {
    const { view, job } = await app.tryOn({ scene: { occasion: "WORK", venue: "OFFICE" } });
    expect(view.status).toBe("succeeded");
    expect(job.input.scene.time).toBe("DAY");
  });
});

/* ------------------------------------------------------------ the scene's tries */

describe("the scene: the other plate, then the other engine, then scene_not_made", () => {
  const PLATE_A = readFileSync(new URL("../../../public/images/wedding_sharper_01.jpg", import.meta.url));
  const PLATE_B = readFileSync(new URL("../../../public/images/dinner_sharper_01.jpg", import.meta.url));
  const both = (key: string, i: number) => (key === "DATE-RESTAURANT-NIGHT" ? [PLATE_A, PLATE_B][i] : null);
  const miss = (k: string) => verdict({ [k]: false });
  const sceneScores = (job: { stages: { name: string; scores: Record<string, unknown> | null }[] }) => job.stages.find((s) => s.name === "venue")!.scores;

  it("sends the dressed picture first and the plate second when there is a plate", async () => {
    plates = both;
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls()).toEqual(["fashn bottoms", "fashn tops", "fashn tops", "shoes fast", "venue 1K x2"]);
    expect(sceneScores(job)).toMatchObject({ sceneTry: 1, engine: "nanobanana", plate: 1 });
  });

  it("1K on a phone, 2K on a desktop", async () => {
    plates = both;
    await app.tryOn({ device: "desktop" });
    expect(pictureCalls().at(-1)).toBe("venue 2K x2");
  });

  it("a miss tries the other plate; a pass there ends it", async () => {
    plates = both;
    standin.queue("gemini", miss("lightingMatches"));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls().slice(4)).toEqual(["venue 1K x2", "venue 1K x2"]);
    expect(sceneScores(job)).toMatchObject({ sceneTry: 2, engine: "nanobanana", plate: 2 });
  });

  it("a second miss tries the other engine: cut out, stood on the plate, relit by IC-Light", async () => {
    plates = both;
    standin.queue("gemini", miss("timeOfDayMatches"), miss("feetGrounded"));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls().slice(4)).toEqual(["venue 1K x2", "venue 1K x2", "cutout", "relight"]);
    expect(sceneScores(job)).toMatchObject({ sceneTry: 3, engine: "iclight", plate: 1 });
    expect(reruns(job)).toEqual({ venue: 2 });
  });

  it("a third miss stops the job with scene_not_made, which can't be carried on", async () => {
    plates = both;
    standin.queue("gemini", miss("venueMatches"), miss("onePerson"), miss("noTextOrLogos"));
    const { view } = await app.tryOn();
    expect(view.status).toBe("failed");
    expect(view.error).toMatchObject({ code: "scene_not_made", retryable: false });
    expect(pictureCalls().slice(4)).toEqual(["venue 1K x2", "venue 1K x2", "cutout", "relight"]);
    const retry = await localOnly(`${app.base}/${view.id}/retry`, { method: "POST" });
    expect(retry.status).toBe(409);
    expect(app.engine.guard.snapshot().reservedUsd).toBe(0);
  });

  it("a drifted face is a scene miss too, and so are changed clothes", async () => {
    plates = both;
    standin.queue("face", face(40));
    standin.queue("gemini", verdict({}), miss("clothesUnchanged"));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(sceneScores(job)).toMatchObject({ sceneTry: 3, engine: "iclight" });
  });

  it("with one plate, the other try uses that same plate", async () => {
    plates = (key, i) => (i === 0 ? both(key, 0) : null);
    standin.queue("gemini", miss("lightingMatches"));
    const { job } = await app.tryOn();
    expect(sceneScores(job)).toMatchObject({ sceneTry: 2, plate: 1 });
  });

  it("SCENE_ENGINE=iclight goes first with IC-Light, then its other plate, then Nano Banana", async () => {
    const ic = await serve({ SCENE_ENGINE: "iclight" });
    plates = both;
    standin.queue("gemini", miss("lightingMatches"), miss("lightingMatches"));
    const { view, job } = await ic.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls().slice(4)).toEqual(["cutout", "relight", "cutout", "relight", "venue 1K x2"]);
    expect(sceneScores(job)).toMatchObject({ sceneTry: 3, engine: "nanobanana", plate: 1 });
  });

  it("SCENE_ENGINE=iclight with no plate approved yet falls back to Nano Banana from words", async () => {
    const ic = await serve({ SCENE_ENGINE: "iclight" });
    const { view } = await ic.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls().slice(4)).toEqual(["venue 1K x1"]);
  });

  it("a wrong piece isn't the scene's fault: the scene after its rerun keeps the same plate and uses up no try", async () => {
    plates = both;
    standin.queue("gemini", verdict({ trousers: false, trousersBefore: false }), miss("lightingMatches"), miss("lightingMatches"));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls().slice(4)).toEqual(["venue 1K x2", "fashn bottoms", "venue 1K x2", "venue 1K x2", "cutout", "relight"]);
    expect(sceneScores(job)).toMatchObject({ sceneTry: 3, engine: "iclight" });
  });
});

/* ------------------------------------------------------------ every way the check fails */

describe("a failed check reruns only the stage that caused it, once", () => {
  it("face drift reruns the venue step alone", async () => {
    standin.queue("face", face(40));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls()).toEqual([...FIRST_PASS, "venue 1K x1"]);
    expect(checks()).toBe(2);
    expect(reruns(job)).toEqual({ venue: 1 });
    expect(job.stages.find((s: { name: string }) => s.name === "check").scores.similarity).toBe(92.5);
  });

  it("any scene question that misses reruns the venue step", async () => {
    const misses = ["timeOfDayMatches", "venueMatches", "onePerson", "clothesUnchanged", "feetGrounded", "lightingMatches", "noTextOrLogos"].map((k) => ({ [k]: false }));
    for (const miss of misses) {
      standin.reset();
      standin.queue("gemini", verdict(miss));
      const { view } = await app.tryOn();
      expect(view.status).toBe("succeeded");
      expect(pictureCalls()).toEqual([...FIRST_PASS, "venue 1K x1"]);
    }
  });

  it("wrong trousers rerun the trousers pass, then the venue step that sets the new picture", async () => {
    standin.queue("gemini", verdict({ trousers: false, trousersBefore: false }));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls()).toEqual([...FIRST_PASS, "fashn bottoms", "venue 1K x1"]);
    expect(reruns(job)).toEqual({ trousers: 1 });
  });

  it("a wrong jacket reruns the jacket's pass and the venue step", async () => {
    standin.queue("gemini", verdict({ top: false, topBefore: false }));
    const { view } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls()).toEqual([...FIRST_PASS, "fashn tops", "venue 1K x1"]);
  });

  it("a wrong shirt under the jacket reruns the shirt, then the jacket over it, then the venue step", async () => {
    standin.queue("gemini", verdict({ inner: false, innerBefore: false }));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls()).toEqual([...FIRST_PASS, "fashn tops", "fashn tops", "venue 1K x1"]);
    // Only the shirt is to blame: the jacket can still be rerun for its own miss.
    expect(reruns(job)).toEqual({ inner: 1 });
  });

  it("wrong shoes rerun Try-On Max at balanced, as the design says, then the venue step", async () => {
    standin.queue("gemini", verdict({ shoes: false, shoesBefore: false }));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls()).toEqual([...FIRST_PASS, "shoes balanced", "venue 1K x1"]);
    expect(job.costUsd).toBeGreaterThan(0.37);
  });

  it("a piece right before the venue step but wrong after it reruns the venue step, not the piece", async () => {
    standin.queue("gemini", verdict({ trousers: false, trousersBefore: true }));
    const { view } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls()).toEqual([...FIRST_PASS, "venue 1K x1"]);
  });

  it("two misses at once rerun both causes in order, with the venue step once", async () => {
    standin.queue("gemini", verdict({ trousers: false, trousersBefore: false, shoes: false, shoesBefore: false }));
    standin.queue("face", face(30));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls()).toEqual([...FIRST_PASS, "fashn bottoms", "shoes balanced", "venue 1K x1"]);
    expect(reruns(job)).toEqual({ trousers: 1, shoes: 1, venue: 1 });
  });

  it("each stage reruns once: a different miss next time is still put right", async () => {
    standin.queue("face", face(40));
    standin.queue("gemini", verdict({}), verdict({ top: false, topBefore: false }));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls()).toEqual([...FIRST_PASS, "venue 1K x1", "fashn tops", "venue 1K x1"]);
    expect(reruns(job)).toEqual({ venue: 1, top: 1 });
  });

  it("a scene that misses on every try it can make ends the job with scene_not_made, and it can't be carried on", async () => {
    // No plates are approved here, so IC-Light (which needs one) is left out: words, then words again.
    standin.queue("face", face(40), face(40));
    const { view, job } = await app.tryOn();
    expect(view.status).toBe("failed");
    expect(view.error).toMatchObject({ code: "scene_not_made", retryable: false });
    expect(pictureCalls()).toEqual([...FIRST_PASS, "venue 1K x1"]);
    expect(reruns(job)).toEqual({ venue: 1 });
    const retry = await localOnly(`${app.base}/${view.id}/retry`, { method: "POST" });
    expect(retry.status).toBe(409);
    // The hold is settled; only what was spent is counted.
    expect(app.engine.guard.snapshot().reservedUsd).toBe(0);
  });

  it("a rerun the budget can't cover ends the job as budget_spent, with a log line that keeps the check's scores", async () => {
    const tight = await serve({ AI_ENGINE_BUDGET_USD: "0.7", AI_ENGINE_DAILY_USD: "0.7" });
    standin.queue("gemini", verdict({ lightingMatches: false }));
    const { view } = await tight.tryOn();
    expect(view.status).toBe("failed");
    expect(view.error.code).toBe("budget_spent");
    const last = lines.at(-1) as { stage: string; outcome: string; code: string; scores: Record<string, unknown> };
    expect([last.stage, last.outcome, last.code]).toEqual(["check", "failed", "budget_spent"]);
    expect(last.scores).toMatchObject({ lightingMatches: false, onePerson: true });
    expect(tight.engine.guard.snapshot().reservedUsd).toBe(0);
  });

  it("a wrong piece twice ends the job too", async () => {
    standin.queue("gemini", verdict({ trousers: false, trousersBefore: false }), verdict({ trousers: false, trousersBefore: false }));
    const { view } = await app.tryOn();
    expect(view.error).toMatchObject({ code: "check_failed", retryable: false });
    expect(pictureCalls()).toEqual([...FIRST_PASS, "fashn bottoms", "venue 1K x1"]);
  });
});

/* ------------------------------------------------------------ SHOES_IN_SCENE */

describe("SHOES_IN_SCENE=true, the cheaper route", () => {
  let cheap: Awaited<ReturnType<typeof serve>>;
  beforeAll(async () => {
    cheap = await serve({ SHOES_IN_SCENE: "true" });
  });

  it("is off unless set to true", () => {
    expect(shoesInScene({})).toBe(false);
    expect(shoesInScene({ SHOES_IN_SCENE: "1" })).toBe(false);
    expect(shoesInScene({ SHOES_IN_SCENE: "true" })).toBe(true);
  });

  it("skips Try-On Max: the venue step gets the shoes' picture and draws them", async () => {
    const { view, job } = await cheap.tryOn();
    expect(view.status).toBe("succeeded");
    expect(stageList(view)).toContain("shoes:skipped");
    expect(pictureCalls()).toEqual(["fashn bottoms", "fashn tops", "fashn tops", "venue 1K x2"]);
    expect(job.costUsd).toBeLessThan(0.3);
  });

  it("wrong shoes rerun the venue step, since that drew them", async () => {
    standin.queue("gemini", verdict({ shoes: false }));
    const { view, job } = await cheap.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls()).toEqual(["fashn bottoms", "fashn tops", "fashn tops", "venue 1K x2", "venue 1K x2"]);
    expect(reruns(job)).toEqual({ venue: 1 });
  });

  it("face drift reruns the venue step with the shoes again", async () => {
    standin.queue("face", face(10));
    const { view } = await cheap.tryOn();
    expect(view.status).toBe("succeeded");
    expect(pictureCalls().slice(-1)).toEqual(["venue 1K x2"]);
  });
});

/* ------------------------------------------------------------ which picture each pass dresses */

describe("the pictures between passes", () => {
  const PIECES: Record<string, string> = { ref_date_sharper_01_outer: "JACKET", ref_date_sharper_01_base: "SHIRT", ref_date_sharper_01_bottom: "TROUSERS", ref_date_sharper_01_shoes: "SHOES" };
  /** Each pass labels the picture it was given with the piece it put on, so the chain of pictures shows. */
  async function scripted(answers: Record<string, boolean>[], faces: number[] = []) {
    const seen: string[] = [];
    const answer = (input: { model: Buffer; garment?: Buffer; shoes?: Buffer }, piece: Buffer) => {
      seen.push(`${String(piece)} onto ${String(input.model)}`);
      return { output: Buffer.from(`${String(input.model)}+${String(piece)}`), costUsd: 0.075, model: "x" };
    };
    const adapters = {
      tryOnGarment: async (i: { model: Buffer; garment: Buffer }) => answer(i, i.garment),
      tryOnShoes: async (i: { model: Buffer; shoes: Buffer }) => answer(i, i.shoes),
      placeInScene: async (i: { picture: Buffer }) => (seen.push(`venue onto ${String(i.picture)}`), { output: Buffer.from(`${String(i.picture)}@venue`), costUsd: 0.04, model: "x" }),
      compareFaces: async () => ({ output: { similarity: faces.shift() ?? 97 }, costUsd: 0.001, model: "x" }),
      judgeImage: async () => ({ output: { ...ALL_TRUE, ...(answers.shift() ?? {}) }, costUsd: 0.002, model: "x" }),
    };
    const store = { details: async () => ({ ready: true, photoType: "on-model" }), cutout: async (_: string, id: string) => Buffer.from(PIECES[id]) };
    const runner = createRunner({
      store: createMemoryJobStore({ ttlMs: 60_000 }),
      adapters,
      guard: await createSpendGuard({ env: { AI_ENGINE_BUDGET_USD: "10", AI_ENGINE_DAILY_USD: "10" }, file: null }),
      pipelines: PIPELINES,
      env: {},
      settings: { ...JOBS, backoffMs: 1 },
      sleep: async () => {},
      log: () => {},
      services: { garments: { store } },
    });
    const job = await runner.start("tryon", { person: Buffer.from("AVATAR"), drawn: true, outfitId: LOOK.outfitId, garmentIds: LOOK.garmentIds, scene: LOOK.scene }, { owner: "acct_1" });
    await runner.done(job.id);
    return { seen, job: await runner.get(job.id) };
  }

  it("each pass dresses the picture the one before it made", async () => {
    const { seen, job } = await scripted([]);
    expect(seen).toEqual(["TROUSERS onto AVATAR", "SHIRT onto AVATAR+TROUSERS", "JACKET onto AVATAR+TROUSERS+SHIRT", "SHOES onto AVATAR+TROUSERS+SHIRT+JACKET", "venue onto AVATAR+TROUSERS+SHIRT+JACKET+SHOES"]);
    expect(String(job.result.picture)).toBe("AVATAR+TROUSERS+SHIRT+JACKET+SHOES@venue");
  });

  it("a rerun piece goes on over the latest dressed picture, so the other pieces aren't made again", async () => {
    const { seen, job } = await scripted([{ trousers: false, trousersBefore: false }]);
    expect(seen.slice(5)).toEqual(["TROUSERS onto AVATAR+TROUSERS+SHIRT+JACKET+SHOES", "venue onto AVATAR+TROUSERS+SHIRT+JACKET+SHOES+TROUSERS"]);
    expect(job.status).toBe("succeeded");
  });

  it("a rerun shirt goes on, then the jacket over it again", async () => {
    const { seen } = await scripted([{ inner: false, innerBefore: false }]);
    expect(seen.slice(5)).toEqual(["SHIRT onto AVATAR+TROUSERS+SHIRT+JACKET+SHOES", "JACKET onto AVATAR+TROUSERS+SHIRT+JACKET+SHOES+SHIRT", "venue onto AVATAR+TROUSERS+SHIRT+JACKET+SHOES+SHIRT+JACKET"]);
  });

  it("face drift sets the same dressed picture in the venue again", async () => {
    const { seen } = await scripted([], [20]);
    expect(seen.slice(5)).toEqual(["venue onto AVATAR+TROUSERS+SHIRT+JACKET+SHOES"]);
  });

  it("takes an older page's garment ids as the library pieces they stand for", () => {
    const pieces = lookPieces({ garmentIds: LOOK.garmentIds });
    expect(pieces.map((p: { id: string }) => p.id).sort()).toEqual(Object.keys(PIECES).sort());
  });
});

/* ------------------------------------------------------------ the page's side */

describe("the page's request", () => {
  it("names the look's pieces by id and slot: his own, a retailer's ready piece, and library pieces", () => {
    const look: { garments: Garment[] } = {
      garments: [
        { garmentId: "a", slot: "bottom", name: "My jeans", source: "wardrobe", wardrobeItemId: "wardrobe_j" },
        { garmentId: "b", slot: "top", layer: "outer", name: "Blazer", source: "retail", product: { productId: "prod_1", retailerId: "r", retailerName: "R", price: 90, currency: "USD", priceStatus: "live", availability: "in_stock", tryOnReady: true } },
        { garmentId: "date_sharper_01_shoes", slot: "shoes", name: "Shoes", source: "retail", product: { productId: "sample_x", retailerId: "r", retailerName: "R", price: 10, currency: "USD", priceStatus: "example", availability: "unknown" } },
      ],
    };
    expect(tryOnPieces(look)).toEqual([
      { source: "wardrobe", id: "wardrobe_j", slot: "bottom", layer: null },
      { source: "retail", id: "prod_1", slot: "top", layer: "outer" },
      { source: "reference", id: "ref_date_sharper_01_shoes", slot: "shoes", layer: null },
    ]);
  });

  it("dresses his avatar in his own piece and a retailer's, through the page's adapter", async () => {
    await garments.store.save({ source: "wardrobe", pieceId: "wardrobe_j", owner: "acct_1", check: { ready: true, slot: "bottom", photoType: "flat-lay" }, cutout: CUTOUT });
    await garments.store.save({ source: "retail", pieceId: "prod_1", check: { ready: true, slot: "top", layer: "outer", photoType: "on-model" }, cutout: CUTOUT });
    const pieces = [
      { source: "wardrobe" as const, id: "wardrobe_j", slot: "bottom" as const },
      { source: "retail" as const, id: "prod_1", slot: "top" as const, layer: "outer" as const },
    ];
    const person = { ref: "", category: "try_on" as const, width: 0, height: 0, consentVersion: AVATAR_CONSENT };
    const result = await createHttpTryOn(app.base, localOnly, 5).tryOn({ outfitId: "mine", garmentIds: ["a", "b"], person, avatar: "approved", pieces, scene: LOOK.scene, device: "phone" });
    expect(result).toMatchObject({ status: "ready", bodyDrawn: true, sourceGarmentIds: ["wardrobe_j", "prod_1"] });
    // No shoes in the look: no shoes pass; the on-model piece goes to FASHN as a model photo.
    expect(pictureCalls()).toEqual(["fashn bottoms", "fashn tops", "venue 1K x1"]);
    expect(calls().filter((c) => c.model === FASHN_ON_FAL).map((c) => c.settings.garment_photo_type)).toEqual(["flat-lay", "model"]);
  });

  it("refuses another person's wardrobe piece: it isn't ready for him", async () => {
    await garments.store.save({ source: "wardrobe", pieceId: "wardrobe_j", owner: "acct_2", check: { ready: true, slot: "bottom", photoType: "flat-lay" }, cutout: CUTOUT });
    const r = await app.tryOn({ pieces: [{ source: "wardrobe", id: "wardrobe_j", slot: "bottom" }, { source: "reference", id: "ref_date_sharper_01_outer", slot: "top", layer: "outer" }] });
    expect([r.status, r.view.error.code]).toEqual([400, "garments_unavailable"]);
  });
});
