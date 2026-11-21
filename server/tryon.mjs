/**
 * POST /api/tryon: the one place a real try-on engine plugs in. The page sends the look and the
 * customer's photo here (src/core/adapters/tryonHttp.ts); this checks the request and hands it to the
 * provider named by TRYON_PROVIDER, a module in server/providers/<name>.mjs. Provider keys are read
 * from the server's environment by that module and never reach the page.
 *
 * Switches, all off by default, so nothing is ever charged by accident:
 *   TRYON_PROVIDER=<name>        which provider module to use (none: every request answers "disabled")
 *   ALLOW_BILLABLE_IMAGES=true   allows a provider that costs money to be called at all
 * The page has its own pair (VITE_TRYON_ADAPTER=http, VITE_ALLOW_BILLABLE_IMAGES=true).
 *
 * A provider that costs money also runs only:
 *   - for a signed-in account with Premium on the server (users.premium), never a guest; and
 *   - inside the try-on budget the owner sets: TRYON_BUDGET_USD in all and TRYON_DAILY_USD a day, both
 *     0 by default (nothing runs until a number is set). The most a request can cost is set aside before
 *     it runs, so two at once can't pass the budget, and what was paid is counted after. The spend is
 *     kept on disk (tryon-spend.json, beside the outfit pictures). Each account also has a daily ceiling,
 *     TRYON_ACCOUNT_DAILY_CAP (default 5).
 *
 * The photo is held in memory for the call only: never written to disk, never logged. Only the
 * request id, the status and the time taken are logged.
 */
import { pathToFileURL } from "node:url";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { db } from "./db.mjs";
import { createSessions } from "./auth/sessions.mjs";
import { visualsDir } from "./visuals.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
/** A 1280 px JPEG is well under 1 MB as a data URL; anything far larger is refused before it is read. */
export const MAX_BODY_BYTES = 8 * 1024 * 1024;
export const PROVIDER_TIMEOUT_MS = 40_000;
const IMAGE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

function disabled(body, reason) {
  return {
    imageId: `img_${Date.now().toString(36)}`,
    outfitId: body?.outfitId ?? "",
    kind: "try_on",
    sourceGarmentIds: Array.isArray(body?.garmentIds) ? body.garmentIds : [],
    provider: "none",
    modelVersion: "none",
    status: "disabled",
    error: { code: reason, message: "No try-on engine is switched on.", retryable: false },
    createdAt: new Date().toISOString(),
    retention: { deletable: true },
  };
}

function failed(body, code, message, retryable) {
  return { ...disabled(body, code), status: "failed", error: { code, message, retryable } };
}

/** Checks the request. Returns an error code, or null when it is complete. */
export function checkTryOnBody(body) {
  if (!body || typeof body !== "object") return "invalid_request";
  if (typeof body.requestId !== "string" || !body.requestId) return "invalid_request";
  if (typeof body.outfitId !== "string" || !body.outfitId) return "outfit_missing";
  if (!Array.isArray(body.garmentIds) || body.garmentIds.length === 0 || !body.garmentIds.every((g) => typeof g === "string")) return "garments_missing";
  const person = body.person;
  if (!person || typeof person.image !== "string" || !IMAGE.test(person.image)) return "photo_missing";
  if (typeof person.consentVersion !== "string" || !person.consentVersion.startsWith("tryon-server-")) return "consent_missing";
  return null;
}

/* ------------------------------------------------------------ the try-on budget */

const num = (v, fallback) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
};
const today = (now) => new Date(now).toISOString().slice(0, 10);
export const tryOnLedger = { spentUsd: 0, day: "", dayUsd: 0, made: 0, refused: 0, failures: 0 };
const perAccount = new Map();
let reserved = 0;
const spendFile = () => join(visualsDir(), "tryon-spend.json");
function loadSpend() {
  try {
    const saved = JSON.parse(readFileSync(spendFile(), "utf8"));
    Object.assign(tryOnLedger, { spentUsd: num(saved.spentUsd, 0), day: String(saved.day ?? ""), dayUsd: num(saved.dayUsd, 0) });
  } catch {
    /* nothing spent yet */
  }
}
loadSpend();
function saveSpend() {
  try {
    writeFileSync(spendFile(), JSON.stringify({ spentUsd: tryOnLedger.spentUsd, day: tryOnLedger.day, dayUsd: tryOnLedger.dayUsd, at: new Date().toISOString() }));
  } catch {
    /* kept in memory */
  }
}
export function resetTryOnBudget() {
  Object.assign(tryOnLedger, { spentUsd: 0, day: "", dayUsd: 0, made: 0, refused: 0, failures: 0 });
  perAccount.clear();
  reserved = 0;
}

/** The try-on money, for the health check: no accounts, no photos. */
export function tryOnSpend(env = process.env, now = Date.now()) {
  return {
    budgetUsd: num(env.TRYON_BUDGET_USD, 0),
    dailyUsd: num(env.TRYON_DAILY_USD, 0),
    spentUsd: Math.round(tryOnLedger.spentUsd * 1000) / 1000,
    todayUsd: tryOnLedger.day === today(now) ? Math.round(tryOnLedger.dayUsd * 1000) / 1000 : 0,
    made: tryOnLedger.made,
    refused: tryOnLedger.refused,
    failures: tryOnLedger.failures,
  };
}

/**
 * Sets aside the most this request can cost, or says why it can't run: { hold } or { refuse: code }.
 * Settle with settleTryOn once the provider has answered.
 */
export function holdTryOn(engine, accountId, env = process.env, now = Date.now()) {
  const most = num(engine.maxCostPerRequestUsd, 1);
  const day = today(now);
  const dayUsd = tryOnLedger.day === day ? tryOnLedger.dayUsd : 0;
  const left = Math.min(num(env.TRYON_BUDGET_USD, 0) - tryOnLedger.spentUsd, num(env.TRYON_DAILY_USD, 0) - dayUsd) - reserved;
  if (left < most) return { refuse: "budget_spent" };
  const key = `${day}:${accountId}`;
  if ((perAccount.get(key) ?? 0) >= num(env.TRYON_ACCOUNT_DAILY_CAP, 5)) return { refuse: "account_daily_cap" };
  for (const k of [...perAccount.keys()]) if (!k.startsWith(`${day}:`)) perAccount.delete(k);
  perAccount.set(key, (perAccount.get(key) ?? 0) + 1);
  reserved += most;
  return { hold: most };
}

/** Counts what a request paid (the most it could have, when the provider can't say) and frees the hold. */
export function settleTryOn(hold, costUsd, now = Date.now()) {
  reserved = Math.max(0, reserved - hold);
  const paid = Number.isFinite(costUsd) && costUsd >= 0 ? Math.min(costUsd, hold) : hold;
  const day = today(now);
  if (tryOnLedger.day !== day) Object.assign(tryOnLedger, { day, dayUsd: 0 });
  tryOnLedger.spentUsd += paid;
  tryOnLedger.dayUsd += paid;
  saveSpend();
}

let sessions = null;
/** The signed-in account for a request, or null (no session, or no database on this server). */
async function accountFor(req) {
  const pool = db();
  if (!pool) return null;
  sessions ??= createSessions(pool);
  return sessions.user(req).catch(() => null);
}

/* ------------------------------------------------------------ the provider */

let loaded = null;
/** The provider module, loaded once. Each exports `id`, `version`, `billable` and `async tryOn(request, { signal })`. */
async function provider() {
  const name = (process.env.TRYON_PROVIDER ?? "").trim();
  if (!name || !/^[a-z0-9-]+$/.test(name)) return null;
  if (loaded?.name === name) return loaded.module;
  const file = join(HERE, "providers", `${name}.mjs`);
  if (!existsSync(file)) return null;
  loaded = { name, module: await import(pathToFileURL(file).href) };
  return loaded.module;
}

export function readBody(req, max = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > max) {
        reject(Object.assign(new Error("too large"), { code: "too_large" }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Answers one try-on request. Always JSON in the GeneratedImage shape (src/core/vision.ts). */
export async function handleTryOn(req, res) {
  const reply = (status, payload) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
  };
  if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return reply(415, failed(null, "unsupported_type", "Send JSON.", false));
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch (e) {
    if (e?.code === "too_large") return reply(413, failed(null, "too_large", "The photo is too large.", false));
    return reply(400, failed(null, "invalid_request", "The request could not be read.", false));
  }
  const problem = checkTryOnBody(body);
  if (problem) return reply(400, failed(body, problem, "The try-on request is incomplete.", false));

  const engine = await provider().catch(() => null);
  if (!engine) return reply(200, disabled(body, "no_provider"));
  if (engine.billable && process.env.ALLOW_BILLABLE_IMAGES !== "true") return reply(200, disabled(body, "billable_off"));

  let hold = 0;
  if (engine.billable) {
    const account = await accountFor(req);
    if (!account) return reply(401, failed(body, "sign_in_required", "Sign in to see a look on you.", false));
    if (!account.premium) return reply(403, failed(body, "premium_required", "See it on me is part of Premium.", false));
    const held = holdTryOn(engine, account.id);
    if (held.refuse) {
      tryOnLedger.refused += 1;
      console.log(`tryon ${body.requestId} refused ${held.refuse}`);
      return reply(200, disabled(body, held.refuse));
    }
    hold = held.hold;
  }

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  req.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  try {
    const out = await engine.tryOn(
      { requestId: body.requestId, outfitId: body.outfitId, garmentIds: body.garmentIds, person: { image: body.person.image, width: body.person.width, height: body.person.height } },
      { signal: controller.signal },
    );
    if (engine.billable) {
      settleTryOn(hold, out?.costUsd);
      if (out?.status === "ready") tryOnLedger.made += 1;
      else tryOnLedger.failures += 1;
    }
    console.log(`tryon ${body.requestId} ${out?.status ?? "unknown"} ${Date.now() - started}ms${engine.billable ? ` $${(Number(out?.costUsd) || 0).toFixed(3)}` : ""}`);
    const { costUsd: _cost, ...shown } = out ?? {};
    return reply(200, { imageId: `img_${Date.now().toString(36)}`, createdAt: new Date().toISOString(), sourceGarmentIds: body.garmentIds, ...shown, outfitId: body.outfitId, kind: "try_on", provider: engine.id, modelVersion: out?.modelVersion ?? engine.version });
  } catch {
    // Cut off part way: it may still have been charged, so the most it could cost is counted.
    if (engine.billable) {
      settleTryOn(hold, undefined);
      tryOnLedger.failures += 1;
    }
    console.log(`tryon ${body.requestId} failed ${Date.now() - started}ms`);
    const timedOut = controller.signal.aborted;
    return reply(timedOut ? 504 : 502, failed(body, timedOut ? "provider_timeout" : "provider_error", "The try-on service did not answer.", true));
  } finally {
    clearTimeout(timer);
  }
}
