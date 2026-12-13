/**
 * Compares AI engine stacks on the real providers (docs/ai-engine.md): the picks, and each option marked there
 * as one to test (STACKS in server/engine/config.mjs). For each person, look and scene, each stack makes his
 * avatar, dresses it and sets it at the beach, by day and at night; then every result is scored the same way:
 *
 *   face match     Praxis's face match (YuNet and SFace): the result's face against his selfie, and against the avatar it was made from
 *   garment match  Gemini: each piece he should wear, against its photo
 *   scene correct  Gemini: the place, the time of day, and that he is the only person
 *   time and cost  of the try-on (dressing and venue), and of the avatar, apart
 *
 *   node scripts/eval-ai-engine.mjs <selfie folder>                a dry run on an in-process stand-in: nothing
 *                                                                  leaves the machine and nothing is paid
 *   AI_ENGINE=real ALLOW_BILLABLE_IMAGES=true \
 *   node --env-file=.env scripts/eval-ai-engine.mjs <selfie folder> --real --max-spend 20
 *
 *   --looks date_sharper_01,work_safest_01   library looks to use (default: every library look)
 *   --stacks picks,venue-ic-light            stacks to run (default: every stack that can run)
 *   --resolution 1K | 2K                     the venue's size (default 1K, the phone size)
 *   --csv <file>                             where the numbers go (default eval-ai-engine-<time>.csv here)
 *   --port <n>                               the review page's port (default 4300)
 *
 * The selfie folder must be outside the repository and hold only selfies of people who agreed to this test:
 * .jpg, .jpeg, .png or .webp. An optional people.json in it gives each one's build and height:
 * { "a.jpg": { "build": "athletic", "heightCm": 182 } }. Weight is never asked for or read. Without an entry,
 * the build is average and the height 178 cm.
 *
 * Before any call it prints the estimate and waits for "yes". It never starts a call that could take the
 * spend past --max-spend; it stops there, keeps the results so far and says so.
 *
 * Pictures stay in this process's memory: the selfies are read, never copied, and every picture made is shown
 * on a review page at http://127.0.0.1:<port>/<token>/ while the script runs, then gone when it stops. Nothing
 * is written to disk but the CSV, which holds numbers only (people, looks and stacks by index; the legend is
 * printed here and shown on the page, never in the file). No log line holds a picture or a link; the selfies'
 * file names appear once, in the list at the start, so you can tell who each number is.
 */
import { createServer } from "node:http";
import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative, resolve, isAbsolute } from "node:path";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";
import { createAdapters } from "../server/engine/adapters.mjs";
import { CAPABILITIES, STACKS, engineMode, estimateUsd, listPriceUsd } from "../server/engine/config.mjs";
import { avatarPrompt, dressInOnePrompt, fluxTryOnPrompt, modelCreatePrompt, relightPrompt, scenePrompt, templateFor } from "../server/engine/pipelines.mjs";
import { referencePhoto } from "../server/providers/gemini-image.mjs";
import { sceneFor } from "../server/providers/scene.mjs";
import { BUILDS, STATURES, statureFor } from "../src/shared/body.mjs";
import { REFERENCE_ROWS, referencePiece } from "../src/shared/references.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const SELFIE_TYPES = new Set([".jpg", ".jpeg", ".png", ".webp"]);
export const SCENES = [
  // The catalogue offers the beach for a wedding only (src/shared/occasions.mjs).
  { id: 0, label: "Beach by day", scene: { occasion: "WEDDING", venue: "BEACH", time: "DAY" } },
  { id: 1, label: "Beach at night", scene: { occasion: "WEDDING", venue: "BEACH", time: "NIGHT" } },
];
const DEFAULT_BODY = { build: "average", heightCm: 178 };

/* ------------------------------------------------------------ inputs */

/** The stacks that can run, with an index each. `ids` narrows them. */
export function stacksFor(ids = null) {
  const all = STACKS.map((s, index) => ({ ...s, index }));
  const known = new Set(all.map((s) => s.id));
  for (const id of ids ?? []) if (!known.has(id)) throw new Error(`no stack called ${id}: ${[...known].join(", ")}`);
  return all.filter((s) => !ids || ids.includes(s.id));
}

/** The library looks, with an index each: the pieces the try-on puts on, in wearing order. */
export function looksFor(ids = null) {
  const all = Object.keys(REFERENCE_ROWS).map((id, index) => ({ id, index }));
  for (const id of ids ?? []) if (!REFERENCE_ROWS[id]) throw new Error(`no library look called ${id}`);
  return all
    .filter((l) => !ids || ids.includes(l.id))
    .map((l) => {
      const parts = Object.fromEntries(REFERENCE_ROWS[l.id].map((r) => [r[0], referencePiece(`ref_${l.id}_${r[0]}`)]));
      const outer = parts.outer?.region ? parts.outer : null;
      const base = parts.base?.region ? parts.base : null;
      const pieces = [
        parts.bottom?.region && { role: "bottom", piece: parts.bottom },
        outer && base && { role: "inner", piece: base },
        (outer ?? base) && { role: outer ? "outer" : "top", piece: outer ?? base },
        parts.shoes?.region && { role: "shoes", piece: parts.shoes },
      ].filter(Boolean);
      return { ...l, pieces };
    });
}

/**
 * Each piece's picture, in memory: its ready cut-out from the garment store when one is given (what the product
 * dresses with), or else its crop of the library photograph.
 */
export async function withPictures(looks, { store = null } = {}) {
  const PHOTO_TYPE = { "flat-lay": "flat-lay", "on-model": "model" };
  const counts = { cutouts: 0, crops: 0 };
  for (const look of looks) {
    for (const p of look.pieces) {
      const details = store ? await store.details("reference", p.piece.id, "").catch(() => null) : null;
      const cutout = details?.ready ? await store.cutout("reference", p.piece.id, "").catch(() => null) : null;
      if (cutout) {
        Object.assign(p, { picture: cutout, photoType: PHOTO_TYPE[details.photoType] ?? "auto" });
        counts.cutouts += 1;
      } else {
        Object.assign(p, { picture: await referencePhoto({ file: p.piece.src, region: p.piece.region }), photoType: "auto" });
        counts.crops += 1;
      }
    }
  }
  return counts;
}

/** His body for the drawing, from a build and a height: weight is never read. */
export function bodyFor(entry = {}) {
  const build = BUILDS.find((b) => b.id === entry.build) ?? BUILDS.find((b) => b.id === DEFAULT_BODY.build);
  const h = Number(entry.heightCm);
  const stature = STATURES.find((s) => s.id === statureFor(Number.isFinite(h) && h >= 140 && h <= 220 ? h : DEFAULT_BODY.heightCm));
  return { build, stature };
}

/** The selfies in a folder outside the repository, as pictures in memory, in file-name order. */
export async function readSelfies(folder) {
  const dir = resolve(folder);
  const rel = relative(REPO, dir);
  if (!rel || (!rel.startsWith("..") && !isAbsolute(rel))) throw new Error("the selfie folder must be outside the repository");
  let people = {};
  try {
    people = JSON.parse(readFileSync(join(dir, "people.json"), "utf8"));
  } catch (e) {
    if (e?.code !== "ENOENT") throw new Error("people.json isn't valid JSON");
  }
  const files = readdirSync(dir)
    .filter((f) => SELFIE_TYPES.has(extname(f).toLowerCase()))
    .sort();
  if (!files.length) throw new Error("no .jpg, .jpeg, .png or .webp selfies in that folder");
  const out = [];
  for (const [index, file] of files.entries()) {
    // Upright, at most 1536 px on the long side, JPEG: what the face match and the providers take.
    const bytes = await sharp(readFileSync(join(dir, file)))
      .rotate()
      .resize({ width: 1536, height: 1536, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 90 })
      .toBuffer();
    out.push({ index, file: basename(file), bytes, body: bodyFor(people[file]) });
  }
  return out;
}

/* ------------------------------------------------------------ the plan and its cost */

const PIECE_CAP = { bottom: "bottoms", inner: "tops", top: "tops", outer: "tops" };

/** What one way of doing each step costs, at list price (`hold`: with the engine's headroom). */
function stepCost(kind, method, { look = null, resolution = "1K" } = {}, hold = false) {
  const price = (cap, input) => (hold ? estimateUsd(cap, input) : listPriceUsd(cap, input));
  if (kind === "avatar") {
    if (method === "modelCreate") return price("createModel") + price("compareFaces");
    const n = CAPABILITIES.drawBodies.settings.num_images;
    return price("drawBodies", { count: n }) + n * price("compareFaces");
  }
  if (kind === "dress") {
    const pieces = look.pieces;
    if (method === "fashnLayers") return pieces.reduce((t, p) => t + (p.role === "shoes" ? price("tryOnShoes", { mode: "fast" }) : price("tryOnGarment")), 0);
    if (method === "tryOnMax") return pieces.length * price("tryOnShoes", { mode: "fast" });
    if (method === "oneCallNano") return price("dressInOne");
    if (method === "oneCallFlux") return price("fluxTryOn");
    return 0;
  }
  if (kind === "venue") return method === "icLight" ? price("relight") : price("placeInScene", { resolution });
  if (kind === "score") return 2 * price("compareFaces") + price("judgeImage");
  return 0;
}

/**
 * Every result the run would make, and what it costs: avatars are made once per person and avatar method, and
 * a look is dressed once per avatar and dressing method (both scenes start from it), as the product does.
 */
export function planRun({ people, looks, stacks, resolution = "1K" }) {
  const runnable = stacks.filter((s) => !s.unavailable);
  const avatars = new Set();
  const dressings = new Set();
  let list = 0;
  let hold = 0;
  const perStack = new Map(runnable.map((s) => [s.id, { stack: s, results: 0, usd: 0 }]));
  const add = (stackId, kind, method, ctx) => {
    const l = stepCost(kind, method, ctx);
    list += l;
    hold += stepCost(kind, method, ctx, true);
    perStack.get(stackId).usd += l;
  };
  for (const person of people) {
    for (const look of looks) {
      for (let sc = 0; sc < SCENES.length; sc += 1) {
        for (const s of runnable) {
          const a = `${person.index}:${s.avatar}`;
          if (!avatars.has(a)) avatars.add(a), add(s.id, "avatar", s.avatar, {});
          const d = `${a}:${s.dress}:${look.id}`;
          if (!dressings.has(d)) dressings.add(d), add(s.id, "dress", s.dress, { look });
          add(s.id, "venue", s.venue, { resolution });
          add(s.id, "score", null, {});
          perStack.get(s.id).results += 1;
        }
      }
    }
  }
  const round = (n) => Math.round(n * 100) / 100;
  return {
    results: runnable.length * people.length * looks.length * SCENES.length,
    listUsd: round(list),
    holdUsd: round(hold),
    perStack: [...perStack.values()].map((p) => ({ ...p, usd: round(p.usd) })),
    skipped: stacks.filter((s) => s.unavailable),
  };
}

/* ------------------------------------------------------------ spending */

export class SpendStop extends Error {
  constructor(spent, cap, byHand = false) {
    super(byHand ? `stopped by hand: $${spent.toFixed(4)} spent` : `stopped at the spend limit: $${spent.toFixed(4)} spent of $${cap}; the next call could have passed it`);
    this.code = byHand ? "stopped" : "spend_limit";
  }
}

/** Calls an adapter only if its most possible cost still fits under the cap; counts what each call cost. */
export function spender({ adapters, maxUsd, signal, pollMs }) {
  const state = { spentUsd: 0, stopped: false, calls: 0 };
  async function call(capability, input, priceInput = {}) {
    if (signal?.aborted) throw new SpendStop(state.spentUsd, maxUsd, true);
    if (state.stopped || state.spentUsd + estimateUsd(capability, priceInput) > maxUsd) {
      state.stopped = true;
      throw new SpendStop(state.spentUsd, maxUsd);
    }
    const started = Date.now();
    state.calls += 1;
    try {
      const r = await adapters[capability](input, { signal, ...(pollMs ? { pollMs } : {}) });
      const cost = Number(r.costUsd) || 0;
      state.spentUsd += cost;
      return { output: r.output, costUsd: cost, ms: Date.now() - started };
    } catch (e) {
      const cost = Number(e?.costUsd) || 0;
      state.spentUsd += cost;
      if (e && typeof e === "object") e.evalCostUsd = cost;
      throw e;
    }
  }
  return { call, state };
}

/* ------------------------------------------------------------ the steps */

/** A picture no larger than `mp` megapixels, as JPEG (FLUX Virtual Try-On's limits). */
async function withinMp(bytes, mp) {
  const { width, height } = await sharp(bytes).metadata();
  const scale = Math.min(1, Math.sqrt((mp * 1_000_000) / (width * height)));
  return sharp(bytes)
    .resize({ width: Math.floor(width * scale), height: Math.floor(height * scale) })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** Every piece on one white canvas of at most 1 MP, two across: the one garment picture FLUX takes. */
export async function composite(pictures) {
  const cell = 500;
  const cols = pictures.length > 1 ? 2 : 1;
  const rows = Math.ceil(pictures.length / cols);
  const tiles = await Promise.all(pictures.map((p) => sharp(p).resize({ width: cell, height: cell, fit: "contain", background: "#ffffff" }).jpeg().toBuffer()));
  return sharp({ create: { width: cols * cell, height: rows * cell, channels: 3, background: "#ffffff" } })
    .composite(tiles.map((input, i) => ({ input, left: (i % cols) * cell, top: Math.floor(i / cols) * cell })))
    .jpeg({ quality: 90 })
    .toBuffer();
}

async function faceMatch(call, source, target) {
  try {
    const r = await call("compareFaces", { source, target });
    return { similarity: r.output.similarity, costUsd: r.costUsd };
  } catch (e) {
    // No face found to compare counts as no match; anything else is the provider's trouble.
    if (e?.code === "validation_error") return { similarity: 0, costUsd: e.evalCostUsd ?? 0 };
    throw e;
  }
}

/** His avatar by one method: the picks draw four and keep the best face match, as he would pick his own. */
async function makeAvatar(call, method, person) {
  const started = Date.now();
  let cost = 0;
  let drawings;
  if (method === "modelCreate") {
    const r = await call("createModel", { face: person.bytes, prompt: modelCreatePrompt(person.body) });
    cost += r.costUsd;
    drawings = [r.output];
  } else {
    const template = templateFor(person.body.build.id, person.body.stature.id);
    const count = CAPABILITIES.drawBodies.settings.num_images;
    const r = await call("drawBodies", { selfie: person.bytes, template, prompt: avatarPrompt(person.body, { template: Boolean(template) }), count }, { count });
    cost += r.costUsd;
    drawings = r.output;
  }
  let best = null;
  for (const picture of drawings) {
    const m = await faceMatch(call, person.bytes, picture);
    cost += m.costUsd;
    if (!best || m.similarity > best.similarity) best = { picture, similarity: m.similarity };
  }
  return { picture: best.picture, similarity: best.similarity, costUsd: cost, ms: Date.now() - started };
}

/** The look put on his avatar by one method: the dressed picture, before the venue. */
async function dress(call, method, avatar, look) {
  const started = Date.now();
  let cost = 0;
  let picture = avatar;
  const pics = look.pieces.map((p) => p.picture);
  if (method === "fashnLayers" || method === "tryOnMax") {
    for (const p of look.pieces) {
      const r =
        method === "tryOnMax" || p.role === "shoes"
          ? await call("tryOnShoes", { model: picture, shoes: p.picture, mode: "fast" }, { mode: "fast" })
          : await call("tryOnGarment", { model: picture, garment: p.picture, category: PIECE_CAP[p.role], photoType: p.photoType });
      cost += r.costUsd;
      picture = r.output;
    }
  } else if (method === "oneCallNano") {
    const r = await call("dressInOne", { pictures: [avatar, ...pics], prompt: dressInOnePrompt(look.pieces) });
    cost += r.costUsd;
    picture = r.output;
  } else if (method === "oneCallFlux") {
    const r = await call("fluxTryOn", { person: await withinMp(avatar, CAPABILITIES.fluxTryOn.maxPersonMp), garment: await composite(pics), prompt: fluxTryOnPrompt(look.pieces) });
    cost += r.costUsd;
    picture = r.output;
  } else {
    throw new Error(`no way to dress called ${method}`);
  }
  return { picture, costUsd: cost, ms: Date.now() - started };
}

async function setScene(call, method, dressed, scene, resolution) {
  const r =
    method === "icLight"
      ? await call("relight", { picture: dressed, prompt: relightPrompt(scene) })
      : await call("placeInScene", { picture: dressed, prompt: scenePrompt(scene, { plate: false }), resolution }, { resolution });
  return { picture: r.output, costUsd: r.costUsd, ms: r.ms };
}

const ROLE_KEY = { bottom: "trousers", inner: "shirt", top: "top", outer: "top", shoes: "shoes" };

/** Gemini on one result: each piece against its photo, the place, the time of day, and that he's alone. */
async function judge(call, final, look, scene) {
  const keys = look.pieces.map((p) => ROLE_KEY[p.role]);
  const properties = Object.fromEntries([...keys, "onePerson", "place", "time"].map((k) => [k, { type: "BOOLEAN" }]));
  const named = look.pieces.map((p, i) => `image ${i + 2} the ${p.role === "outer" ? "jacket" : ROLE_KEY[p.role]}`).join(", ");
  const question = [
    `Image 1 is a picture of a man. ${named[0].toUpperCase()}${named.slice(1)} are what he should be wearing.`,
    `For each piece (${keys.join(", ")}) answer whether he wears it in image 1, matching its photo in colour, pattern and style.`,
    look.pieces.some((p) => p.role === "inner") ? "The shirt need only show under the jacket, at the collar and the front." : "",
    `Then: onePerson (he is the only person in image 1), place (the setting is ${scene.setting}), time (it looks like ${scene.timeLabel.toLowerCase()}: ${scene.light}).`,
  ]
    .filter(Boolean)
    .join(" ");
  const r = await call("judgeImage", { images: [final, ...look.pieces.map((p) => p.picture)], question, schema: { type: "OBJECT", properties, required: Object.keys(properties) } });
  return { answer: Object.fromEntries(Object.keys(properties).map((k) => [k, r.output?.[k] === true])), keys, costUsd: r.costUsd };
}

/* ------------------------------------------------------------ the numbers */

export const CSV_COLUMNS = [
  "stack", "person", "look", "scene", "ok",
  "face_selfie", "face_avatar",
  "garments_right", "trousers", "shirt", "top", "shoes",
  "one_person", "place", "time", "scene_right",
  "tryon_seconds", "tryon_cost_usd",
  "avatar_face_selfie", "avatar_seconds", "avatar_cost_usd",
  "check_cost_usd",
];

/** One CSV line: numbers only, an empty cell where there is none. */
export function csvLine(row) {
  return CSV_COLUMNS.map((c) => {
    const v = row[c];
    if (v === undefined || v === null || v === "") return "";
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`${c} isn't a number`);
    return String(Math.round(n * 10000) / 10000);
  }).join(",");
}

/* ------------------------------------------------------------ the run */

/**
 * Runs the plan. `pictureOf(look piece)` gives each piece's picture; `onResult(entry)` sees each result as it
 * comes (pictures included, for the review page); `onRow(row)` gets its numbers.
 */
export async function runEval({ people, looks, stacks, adapters, maxUsd, resolution = "1K", signal, pollMs, onResult = () => {}, onRow = () => {}, log = console.log }) {
  const { call, state } = spender({ adapters, maxUsd, signal, pollMs });
  const runnable = stacks.filter((s) => !s.unavailable);
  const avatars = new Map();
  const dressed = new Map();
  const once = (map, key, make) => {
    if (!map.has(key)) map.set(key, make().catch((e) => ({ error: e })));
    return map.get(key);
  };
  let rows = 0;
  outer: for (const person of people) {
    for (const look of looks) {
      for (const sc of SCENES) {
        const scene = sceneFor(sc.scene);
        for (const s of runnable) {
          const row = { stack: s.index, person: person.index, look: look.index, scene: sc.id, ok: 0 };
          const entry = { stack: s, person, look, scene: sc, row, picture: null, avatar: null, error: null };
          try {
            const a = await once(avatars, `${person.index}:${s.avatar}`, () => makeAvatar(call, s.avatar, person));
            if (a.error) throw a.error;
            Object.assign(row, { avatar_face_selfie: a.similarity, avatar_seconds: a.ms / 1000, avatar_cost_usd: a.costUsd });
            entry.avatar = a.picture;
            const d = await once(dressed, `${person.index}:${s.avatar}:${s.dress}:${look.id}`, () => dress(call, s.dress, a.picture, look));
            if (d.error) throw d.error;
            const v = await setScene(call, s.venue, d.picture, scene, resolution);
            entry.picture = v.picture;
            Object.assign(row, { tryon_seconds: (d.ms + v.ms) / 1000, tryon_cost_usd: d.costUsd + v.costUsd });
            const [toSelfie, toAvatar] = [await faceMatch(call, person.bytes, v.picture), await faceMatch(call, a.picture, v.picture)];
            const j = await judge(call, v.picture, look, scene);
            const right = j.keys.filter((k) => j.answer[k]).length;
            Object.assign(row, {
              ok: 1,
              face_selfie: toSelfie.similarity,
              face_avatar: toAvatar.similarity,
              garments_right: right / j.keys.length,
              ...Object.fromEntries(j.keys.map((k) => [k, j.answer[k]])),
              one_person: j.answer.onePerson,
              place: j.answer.place,
              time: j.answer.time,
              scene_right: j.answer.onePerson && j.answer.place && j.answer.time,
              check_cost_usd: toSelfie.costUsd + toAvatar.costUsd + j.costUsd,
            });
          } catch (e) {
            if (e instanceof SpendStop) {
              log(e.message);
              break outer;
            }
            // The code only: a provider's message could hold more than it should.
            entry.error = e?.code ?? "error";
          }
          rows += 1;
          onRow(row);
          onResult(entry);
          log(`${String(rows).padStart(4)}  stack ${s.index} person ${person.index} look ${look.index} scene ${sc.id}: ${entry.error ? `failed (${entry.error})` : `face ${Math.round(row.face_selfie)}, garments ${Math.round(row.garments_right * 100)}%, scene ${row.scene_right ? "right" : "wrong"}, ${row.tryon_seconds.toFixed(1)} s, $${row.tryon_cost_usd.toFixed(3)}`}  (spent $${state.spentUsd.toFixed(3)})`);
        }
      }
    }
  }
  return { rows, spentUsd: Math.round(state.spentUsd * 10000) / 10000, stopped: state.stopped, calls: state.calls };
}

/* ------------------------------------------------------------ the review page */

/** A page on loopback only, behind a random path, serving the pictures from memory. */
export function reviewServer({ legend }) {
  const token = randomBytes(12).toString("hex");
  const pictures = [];
  const results = [];
  const people = new Map();
  let status = "running";
  const keep = (bytes) => (bytes ? pictures.push(bytes) - 1 : null);
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    const head = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
    if (!path.startsWith(`/${token}/`)) return res.writeHead(404, head).end();
    const rest = path.slice(token.length + 2);
    if (rest === "") return res.writeHead(200, { ...head, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'self'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" }).end(PAGE);
    if (rest === "state.json") return res.writeHead(200, { ...head, "Content-Type": "application/json" }).end(JSON.stringify({ status, legend, people: [...people.values()], results }));
    const m = /^p\/(\d+)$/.exec(rest);
    if (m && pictures[Number(m[1])]) return res.writeHead(200, { ...head, "Content-Type": "image/jpeg" }).end(pictures[Number(m[1])]);
    return res.writeHead(404, head).end();
  });
  return {
    server,
    token,
    addPerson(person) {
      people.set(person.index, { index: person.index, selfie: keep(person.bytes), body: `${person.body.build.label ?? person.body.build.id}, ${person.body.stature.label ?? person.body.stature.id}` });
    },
    addResult(entry) {
      results.push({ stack: entry.stack.index, person: entry.person.index, look: entry.look.index, scene: entry.scene.id, picture: keep(entry.picture), avatar: entry.avatar ? keep(entry.avatar) : null, error: entry.error, row: entry.row });
    },
    done(text) {
      status = text;
    },
  };
}

const PAGE = `<!DOCTYPE html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AI engine evaluation</title>
<style>
body{font:14px/1.45 system-ui,sans-serif;margin:24px;color:#222;background:#faf8f5}
h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}
.muted{color:#666}.row{display:flex;gap:12px;overflow-x:auto;padding-bottom:8px}
figure{margin:0;flex:0 0 220px}figure img{width:220px;aspect-ratio:3/4;object-fit:cover;background:#eee;border-radius:4px;display:block}
figcaption{font-size:12px;margin-top:4px}.bad{color:#a12}.ok{color:#176}
table{border-collapse:collapse;font-size:12px}td,th{padding:2px 8px;text-align:left;border-bottom:1px solid #e4e0da}
</style></head><body>
<h1>AI engine evaluation</h1><p class="muted" id="status"></p>
<h2>Legend</h2><div id="legend"></div><div id="people"></div><div id="results"></div>
<script>
const base = location.pathname;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const img = (n, alt) => n === null ? '<div style="width:220px;aspect-ratio:3/4;background:#eee;border-radius:4px"></div>' : '<img loading="lazy" alt="' + esc(alt) + '" src="' + base + 'p/' + n + '">';
const pct = (v) => v === undefined ? "" : Math.round(v * 100) + "%";
async function draw() {
  const s = await (await fetch(base + "state.json")).json();
  document.getElementById("status").textContent = s.status;
  const L = s.legend;
  document.getElementById("legend").innerHTML = '<table><tr><th>Stack</th><th></th></tr>' + L.stacks.map((x) => '<tr><td>' + x.index + '</td><td>' + esc(x.label) + (x.unavailable ? ' (not run: ' + esc(x.unavailable) + ')' : '') + '</td></tr>').join('') + '</table><p></p><table><tr><th>Look</th><th></th></tr>' + L.looks.map((x) => '<tr><td>' + x.index + '</td><td>' + esc(x.id) + '</td></tr>').join('') + '</table>';
  document.getElementById("people").innerHTML = s.people.map((p) => '<h2>Person ' + p.index + '</h2><div class="row"><figure>' + img(p.selfie, 'Selfie') + '<figcaption>Selfie. Drawn as ' + esc(p.body) + '.</figcaption></figure></div>').join('');
  const groups = new Map();
  for (const r of s.results) {
    const k = r.person + '/' + r.look + '/' + r.scene;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  document.getElementById("results").innerHTML = [...groups.entries()].map(([k, rs]) => {
    const [p, l, sc] = k.split('/');
    return '<h2>Person ' + p + ', look ' + l + ' (' + esc(L.looks.find((x) => String(x.index) === l)?.id ?? '') + '), ' + esc(L.scenes[sc]) + '</h2><div class="row">' + rs.map((r) => {
      const st = L.stacks.find((x) => x.index === r.stack);
      const w = r.row;
      const words = r.error ? '<span class="bad">Failed: ' + esc(r.error) + '</span>' : 'Face ' + Math.round(w.face_selfie) + ' (avatar ' + Math.round(w.face_avatar) + ')<br>Garments ' + pct(w.garments_right) + ', scene <span class="' + (w.scene_right ? 'ok">right' : 'bad">wrong') + '</span><br>' + w.tryon_seconds.toFixed(1) + ' s, $' + w.tryon_cost_usd.toFixed(3);
      return '<figure>' + img(r.picture, st.label) + '<figcaption><b>' + r.stack + '. ' + esc(st.label) + '</b><br>' + words + '</figcaption></figure>';
    }).join('') + '</div>';
  }).join('');
  if (s.status.startsWith("Running")) setTimeout(draw, 4000);
}
draw();
</script></body></html>`;

/* ------------------------------------------------------------ the command */

function args(argv) {
  const out = { folder: null, real: false, maxUsd: null, looks: null, stacks: null, resolution: "1K", csv: null, port: 4300 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--real") out.real = true;
    else if (a === "--max-spend") out.maxUsd = Number(argv[(i += 1)]);
    else if (a === "--looks") out.looks = String(argv[(i += 1)] ?? "").split(",").filter(Boolean);
    else if (a === "--stacks") out.stacks = String(argv[(i += 1)] ?? "").split(",").filter(Boolean);
    else if (a === "--resolution") out.resolution = String(argv[(i += 1)]).toUpperCase();
    else if (a === "--csv") out.csv = argv[(i += 1)];
    else if (a === "--port") out.port = Number(argv[(i += 1)]);
    else if (!a.startsWith("--") && !out.folder) out.folder = a;
    else throw new Error(`don't know ${a}`);
  }
  return out;
}

async function main() {
  const a = args(process.argv.slice(2));
  if (!a.folder) throw new Error("give the selfie folder: node scripts/eval-ai-engine.mjs <folder> [--real --max-spend <usd>]");
  if (!["1K", "2K"].includes(a.resolution)) throw new Error("--resolution is 1K or 2K");
  const real = a.real && engineMode() === "real";
  if (a.real && !real) throw new Error("--real needs AI_ENGINE=real, ALLOW_BILLABLE_IMAGES=true and the providers' keys");
  if (real && !(a.maxUsd > 0)) throw new Error("--real needs --max-spend, the most this run may spend in USD");

  const stacks = stacksFor(a.stacks);
  const looks = looksFor(a.looks);
  const people = await readSelfies(a.folder);
  // The product dresses with cut-outs; they are read from the garment store when this run can reach it.
  let store = null;
  if (real) {
    const [{ db }, { storage }, gs] = await Promise.all([import("../server/db.mjs"), import("../server/storage.mjs"), import("../server/engine/garment-store.mjs")]);
    if (db() && storage()) store = gs.createGarmentStore({ objects: storage(), rows: gs.pgGarmentRows(db()) });
  }
  const from = await withPictures(looks, { store });

  let standin = null;
  let env = process.env;
  if (!real) {
    const { createStandin } = await import("./tryon-standin.mjs");
    standin = createStandin({ mode: "pass" });
    await new Promise((r) => standin.server.listen(0, "127.0.0.1", r));
    env = { ...process.env, AI_ENGINE: "standin", AI_ENGINE_STANDIN_URL: `http://127.0.0.1:${standin.server.address().port}` };
  }
  const maxUsd = real ? a.maxUsd : a.maxUsd > 0 ? a.maxUsd : Infinity;

  // The legend: printed here and shown on the page, never in the CSV.
  const legend = {
    stacks: stacks.map((s) => ({ index: s.index, id: s.id, label: s.label, unavailable: s.unavailable ?? null })),
    looks: looks.map((l) => ({ index: l.index, id: l.id })),
    scenes: SCENES.map((s) => s.label),
  };
  const plan = planRun({ people, looks, stacks, resolution: a.resolution });
  console.log(real ? "REAL PROVIDERS: this run is paid." : "Dry run on the stand-in: nothing leaves this machine and nothing is paid.");
  console.log(`\n${people.length} selfies (people 0 to ${people.length - 1}), ${looks.length} looks, ${SCENES.length} scenes, venue at ${a.resolution}.`);
  console.log("People (index: file, drawn as):");
  for (const p of people) console.log(`  ${p.index}: ${p.file}, ${p.body.build.id}, ${p.body.stature.id}`);
  console.log("Stacks:");
  for (const s of legend.stacks) {
    const ps = plan.perStack.find((x) => x.stack.id === s.id);
    console.log(`  ${s.index}: ${s.label}${s.unavailable ? `: not run, ${s.unavailable}` : `: ${ps.results} results, about $${ps.usd.toFixed(2)}`}`);
  }
  console.log("Looks:", legend.looks.map((l) => `${l.index} ${l.id}`).join(", "));
  console.log(`Pieces: ${from.cutouts} ready cut-outs, ${from.crops} crops of the library photographs${from.crops && real ? " (run scripts/garments.mjs library first to dress with cut-outs, as the product does)" : ""}.`);
  console.log(`\nEstimate: ${plan.results} results, about $${plan.listUsd.toFixed(2)} at list prices (up to $${plan.holdUsd.toFixed(2)} with the engine's 25% headroom).`);
  console.log(real ? `Spend limit: $${maxUsd}. No call starts that could pass it${plan.holdUsd > maxUsd ? "; this plan doesn't fit, so it will stop part way" : ""}.` : "Nothing is paid on the stand-in.");

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`\nThese selfies are from people who agreed to this test. Type yes to ${real ? "spend up to $" + maxUsd : "start the dry run"}: `)).trim();
  rl.close();
  if (answer !== "yes") {
    console.log("Nothing was sent.");
    standin?.server.close();
    return;
  }

  const csv = resolve(a.csv ?? `eval-ai-engine-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}.csv`);
  writeFileSync(csv, CSV_COLUMNS.join(",") + "\n", { flag: "wx" });

  const page = reviewServer({ legend });
  for (const p of people) page.addPerson(p);
  await new Promise((r, j) => page.server.once("error", j).listen(a.port, "127.0.0.1", r));
  console.log(`\nReview page: http://127.0.0.1:${a.port}/${page.token}/  (pictures in memory only; gone when this stops)`);
  console.log(`Numbers: ${csv}\n`);

  const abort = new AbortController();
  let stopping = false;
  process.on("SIGINT", () => {
    if (stopping) process.exit(130);
    stopping = true;
    console.log("\nStopping after the call in progress. Ctrl+C again to quit now.");
    abort.abort();
  });

  const started = Date.now();
  page.done("Running…");
  const out = await runEval({
    people,
    looks,
    stacks,
    adapters: createAdapters({ env }),
    maxUsd,
    resolution: a.resolution,
    signal: abort.signal,
    onRow: (row) => appendFileSync(csv, csvLine(row) + "\n"),
    onResult: (entry) => page.addResult(entry),
  });
  standin?.server.close();
  if (store) (await import("../server/db.mjs")).closeDb?.();
  const summary = `${out.rows} of ${plan.results} results in ${Math.round((Date.now() - started) / 1000)} s; $${out.spentUsd.toFixed(4)} ${real ? "spent" : "(stand-in, nothing paid)"}${abort.signal.aborted ? "; stopped by you" : out.stopped ? "; stopped at the spend limit" : ""}.`;
  page.done(`Finished: ${summary}`);
  console.log(`\n${summary}\nThe review page stays up until you press Ctrl+C; the pictures go with it.`);
  if (stopping) process.exit(0);
  process.removeAllListeners("SIGINT");
  process.on("SIGINT", () => {
    page.server.close();
    process.exit(0);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e?.code ? `${e.code}: ${e.message}` : e?.message ?? e);
    process.exit(1);
  });
}
