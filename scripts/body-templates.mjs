/**
 * Makes the body templates once: one standing man for every build and height band (src/shared/body.mjs,
 * 5 builds × 4 bands = 20), plain studio, 9:16, head to shoes. The avatar job hands the right one to Nano
 * Banana as the body shape to follow (server/engine/pipelines.mjs, templateFor). They are not customers:
 * they are drawn from words alone.
 *
 *   node scripts/body-templates.mjs                      a dry run against an in-process stand-in: nothing
 *                                                        leaves the machine, nothing is paid, nothing written
 *   AI_ENGINE=real ALLOW_BILLABLE_IMAGES=true \
 *   node --env-file=.env scripts/body-templates.mjs --real --max-usd 1.00
 *                                                        the real thing (fal, google/nano-banana-2.1), only
 *                                                        with a spend limit; it stops before a call that
 *                                                        could pass it. Writes to server/engine/templates/review/
 *   --only average-tall,slim-short                       just these (to redo the ones that came out wrong)
 *
 * After review, move the good ones from review/ to server/engine/templates/ (the names are already right)
 * and delete review/. Nothing here is a customer picture.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { BUILDS, STATURES } from "../src/shared/body.mjs";
import { createAdapters } from "../server/engine/adapters.mjs";
import { CAPABILITIES, engineMode, estimateUsd } from "../server/engine/config.mjs";
import { templateName } from "../server/engine/pipelines.mjs";
import { createStandin } from "./tryon-standin.mjs";

/** The words for one template: the build and height, and nothing that could look like a real person. */
export function templatePrompt(build, stature) {
  return [
    "A full-length studio photograph of one adult man, for use as a body-shape reference.",
    `His body: ${build.words}, ${stature.words}, in natural proportion.`,
    "Pose: standing straight and facing the camera, arms relaxed and held a little away from his sides, feet slightly apart, weight even.",
    "He wears a plain fitted white crew neck t-shirt, untucked, plain fitted light grey straight trousers, full length, and plain white leather trainers. No jacket, no logos, no accessories, no glasses.",
    "His face is plain and neutral, short dark hair, clean shaven, looking at the camera: an ordinary, generic face, not anyone in particular.",
    "Plain warm beige studio wall and floor, soft even light, a gentle shadow at his feet.",
    "Framing: portrait 9:16, the whole man from the top of his head to the soles of his shoes, centred, with clear space above his head and below his shoes. Nothing cropped.",
    "A real photograph: natural proportions and hands, sharp focus, no text, no logos, no watermark, no other people, no props.",
  ].join("\n");
}

export const TEMPLATE_SET = BUILDS.flatMap((build) => STATURES.map((stature) => ({ build, stature, name: templateName(build.id, stature.id) })));

function args(argv) {
  const out = { real: false, maxUsd: 0, only: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--real") out.real = true;
    else if (argv[i] === "--max-usd") out.maxUsd = Number(argv[(i += 1)]);
    else if (argv[i] === "--only") out.only = String(argv[(i += 1)] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  }
  return out;
}

/** Makes the set (or `only` some of it). `write(name, bytes)` keeps each one; the dry run keeps nothing. */
export async function makeTemplates({ adapters, maxUsd = Infinity, only = null, write = () => {}, log = console.log }) {
  const wanted = only ? TEMPLATE_SET.filter((t) => only.includes(t.name.replace(/\.jpg$/, ""))) : TEMPLATE_SET;
  const hold = estimateUsd("drawTemplate");
  let spent = 0;
  const made = [];
  for (const t of wanted) {
    if (spent + hold > maxUsd) {
      log(`stopped before ${t.name}: $${spent.toFixed(4)} spent, the next could pass the $${maxUsd} limit`);
      break;
    }
    try {
      const r = await adapters.drawTemplate({ prompt: templatePrompt(t.build, t.stature) }, { timeoutMs: CAPABILITIES.drawTemplate.timeoutMs });
      spent += Number(r.costUsd) || hold;
      write(t.name, r.output);
      made.push(t.name);
      log(`${t.name} $${(Number(r.costUsd) || hold).toFixed(4)}`);
    } catch (e) {
      spent += Number(e?.costUsd) || 0;
      log(`${t.name} failed: ${e?.code ?? "error"} ${e?.reason ?? ""}`);
      if (!e?.retryable) break;
    }
  }
  return { made, spentUsd: Math.round(spent * 10000) / 10000, wanted: wanted.length };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const a = args(process.argv.slice(2));
  const real = a.real && engineMode() === "real";
  if (a.real && !real) throw new Error("--real needs AI_ENGINE=real (and ALLOW_BILLABLE_IMAGES=true and FAL_KEY)");
  if (real && !(a.maxUsd > 0)) throw new Error("--real needs --max-usd, the most this run may spend");
  let standin = null;
  let env = process.env;
  if (!real) {
    standin = createStandin({ mode: "pass" });
    await new Promise((r) => standin.server.listen(0, "127.0.0.1", r));
    env = { ...process.env, AI_ENGINE: "standin", AI_ENGINE_STANDIN_URL: `http://127.0.0.1:${standin.server.address().port}` };
  }
  const dir = new URL("../server/engine/templates/review/", import.meta.url);
  const write = real
    ? (name, bytes) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(new URL(name, dir), bytes);
      }
    : () => {};
  console.log(real ? `real: up to $${a.maxUsd}, into server/engine/templates/review/` : "dry run against the stand-in: nothing is sent, paid or written");
  const out = await makeTemplates({ adapters: createAdapters({ env }), maxUsd: real ? a.maxUsd : Infinity, only: a.only, write });
  console.log(`${out.made.length} of ${out.wanted} made, $${out.spentUsd} ${real ? "spent" : "(stand-in, nothing paid)"}`);
  standin?.server.close();
}
