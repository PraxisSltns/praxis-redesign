/**
 * Makes the background plates for the scene step: two empty scenes (no people) for every scene the catalogue
 * allows, each occasion's venues at each of its times (server/providers/scene.mjs, allScenes), drawn by Nano
 * Banana 2.1 at 3:4 from the scene spec alone. They are not customers' pictures.
 *
 *   node scripts/scene-plates.mjs                        a dry run against an in-process stand-in: nothing
 *                                                        leaves the machine and nothing is paid
 *   AI_ENGINE=real ALLOW_BILLABLE_IMAGES=true \
 *   node --env-file=.env scripts/scene-plates.mjs --real --max-spend 5
 *                                                        the real thing: prints the number of plates and the
 *                                                        estimate, waits for "yes", stops before a call that
 *                                                        could pass --max-spend
 *   --only WEDDING-BEACH-NIGHT,DINNER-ROOFTOP-SUNSET     just these scenes (to redo the ones that came out wrong)
 *   --review                                             no drawing: the review page for the approved plates
 *   --port 4310                                          the review page's port (loopback only)
 *
 * The plates drawn are kept in memory and shown on a review page (a grid by occasion, venue and time). Only
 * a plate approved there is written, as server/engine/plates/<OCCASION>-<VENUE>-<TIME>-<1|2>.jpg: the static
 * asset the try-on's scene step uses. Unapproving one deletes that file.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline/promises";
import { createAdapters } from "../server/engine/adapters.mjs";
import { CAPABILITIES, SCENES, engineMode, estimateUsd, listPriceUsd } from "../server/engine/config.mjs";
import { platePrompt } from "../server/engine/pipelines.mjs";
import { allScenes } from "../server/providers/scene.mjs";
import { sniff } from "../server/engine/http.mjs";
import { createStandin } from "./tryon-standin.mjs";

const PER_SCENE = SCENES.platesPerScene;

/** The scenes to draw (all, or `only` by key) and what they would cost at list price. */
export function planPlates({ only = null } = {}) {
  const all = allScenes();
  const unknown = only ? only.filter((k) => !all.some((s) => s.key === k)) : [];
  if (unknown.length) throw new Error(`not a scene the catalogue allows: ${unknown.join(", ")}`);
  const scenes = only ? all.filter((s) => only.includes(s.key)) : all;
  const perScene = listPriceUsd("drawPlate", { count: PER_SCENE });
  return { scenes, plates: scenes.length * PER_SCENE, perPlateUsd: perScene / PER_SCENE, estimateUsd: Math.round(scenes.length * perScene * 10000) / 10000 };
}

/**
 * Draws the plates, scene by scene, handing each picture to `onPlate(scene, index, bytes)`. Stops before a
 * call whose hold could pass `maxUsd`, and after an error that isn't worth another call.
 */
export async function makePlates({ adapters, scenes, maxUsd = Infinity, onPlate = () => {}, log = console.log }) {
  const hold = estimateUsd("drawPlate", { count: PER_SCENE });
  let spent = 0;
  let made = 0;
  for (const scene of scenes) {
    if (spent + hold > maxUsd) {
      log(`stopped before ${scene.key}: $${spent.toFixed(4)} spent, the next could pass the $${maxUsd} limit`);
      break;
    }
    try {
      const r = await adapters.drawPlate({ prompt: platePrompt(scene), count: PER_SCENE }, { timeoutMs: CAPABILITIES.drawPlate.timeoutMs });
      spent += Number(r.costUsd) || hold;
      r.output.slice(0, PER_SCENE).forEach((bytes, i) => onPlate(scene, i, bytes));
      made += Math.min(PER_SCENE, r.output.length);
      log(`${scene.key} ${r.output.length} plates $${(Number(r.costUsd) || hold).toFixed(4)}`);
    } catch (e) {
      spent += Number(e?.costUsd) || 0;
      log(`${scene.key} failed: ${e?.code ?? "error"} ${e?.reason ?? ""}`);
      if (!e?.retryable) break;
    }
  }
  return { made, spentUsd: Math.round(spent * 10000) / 10000 };
}

const NAME = /^([A-Z]+-[A-Z]+-[A-Z]+)-([12])\.jpg$/;

/**
 * The review page: loopback only, behind a random path. Plates drawn this run are served from memory; the
 * approved ones from `dir`. Approving writes the plate to `dir`; unapproving deletes it there.
 */
export function plateServer({ dir = SCENES.platesDir, scenes = allScenes() } = {}) {
  const token = randomBytes(12).toString("hex");
  const drawn = new Map(); // `${key}-${n}` → bytes, this run only
  let status = "drawing";
  const approved = () => {
    try {
      return new Set(readdirSync(dir).filter((f) => NAME.test(f)).map((f) => f.replace(/\.jpg$/, "")));
    } catch {
      return new Set();
    }
  };
  const server = createServer((req, res) => {
    const path = (req.url ?? "").split("?")[0];
    const head = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };
    if (!path.startsWith(`/${token}/`)) return res.writeHead(404, head).end();
    const rest = path.slice(token.length + 2);
    if (req.method === "GET" && rest === "") return res.writeHead(200, { ...head, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'self'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'" }).end(PAGE);
    if (req.method === "GET" && rest === "state.json") {
      const ok = approved();
      const list = scenes.map((s) => ({ key: s.key, occasion: s.occasion, venue: s.venue, time: s.timeLabel, slots: Array.from({ length: PER_SCENE }, (_, i) => ({ drawn: drawn.has(`${s.key}-${i + 1}`), approved: ok.has(`${s.key}-${i + 1}`) })) }));
      return res.writeHead(200, { ...head, "Content-Type": "application/json" }).end(JSON.stringify({ status, scenes: list }));
    }
    const m = /^(drawn|approved|approve|unapprove)\/([A-Z]+-[A-Z]+-[A-Z]+-[12])$/.exec(rest);
    if (!m || !scenes.some((s) => m[2].startsWith(`${s.key}-`) && m[2].length === s.key.length + 2)) return res.writeHead(404, head).end();
    const [, what, id] = m;
    const file = new URL(`${id}.jpg`, dir);
    if (req.method === "GET" && what === "drawn" && drawn.has(id)) return res.writeHead(200, { ...head, "Content-Type": "image/jpeg" }).end(drawn.get(id));
    if (req.method === "GET" && what === "approved") {
      try {
        return res.writeHead(200, { ...head, "Content-Type": "image/jpeg" }).end(readFileSync(file));
      } catch {
        return res.writeHead(404, head).end();
      }
    }
    // Changes only from this page itself.
    if (req.method === "POST" && req.headers.origin === `http://${req.headers.host}`) {
      if (what === "approve" && drawn.has(id)) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, drawn.get(id));
        return res.writeHead(204, head).end();
      }
      if (what === "unapprove") {
        try {
          unlinkSync(file);
        } catch {
          /* already gone */
        }
        return res.writeHead(204, head).end();
      }
    }
    return res.writeHead(404, head).end();
  });
  return {
    server,
    token,
    add(scene, index, bytes) {
      if (sniff(bytes) !== "image/jpeg") return;
      drawn.set(`${scene.key}-${index + 1}`, bytes);
    },
    done(text) {
      status = text;
    },
  };
}

const PAGE = `<!DOCTYPE html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Scene plates</title>
<style>
body{font:14px/1.45 system-ui,sans-serif;margin:24px;color:#222;background:#faf8f5}
h1{font-size:20px;margin:0 0 4px}h2{font-size:17px;margin:32px 0 4px}h3{font-size:14px;margin:16px 0 6px}
.muted{color:#666}.row{display:flex;gap:16px;flex-wrap:wrap}
.scene{background:#fff;border:1px solid #e4ded6;border-radius:6px;padding:10px}
.plates{display:flex;gap:8px}figure{margin:0;width:180px}
figure img,.empty{width:180px;aspect-ratio:3/4;object-fit:cover;border-radius:4px;display:block;background:#eee}
.empty{display:flex;align-items:center;justify-content:center;color:#999;font-size:12px}
figcaption{font-size:12px;margin-top:4px;display:flex;gap:6px;align-items:center;flex-wrap:wrap}
button{min-height:44px;padding:0 12px;border:1px solid #bbb;border-radius:4px;background:#fff;cursor:pointer;font:inherit}
.ok{color:#176;font-weight:600}
</style></head><body>
<h1>Scene plates</h1><p class="muted" id="status"></p>
<p class="muted">Two plates a scene. Approve writes the plate to server/engine/plates/; unapprove deletes it. A new plate shows beside the approved one until you approve it.</p>
<div id="out"></div>
<script>
const base = location.pathname;
async function act(what, id){ await fetch(base + what + "/" + id, { method: "POST" }); load(); }
function img(src, alt){ const i = document.createElement("img"); i.src = src; i.alt = alt; i.loading = "lazy"; return i; }
async function load(){
  const s = await (await fetch(base + "state.json")).json();
  document.getElementById("status").textContent = s.status;
  const out = document.getElementById("out"); out.textContent = "";
  const by = {};
  for (const sc of s.scenes) (by[sc.occasion] ??= []).push(sc);
  for (const [occ, list] of Object.entries(by)) {
    const h = document.createElement("h2"); h.textContent = occ; out.append(h);
    const venues = {};
    for (const sc of list) (venues[sc.venue] ??= []).push(sc);
    for (const [venue, times] of Object.entries(venues)) {
      const h3 = document.createElement("h3"); h3.textContent = venue; out.append(h3);
      const row = document.createElement("div"); row.className = "row"; out.append(row);
      for (const sc of times) {
        const box = document.createElement("div"); box.className = "scene";
        const t = document.createElement("div"); t.textContent = sc.time; t.style.fontWeight = "600"; box.append(t);
        const plates = document.createElement("div"); plates.className = "plates"; box.append(plates);
        sc.slots.forEach((slot, i) => {
          const id = sc.key + "-" + (i + 1);
          const f = document.createElement("figure");
          if (slot.drawn) f.append(img(base + "drawn/" + id + "?" + Date.now(), "New plate " + (i + 1)));
          else if (slot.approved) f.append(img(base + "approved/" + id + "?" + Date.now(), "Approved plate " + (i + 1)));
          else { const e = document.createElement("div"); e.className = "empty"; e.textContent = "No plate " + (i + 1); f.append(e); }
          const c = document.createElement("figcaption");
          if (slot.approved) { const k = document.createElement("span"); k.className = "ok"; k.textContent = "Approved"; c.append(k); }
          if (slot.drawn) { const b = document.createElement("button"); b.textContent = slot.approved ? "Replace" : "Approve"; b.onclick = () => act("approve", id); c.append(b); }
          if (slot.approved) { const b = document.createElement("button"); b.textContent = "Unapprove"; b.onclick = () => act("unapprove", id); c.append(b); }
          f.append(c); plates.append(f);
        });
        row.append(box);
      }
    }
  }
}
load(); setInterval(() => { if (!document.hidden) load(); }, 5000);
</script></body></html>`;

function args(argv) {
  const out = { real: false, maxSpend: 0, only: null, review: false, port: 4310 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--real") out.real = true;
    else if (argv[i] === "--max-spend") out.maxSpend = Number(argv[(i += 1)]);
    else if (argv[i] === "--only") out.only = String(argv[(i += 1)] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (argv[i] === "--review") out.review = true;
    else if (argv[i] === "--port") out.port = Number(argv[(i += 1)]);
  }
  return out;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const a = args(process.argv.slice(2));
  const plan = planPlates({ only: a.only });
  const page = plateServer();
  await new Promise((r) => page.server.listen(a.port, "127.0.0.1", r));
  const url = `http://127.0.0.1:${page.server.address().port}/${page.token}/`;
  if (a.review) {
    page.done("Review only: the approved plates. Nothing is drawn.");
    console.log(`review page: ${url}  (Ctrl-C to stop)`);
  } else {
    const real = a.real && engineMode() === "real";
    if (a.real && !real) throw new Error("--real needs AI_ENGINE=real (and ALLOW_BILLABLE_IMAGES=true and FAL_KEY)");
    if (real && !(a.maxSpend > 0)) throw new Error("--real needs --max-spend, the most this run may spend");
    console.log(`${plan.scenes.length} scenes × ${PER_SCENE} = ${plan.plates} plates at about $${plan.perPlateUsd.toFixed(2)} each: about $${plan.estimateUsd.toFixed(2)}${real ? `, stopping at $${a.maxSpend}` : " (stand-in: nothing is paid)"}`);
    if (real) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      const answer = (await rl.question('Type "yes" to draw them: ')).trim().toLowerCase();
      rl.close();
      if (answer !== "yes") {
        console.log("Nothing drawn, nothing spent.");
        page.server.close();
        process.exit(0);
      }
    }
    let standin = null;
    let env = process.env;
    if (!real) {
      standin = createStandin({ mode: "pass" });
      await new Promise((r) => standin.server.listen(0, "127.0.0.1", r));
      env = { ...process.env, AI_ENGINE: "standin", AI_ENGINE_STANDIN_URL: `http://127.0.0.1:${standin.server.address().port}` };
    }
    console.log(`review page: ${url}`);
    const out = await makePlates({ adapters: createAdapters({ env }), scenes: plan.scenes, maxUsd: real ? a.maxSpend : Infinity, onPlate: page.add });
    standin?.server.close();
    page.done(`${out.made} plates drawn, $${out.spentUsd} ${real ? "spent" : "(stand-in, nothing paid)"}. They are in memory only: approve the good ones before stopping.`);
    console.log(`${out.made} of ${plan.plates} drawn, $${out.spentUsd} ${real ? "spent" : "(stand-in)"}. Approve on the review page, then Ctrl-C.`);
  }
}
