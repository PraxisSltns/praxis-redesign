/**
 * His avatar (docs/ai-engine.md, "He picks"): the last two steps of the avatar job, after the drawings.
 *
 *   POST   /api/avatar/approve  { jobId, candidate, consentVersion }: keeps the drawing he picked (or his own
 *                               full-length photo), encrypted (avatar-store.mjs), and drops the job: his
 *                               photo and the drawings he didn't pick go with it
 *   GET    /api/avatar          what is kept about it (build, height band, when), never the keys: { avatar }
 *   GET    /api/avatar/image    the picture itself, opened for its owner only, never cached
 *   DELETE /api/avatar          deletes it: the row and the sealed picture
 *
 * Only its owner reaches it: his signed-in account. On a developer's machine in stand-in mode, where the
 * store is in memory only, a visitor is the owner by network address, like the jobs.
 */
import { db } from "../db.mjs";
import { createSessions } from "../auth/sessions.mjs";
import { readBody } from "../read-body.mjs";
import { avatarStore } from "./avatar-store.mjs";
import { AVATAR_CONSENT, engine } from "./routes.mjs";

const JOB_ID = /^[0-9a-f-]{36}$/;
const fail = (code, message) => ({ error: { code, message, retryable: false } });

let sessions = null;
async function accountFor(req) {
  const pool = db();
  if (!pool) return null;
  sessions ??= createSessions(pool);
  return sessions.user(req).catch(() => null);
}
function visitorAddress(req) {
  const fwd = req.headers["x-forwarded-for"];
  const last = typeof fwd === "string" ? fwd.split(",").pop().trim() : "";
  return last || req.socket?.remoteAddress || "unknown";
}

/** Drops a finished avatar job and the pictures it held. */
async function dropJob(e, job) {
  job.input = { ...job.input, photo: null };
  job.outputs = {};
  job.result = null;
  await e.store.delete(job.id);
}

/**
 * Answers /api/avatar, /api/avatar/image and /api/avatar/approve. Returns false for any other path.
 * `options.engine`, `options.who` (the owner) and `options.avatars` ({ store, durable }) are for tests.
 */
export async function handleAvatar(req, res, options = {}) {
  const path = (req.url ?? "").split("?")[0];
  const m = /^\/api\/avatar(\/approve|\/image)?$/.exec(path);
  if (!m) return false;
  const sub = m[1] ?? "";
  const json = (status, payload) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
    return true;
  };
  const allowed = sub === "/approve" ? ["POST"] : sub === "/image" ? ["GET"] : ["GET", "DELETE"];
  if (!allowed.includes(req.method)) {
    res.writeHead(405, { Allow: allowed.join(", ") });
    res.end();
    return true;
  }

  const avatars = options.avatars !== undefined ? options.avatars : avatarStore();
  if (!avatars) return json(503, fail("not_configured", "Avatars can't be kept on this server yet."));
  const account = options.who === undefined ? await accountFor(req) : null;
  const who = options.who ?? (account ? account.id : !avatars.durable ? `visitor:${visitorAddress(req)}` : null);
  if (!who) return json(401, fail("sign_in_required", "Sign in to keep your avatar in your account."));
  const { store } = avatars;

  if (sub === "/image") {
    let out;
    try {
      out = await store.open(who);
    } catch {
      // Never the reason: it could name a key id or an object.
      console.log("avatar open failed");
      return json(500, fail("avatar_unreadable", "Your avatar couldn't be opened."));
    }
    if (!out) return json(404, fail("not_found", "You have no avatar."));
    res.writeHead(200, { "Content-Type": out.contentType, "Content-Length": out.bytes.length, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    res.end(out.bytes);
    return true;
  }
  if (req.method === "GET") return json(200, { avatar: await store.meta(who), durable: avatars.durable });
  if (req.method === "DELETE") return json(200, { deleted: await store.remove(who) });

  // POST /api/avatar/approve
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(415, fail("unsupported_type", "Send JSON."));
  let body;
  try {
    body = JSON.parse(await readBody(req, 4096));
  } catch {
    return json(400, fail("invalid_request", "The request could not be read."));
  }
  const consent = body?.consentVersion;
  if (typeof consent !== "string" || !consent.startsWith("avatar-") || consent < AVATAR_CONSENT) return json(400, fail("consent_missing", "The avatar consent is missing."));
  if (typeof body.jobId !== "string" || !JOB_ID.test(body.jobId) || !Number.isInteger(body.candidate) || body.candidate < 0) return json(400, fail("invalid_request", "Say which drawing."));

  const e = await (options.engine ?? engine());
  // The job must be his: started by the same owner.
  const job = await e.runner.get(body.jobId, { owner: who });
  if (!job || job.kind !== "avatar" || job.status !== "succeeded" || !job.result) return json(404, fail("avatar_missing", "Those drawings have expired. Take the photo again."));
  const picked = job.result.candidates[body.candidate];
  if (!picked?.passed) return json(404, fail("avatar_missing", "That drawing isn't one to pick."));

  const { build, stature, buildFrom } = job.result.body;
  const avatar = await store.save(who, { picture: picked.picture, contentType: "image/jpeg", build, stature, buildFrom, source: job.result.fromPhoto ? "photo" : "drawn", consentVersion: consent });
  await dropJob(e, job);
  console.log(`avatar approved source=${avatar.source} build=${build} stature=${stature} durable=${avatars.durable}`);
  return json(201, { avatar, durable: avatars.durable });
}
