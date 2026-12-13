/**
 * The job routes (docs/ai-engine.md). They replace the single long POST /api/tryon.
 *
 *   POST   /api/jobs            starts an avatar or try-on job; answers its id at once (202)
 *   GET    /api/jobs/:id        its stage, progress text, and its result or error
 *   DELETE /api/jobs/:id        stops it (its spend is settled when its call returns)
 *   POST   /api/jobs/:id/retry  carries on a failed job from the stage that failed
 *
 * Before a job starts, the request is checked (the photo, the consent wording, the look or the build),
 * and, when the engine is real (billable), the person must be signed in with Premium, or the deployment
 * open to visitors (TRYON_OPEN_ACCESS=true), and under their daily ceiling. The engine's own caps
 * (spend.mjs) come after that.
 *
 * Money. In stand-in mode nothing is paid: the jobs still count against caps kept in memory, of
 * JOBS.standinCapsUsd unless AI_ENGINE_BUDGET_USD and AI_ENGINE_DAILY_USD say otherwise. In real mode the
 * ledger is on disk and the caps are 0 until the owner sets them.
 *
 * Pictures. The photo is read into memory and kept in the job (store.mjs) only. A finished try-on's
 * picture goes back to the page in the answer to GET, as a data URL; it is never logged or written down.
 * An avatar job's drawings that passed the checks go to the page once, for him to pick from; the try-on
 * names the one he picked by number (avatarJob, candidate), so it isn't sent back up.
 *
 * His weight, when an avatar job is given it, is turned into a build class (bodyFrom in
 * src/shared/body.mjs) before the job is made: it is never kept, logged or passed to a provider.
 */
import { db } from "../db.mjs";
import { createSessions } from "../auth/sessions.mjs";
import { readBody } from "../read-body.mjs";
import { bodyFrom, readBody as readBuild } from "../../src/shared/body.mjs";
import { cleanScene } from "../providers/scene.mjs";
import { createAdapters } from "./adapters.mjs";
import { engineMode, JOBS, sceneEngine, shoesInScene } from "./config.mjs";
import { EngineError } from "./errors.mjs";
import { dataUrl } from "./http.mjs";
import { PIPELINES } from "./pipelines.mjs";
import { createRunner } from "./runner.mjs";
import { scrub } from "./scrub.mjs";
import { createSpendGuard } from "./spend.mjs";
import { garmentStore } from "./garment-store.mjs";
import { avatarStore } from "./avatar-store.mjs";
import { createMemoryJobStore } from "./store.mjs";

const IMAGE = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/;
/**
 * A selfie goes on to more services (the body is drawn from it), so it needs the consent wording that says
 * so (TRY_ON_SERVER in src/core/images.ts) or a later one. Versions end in their date, so they sort.
 */
export const SELFIE_CONSENT = "tryon-server-2026-12-03";
/** The avatar's own wording (AVATAR_CONSENT in src/core/images.ts): it names fal, FASHN, Google and AWS. */
export const AVATAR_CONSENT = "avatar-2026-12-12";

/**
 * His wardrobe photos leave the tab under their own wording (WARDROBE_SERVER in src/core/images.ts): it names
 * Google (the check) and FASHN (the cut-out), and says the cut-out is kept, encrypted, with the piece.
 */
export const WARDROBE_CONSENT = "wardrobe-server-2026-12-11";
const WARDROBE_ID = /^wardrobe_[A-Za-z0-9_-]{1,80}$/;

/** Consent that covers drawing a body from his photo: the avatar wording, or the selfie try-on wording. */
const drawingConsent = (v) => (v.startsWith("avatar-") && v >= AVATAR_CONSENT) || (v.startsWith("tryon-server-") && v >= SELFIE_CONSENT);

/**
 * The body an avatar job draws: from his height, weight and build (bodyFrom: the weight is used and
 * dropped here, so it never reaches the job, a log or a store), or the build and height band ids the
 * selfie try-on sends.
 */
export function avatarBody(body) {
  if (body && typeof body === "object" && "heightCm" in body) {
    const b = bodyFrom(body);
    return b ? { build: b.build, stature: b.stature, buildFrom: b.buildFrom } : null;
  }
  const b = readBuild(body);
  return b ? { build: b.build.id, stature: b.stature.id, buildFrom: "picked" } : null;
}
const ID = /^[0-9a-f-]{36}$/;

/* ------------------------------------------------------------ checks */

const photoFrom = (v) => {
  const m = typeof v === "string" ? IMAGE.exec(v) : null;
  return m ? Buffer.from(m[2], "base64") : null;
};

/** A look's pieces as the page names them: ids, a source and a slot, never a picture or a name. */
const PIECE = /^[A-Za-z0-9_-]{1,100}$/;
const goodPieces = (pieces) =>
  pieces === undefined ||
  (Array.isArray(pieces) &&
    pieces.length > 0 &&
    pieces.length <= 8 &&
    pieces.every((p) => p && typeof p === "object" && ["reference", "retail", "wardrobe"].includes(p.source) && PIECE.test(String(p.id)) && ["top", "bottom", "shoes", "extras"].includes(p.slot) && (p.layer === undefined || p.layer === null || p.layer === "outer" || p.layer === "base")));

/**
 * Checks a request to start a job. Returns an error code, or null when it is complete. A try-on dresses
 * his approved avatar (`avatar: "approved"`); an older page names his photo (`person`) or a drawing from
 * his avatar job (`avatarJob` and `candidate`).
 */
export function checkJobBody(body) {
  if (!body || typeof body !== "object") return "invalid_request";
  const consent = body.consentVersion;
  if (body.kind === "garment") {
    if (typeof consent !== "string" || !consent.startsWith("wardrobe-server-") || consent < WARDROBE_CONSENT) return "consent_missing";
    if (!IMAGE.test(String(body.photo ?? ""))) return "photo_missing";
    if (!WARDROBE_ID.test(String(body.wardrobeItemId ?? ""))) return "invalid_request";
    if (body.slot !== undefined && !["top", "bottom", "shoes"].includes(body.slot)) return "invalid_request";
    return null;
  }
  if (typeof consent !== "string" || !(consent.startsWith("tryon-server-") || consent.startsWith("avatar-"))) return "consent_missing";
  if (body.kind === "avatar") {
    if (!drawingConsent(consent)) return "consent_missing";
    if (!IMAGE.test(String(body.photo ?? ""))) return "photo_missing";
    if (!avatarBody(body.body)) return "body_missing";
    return null;
  }
  const approved = body.avatar === "approved";
  if (body.avatar !== undefined && !approved) return "invalid_request";
  if (!body.avatarJob && !approved && !consent.startsWith("tryon-server-")) return "consent_missing";
  if (body.kind === "tryon") {
    if (typeof body.outfitId !== "string" || !body.outfitId) return "outfit_missing";
    // A scene the catalogue offers: its occasion, one of that occasion's venues, and a time it allows (or none).
    if (!cleanScene(body.scene)) return "invalid_request";
    if (!Array.isArray(body.garmentIds) || !body.garmentIds.length || !body.garmentIds.every((g) => typeof g === "string")) return "garments_missing";
    if (!goodPieces(body.pieces)) return "garments_missing";
    const drawn = body.avatarJob !== undefined;
    if (approved) {
      // The avatar's own wording names every service a try-on sends it to.
      if (drawn || body.person !== undefined || !(consent.startsWith("avatar-") && consent >= AVATAR_CONSENT)) return "invalid_request";
    } else if (drawn) {
      if (typeof body.avatarJob !== "string" || !ID.test(body.avatarJob) || !Number.isInteger(body.candidate) || body.candidate < 0) return "invalid_request";
      if (!drawingConsent(consent)) return "consent_missing";
    } else if (!IMAGE.test(String(body.person ?? ""))) return "photo_missing";
    if (body.device !== undefined && body.device !== "phone" && body.device !== "desktop") return "invalid_request";
    return null;
  }
  return "invalid_request";
}

/** A job as the page sees it: never its input, never a drawing it doesn't need. */
export function jobView(job) {
  const view = {
    id: job.id,
    kind: job.kind,
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    stages: job.stages.map(({ name, status, attempts }) => ({ name, status, attempts })),
    error: job.error ? { code: job.error.code, message: scrub(job.error.message ?? ""), retryable: Boolean(job.error.retryable) } : null,
    result: null,
  };
  if (job.status === "succeeded" && job.result) {
    if (job.kind === "garment") {
      // The check and, when it failed, what to do: never his photo or the cut-out.
      view.result = job.result;
    } else if (job.kind === "tryon") {
      const r = job.result;
      view.result = { image: dataUrl(r.picture), width: r.width ?? null, height: r.height ?? null, outfitId: r.outfitId, bodyDrawn: r.bodyDrawn, sourceGarmentIds: r.sourceGarmentIds, scores: r.scores };
    } else {
      // The drawings that passed the checks go to the page for him to pick from; the others stay here.
      view.result = { candidates: job.result.candidates.map(({ picture, similarity, passed }, i) => ({ candidate: i, similarity, passed, ...(passed ? { image: dataUrl(picture) } : {}) })), best: job.result.best };
    }
  }
  return view;
}

/* ------------------------------------------------------------ the engine, once per process */

const num = (v, fallback) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
};

/** The adapters, the spend guard, the store and the runner for this environment. */
export async function createEngine({ env = process.env, fetcher, store, guard, settings = JOBS, sleep, log, now, services } = {}) {
  const mode = engineMode(env);
  const adapters = createAdapters({ env, fetcher });
  const standinCap = String(settings.standinCapsUsd);
  const spend =
    guard ??
    (mode === "standin"
      ? await createSpendGuard({ env: { ...env, AI_ENGINE_BUDGET_USD: env.AI_ENGINE_BUDGET_USD || standinCap, AI_ENGINE_DAILY_USD: env.AI_ENGINE_DAILY_USD || standinCap }, file: null })
      : await createSpendGuard({ env }));
  const jobs = store ?? createMemoryJobStore({ ttlMs: settings.ttlMs, now });
  // Where a garment job keeps his piece: made on first use, so a server with no store still starts.
  const kept = services ?? {
    get garments() {
      return garmentStore(env);
    },
    get avatars() {
      return avatarStore(env);
    },
  };
  const runner = createRunner({ store: jobs, adapters, guard: spend, pipelines: PIPELINES, env, settings, services: kept, ...(sleep ? { sleep } : {}), ...(log ? { log } : {}), ...(now ? { now } : {}) });
  return { mode, adapters, guard: spend, store: jobs, runner, settings, env, services: kept, starts: new Map() };
}

let shared = null;
let ready = null;
/** The process's engine, made on first use. */
export function engine() {
  shared ??= createEngine().then((e) => (ready = e));
  return shared;
}

/** The engine's money and running jobs, for the health check: no accounts, no pictures. */
export function engineHealth(env = process.env) {
  if (!ready) return { mode: engineMode(env), started: false };
  return { mode: ready.mode, started: true, billable: ready.adapters.billable, running: ready.runner.live(), ...ready.guard.snapshot() };
}

/* ------------------------------------------------------------ who is asking */

let sessions = null;
/** The signed-in account for a request, or null (no session, or no database on this server). */
async function accountFor(req) {
  const pool = db();
  if (!pool) return null;
  sessions ??= createSessions(pool);
  return sessions.user(req).catch(() => null);
}

/**
 * The visitor's network address. Behind one proxy (ngrok, Railway) the last X-Forwarded-For entry is the
 * one the proxy saw; earlier entries are the browser's to set.
 */
function visitorAddress(req) {
  const fwd = req.headers["x-forwarded-for"];
  const last = typeof fwd === "string" ? fwd.split(",").pop().trim() : "";
  return last || req.socket?.remoteAddress || "unknown";
}

/** Counts one start for this person today; false when they have reached the ceiling. */
function countStart(e, who, now = Date.now()) {
  const day = new Date(now).toISOString().slice(0, 10);
  for (const k of [...e.starts.keys()]) if (!k.startsWith(`${day}:`)) e.starts.delete(k);
  const key = `${day}:${who}`;
  const cap = num(e.env.AI_ENGINE_ACCOUNT_DAILY_CAP, e.settings.accountDailyCap);
  if ((e.starts.get(key) ?? 0) >= cap) return false;
  e.starts.set(key, (e.starts.get(key) ?? 0) + 1);
  return true;
}

/* ------------------------------------------------------------ the routes */

const fail = (code, message, retryable = false) => ({ error: { code, message, retryable } });

/**
 * Answers /api/jobs and /api/jobs/:id[/retry]. Returns false when the path isn't a job route.
 * `options.engine` and `options.who` are for tests.
 */
export async function handleJobs(req, res, options = {}) {
  const path = (req.url ?? "").split("?")[0];
  const m = /^\/api\/jobs(?:\/([^/]+)(\/retry)?)?$/.exec(path);
  if (!m) return false;
  const [, id, retry] = m;
  const reply = (status, payload) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
  };
  const allowed = !id ? ["POST"] : retry ? ["POST"] : ["GET", "DELETE"];
  if (!allowed.includes(req.method)) {
    res.writeHead(405, { Allow: allowed.join(", ") });
    res.end();
    return true;
  }
  if (id && !ID.test(id)) return reply(404, fail("not_found", "There is no such job.")), true;

  const e = await (options.engine ?? engine());
  const account = options.who === undefined ? await accountFor(req) : null;
  const who = options.who ?? (account ? account.id : `visitor:${visitorAddress(req)}`);

  if (id) {
    const job = retry ? await e.runner.resume(id, { owner: who }).catch((err) => err) : req.method === "DELETE" ? await e.runner.cancel(id, { owner: who }) : await e.runner.get(id, { owner: who });
    if (!job) return reply(404, fail("not_found", "There is no such job.")), true;
    if (job instanceof Error) return reply(409, fail(job.code ?? "invalid_request", scrub(job.reason || job.message), false)), true;
    return reply(200, jobView(job)), true;
  }

  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return reply(415, fail("unsupported_type", "Send JSON.")), true;
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (err) {
    if (err?.code === "too_large") return reply(413, fail("too_large", "The photo is too large.")), true;
    return reply(400, fail("invalid_request", "The request could not be read.")), true;
  }
  const problem = checkJobBody(body);
  if (problem) {
    // The code only: never what was sent.
    console.log(scrub(`engine start ${typeof body?.kind === "string" ? body.kind.slice(0, 20) : "?"} refused ${problem}`));
    return reply(400, fail(problem, "The request is incomplete.")), true;
  }

  if (e.adapters.billable && options.who === undefined) {
    // TRYON_OPEN_ACCESS=true: no account needed (testing with visitors). The caps still limit the money,
    // and the daily ceiling counts by network address instead of by account.
    const open = e.env.TRYON_OPEN_ACCESS === "true";
    if (!account && !open) return reply(401, fail("sign_in_required", "Sign in to see a look on you.")), true;
    if (account && !account.premium && !open) return reply(403, fail("premium_required", "See it on me is part of Premium.")), true;
  }

  let input;
  if (body.kind === "garment") {
    // His piece is kept in his account: signed in, unless this is a test server keeping it in memory.
    const garments = e.services.garments;
    if (!garments) return reply(503, fail("not_configured", "Wardrobe pieces can't be checked on this server yet.")), true;
    if (garments.durable && !account && options.who === undefined) return reply(401, fail("sign_in_required", "Sign in to keep your pieces in your account.")), true;
  }
  // Only the build and height band ids go on: his weight stops here.
  if (body.kind === "garment") input = { photo: photoFrom(body.photo), wardrobeItemId: body.wardrobeItemId, slot: body.slot ?? null };
  else if (body.kind === "avatar") input = { photo: photoFrom(body.photo), body: avatarBody(body.body) };
  else if (body.avatar === "approved") {
    // The avatar he approved, from his account: the only picture a try-on dresses (docs/ai-engine.md).
    const avatars = e.services.avatars;
    if (!avatars) return reply(503, fail("not_configured", "Avatars can't be kept on this server yet.")), true;
    if (avatars.durable && !account && options.who === undefined) return reply(401, fail("sign_in_required", "Sign in to use your avatar.")), true;
    let kept = null;
    try {
      kept = await avatars.store.open(who);
    } catch {
      kept = null;
    }
    if (!kept?.bytes) return reply(404, fail("avatar_missing", "Make your avatar first, then I can dress it.", false)), true;
    input = { person: kept.bytes, drawn: true, outfitId: body.outfitId, garmentIds: body.garmentIds, pieces: body.pieces, scene: cleanScene(body.scene), device: body.device, shoesInScene: shoesInScene(e.env), sceneEngine: sceneEngine(e.env) };
  } else {
    let person = photoFrom(body.person);
    if (body.avatarJob) {
      const avatar = await e.runner.get(body.avatarJob, { owner: who });
      person = avatar?.kind === "avatar" && avatar.status === "succeeded" ? avatar.result.candidates[body.candidate]?.picture : null;
      if (!person) return reply(404, fail("avatar_missing", "That drawing has expired. Take the photo again.")), true;
    }
    input = { person, drawn: Boolean(body.avatarJob), outfitId: body.outfitId, garmentIds: body.garmentIds, pieces: body.pieces, scene: cleanScene(body.scene), device: body.device, shoesInScene: shoesInScene(e.env), sceneEngine: sceneEngine(e.env) };
  }

  if (e.adapters.billable && !countStart(e, who)) return reply(429, fail("account_daily_cap", "That's all the try-ons for today.")), true;
  try {
    const job = await e.runner.start(body.kind, input, { owner: who });
    return reply(202, jobView(job)), true;
  } catch (err) {
    const known = err instanceof EngineError;
    const code = known ? err.code : "provider_error";
    const status = code === "budget_spent" ? 503 : code === "billable_off" || code === "not_configured" ? 503 : known && !err.retryable ? 400 : 500;
    console.log(scrub(`engine start ${body.kind} refused ${code}`));
    return reply(status, fail(code, known ? scrub(err.reason || err.message) : "The job could not start.", known ? err.retryable : true)), true;
  }
}
