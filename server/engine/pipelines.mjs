/**
 * The two jobs (docs/ai-engine.md), as stages for the runner (runner.mjs). Each stage says what the page
 * shows while it runs, the most it can cost, and what it does through the adapters. Its own pictures go
 * into the job's outputs, in memory only.
 *
 * avatar   check     Gemini: one adult's clear face, a suitable photo (the adult check is strict)
 *          describe  server code and MediaPipe Pose: the build and height band (worked out from his height
 *                    and weight before the job was made; the build he picked wins) pick a body template;
 *                    Pose says whether his photo is already full length
 *          draw      Nano Banana 2.1: four full-length candidates at 9:16 from his photo and the template.
 *                    A full-length photo isn't drawn: it is the one candidate.
 *          score     MediaPipe Pose (one person, head to shoes), the face match (YuNet and SFace) on a face crop taken at full
 *                    resolution against his photo, Gemini (plain clothes, no glitches). The best two that
 *                    pass go to him. None pass: draw once more (bad luck), then ask for a new photo.
 *          (he picks)  the job ends with the candidates; POST /api/avatar/approve stores the one he picks
 *                    (avatar-store.mjs) and drops the job, his photo and the other drawings with it.
 *
 * tryon    trousers  FASHN v1.6 on fal, bottoms, mode quality
 *          inner     FASHN v1.6, tops: the shirt under a jacket, when it is ready, before the jacket
 *          top       FASHN v1.6, tops: the outermost top
 *          shoes     FASHN Try-On Max, fast, 1k (skipped with SHOES_IN_SCENE=true: the venue step draws them)
 *          venue     the scene he chose (occasion, venue, time; server/providers/scene.mjs): Nano Banana 2.1
 *                    edit puts him into an approved background plate, 1K on phones and 2K on desktop; with
 *                    SCENE_ENGINE=iclight, he is cut out, stood on the plate and relit by IC-Light v2
 *          check     the face match (his face against the approved avatar) and Gemini (each piece against its
 *                    photo; the time of day, the venue, one person, clothes unchanged by the scene, feet on
 *                    the ground, matching light, no text or logos). A piece that missed reruns its own pass,
 *                    once; a scene that missed is tried with the other plate, then the other engine, then
 *                    the job stops with scene_not_made.
 *
 * It dresses his approved avatar (avatar-store.mjs) in the pieces' cut-outs (garment-store.mjs): only pieces
 * the garment pipeline made ready, by id. The pictures between passes stay in the job, in memory. The words
 * sent to the image model are fixed here or come from known ids (scene.mjs, src/shared/body.mjs): nothing
 * typed in the browser reaches a prompt.
 */
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { readBody } from "../../src/shared/body.mjs";
import { referencePiece, referencePiecesFor } from "../../src/shared/references.mjs";
import { JOBS, SCENES, SCENE_PROMPTS, estimateUsd } from "./config.mjs";
import { EngineError } from "./errors.mjs";
import { NO_OTHER_PEOPLE, NO_PEOPLE, SceneError, sceneFor } from "../providers/scene.mjs";
import { garmentPipeline } from "./garments.mjs";

/* ------------------------------------------------------------ words */

/** The prompt that draws him full length, plainly dressed, from his photo. */
export function avatarPrompt(body, { template = false } = {}) {
  return [
    "Image 1 is a photo of a man. Make one full-length studio photograph of this same man.",
    "Keep his face exactly as in image 1: the same face shape and features, skin tone, eyes, brows, nose, mouth, hair, facial hair and age, and glasses only if he wears them. Do not beautify, slim or change his face.",
    ...(template ? ["Image 2 shows the body shape and proportions to follow: use only its shape, never its face or clothes."] : []),
    `His body: ${body.build.words}, ${body.stature.words}, in natural proportion to his head and face.`,
    "Pose: standing straight and facing the camera, arms relaxed and held a little away from his sides, feet slightly apart.",
    "He wears a plain fitted white crew neck t-shirt, untucked, plain fitted light grey straight trousers, full length, and plain white leather trainers. No jacket, no logos, no accessories.",
    "Plain warm beige studio wall and floor, soft even light, a gentle shadow at his feet.",
    "Framing: portrait 9:16, the whole man from the top of his head to the soles of his shoes, centred, with clear space above his head and below his shoes. Nothing cropped.",
    "A real photograph: natural proportions and hands, sharp focus, no text, no logos, no watermark, no other people, no props.",
  ].join("\n");
}

/* ------------------------------------------------------------ scenes */

/** A scene template (SCENE_PROMPTS in config.mjs) filled from the scene spec; empty lines dropped. */
export function fillScene(lines, spec, extra = {}) {
  const values = { ...spec, noOtherPeople: NO_OTHER_PEOPLE, noPeople: NO_PEOPLE, ...extra };
  return (Array.isArray(lines) ? lines : [lines])
    .map((line) => line.replace(/\{(\w+)\}/g, (_, k) => String(values[k] ?? "")).trim())
    .filter(Boolean)
    .join("\n");
}

/** An empty background plate for a scene (scripts/scene-plates.mjs). */
export const platePrompt = (spec) => fillScene(SCENE_PROMPTS.plate, spec);

/**
 * The scene step's prompt for Nano Banana 2.1: image 1 the dressed man, image 2 the plate (when there is one),
 * then his shoes when the scene draws them.
 */
export function scenePrompt(spec, { plate = true, shoes = false } = {}) {
  const shoesLine = shoes ? SCENE_PROMPTS.shoes.replace("{n}", plate ? "3" : "2") : "";
  return fillScene(plate ? SCENE_PROMPTS.place : SCENE_PROMPTS.placeWords, spec, { shoes: shoesLine });
}

/** IC-Light v2: he already stands on the plate; the light is what changes. */
export const relightPrompt = (spec) => fillScene(SCENE_PROMPTS.relight, spec);

const plateFiles = new Map();
/** An approved plate from disk (<key>-<1|2>.jpg in SCENES.platesDir), or null when there isn't one yet. */
export function diskPlate(key, index, dir = SCENES.platesDir) {
  const name = `${key}-${index + 1}.jpg`;
  const at = `${dir}${name}`;
  if (!plateFiles.has(at)) {
    let bytes = null;
    try {
      bytes = readFileSync(new URL(name, dir));
    } catch {
      bytes = null;
    }
    plateFiles.set(at, bytes);
  }
  return plateFiles.get(at);
}

/**
 * His cut-out stood on the plate for IC-Light: scaled to SCENES.standHeight of the plate's height, centred,
 * feet at SCENES.feetAt, with a soft contact shadow under them. In memory only.
 */
export async function standOnPlate(cutout, plate, { standHeight = SCENES.standHeight, feetAt = SCENES.feetAt } = {}) {
  const bg = await sharp(plate).rotate().metadata();
  const W = bg.autoOrient?.width ?? bg.width;
  const H = bg.autoOrient?.height ?? bg.height;
  const him = await sharp(cutout).trim().resize({ height: Math.round(H * standHeight) }).png().toBuffer();
  const { width: w, height: h } = await sharp(him).metadata();
  const left = Math.round((W - w) / 2);
  const top = Math.max(0, Math.round(H * feetAt - h));
  const sw = Math.round(w * 0.9);
  const sh = Math.max(8, Math.round(h * 0.035));
  const shadow = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${sw}" height="${sh * 3}"><defs><filter id="b"><feGaussianBlur stdDeviation="${Math.max(2, sh / 2)}"/></filter></defs><ellipse cx="${sw / 2}" cy="${sh * 1.5}" rx="${sw / 2.4}" ry="${sh / 1.6}" fill="black" fill-opacity="0.45" filter="url(#b)"/></svg>`);
  return sharp(plate)
    .rotate()
    .composite([
      { input: shadow, left: Math.round((W - sw) / 2), top: Math.min(H - sh * 3, Math.round(top + h - sh * 1.5)) },
      { input: him, left, top },
    ])
    .jpeg({ quality: 92 })
    .toBuffer();
}

/**
 * The scene's tries (SCENES.tries): the first plate with his first engine, the other plate, then the other
 * engine. A try is left out when it can't be made: IC-Light needs a plate, and can't draw his shoes.
 * Answers { plate: index or null (words alone), engine } or null.
 */
export function sceneTry(input, n) {
  const t = SCENES.tries[n];
  if (!t) return null;
  const [plateAt, step] = t;
  const order = input.sceneEngine === "iclight" ? ["iclight", "nanobanana"] : ["nanobanana", "iclight"];
  const engine = order[step];
  const plates = input.plates ?? [];
  const plate = plates[plateAt] ? plateAt : plates.findIndex(Boolean) >= 0 ? plates.findIndex(Boolean) : null;
  if (engine === "iclight" && (plate === null || (input.shoes && input.shoesInScene))) return null;
  return { plate, engine };
}

/** The next try that can be made after try n, or null when none is left. */
export function nextSceneTry(input, n) {
  for (let k = n + 1; k < SCENES.tries.length; k += 1) if (sceneTry(input, k)) return k;
  return null;
}

/* The options to test against the picks (scripts/eval-ai-engine.mjs): their prompts, here with the others. */

/** FASHN Model Create: the same full-length man as avatarPrompt, his face from the face reference. */
export function modelCreatePrompt(body) {
  return [
    "A full-length studio photograph of one man, from the top of his head to his shoes, standing straight and facing the camera, arms relaxed a little away from his sides, feet slightly apart.",
    `His body: ${body.build.words}, ${body.stature.words}, in natural proportion to his head and face.`,
    "He wears a plain fitted white crew neck t-shirt, untucked, plain fitted light grey straight trousers, full length, and plain white leather trainers. No jacket, no logos, no accessories.",
    "Plain warm beige studio wall and floor, soft even light, a gentle shadow at his feet.",
    "Framing: portrait 9:16, the whole man from the top of his head to the soles of his shoes, centred, with clear space above his head and below his shoes. Nothing cropped.",
    "A real photograph: natural proportions and hands, sharp focus, no text, no logos, no watermark, no other people, no props.",
  ].join("\n");
}

const PIECE_NAMES = { bottom: "trousers", inner: "shirt", top: "top", outer: "jacket", shoes: "shoes" };
/** The pieces in the order they are named: [{ role }] where role is bottom, inner, top, outer or shoes. */
const pieceList = (pieces, from) => pieces.map((p, i) => `image ${i + from} the ${PIECE_NAMES[p.role]}`).join(", ");

/** Nano Banana 2.1, every piece in one call: image 1 is him, then each piece. */
export function dressInOnePrompt(pieces) {
  const layered = pieces.some((p) => p.role === "inner");
  return [
    `Image 1 is a full-length photo of a man. Dress this same man in the clothes shown in the other images: ${pieceList(pieces, 2)}.`,
    layered ? "He wears the shirt under the jacket, the jacket open so the shirt shows at the collar and the front." : "",
    "Match each piece exactly: its colour, pattern, material, length and style. Replace everything he wears now.",
    "Keep this same man exactly as he is: the same face, hair, skin tone, body, pose and background. Change nothing else.",
    "No other people, no text, no logos, no watermark.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** FLUX Virtual Try-On: image 2 is one composite of every piece. */
export function fluxTryOnPrompt(pieces) {
  const names = pieces.map((p) => PIECE_NAMES[p.role]);
  return `The person of image 1, keeping exactly his face, body and pose, wearing the garments of image 2: ${names.join(", ")}.${pieces.some((p) => p.role === "inner") ? " The shirt is worn under the open jacket." : ""} A natural front-facing full-length studio shot.`;
}


/** Gemini's part of the score: the clothes and the glitches. Pose judges full length; the face match the face. */
export const BODY_CHECK = {
  question:
    "This should be a full-length photograph of one man in plain clothes on a plain background. Answer: plainClothes (he wears only a plain t-shirt or top and plain trousers, with no jacket, no logos and no print), plausibleAnatomy (natural body proportions, two arms, two legs, natural hands and feet), noGlitches (no melted, doubled or missing parts, no garbled text, no warped background, nothing that looks generated by mistake).",
  schema: {
    type: "OBJECT",
    properties: { plainClothes: { type: "BOOLEAN" }, plausibleAnatomy: { type: "BOOLEAN" }, noGlitches: { type: "BOOLEAN" } },
    required: ["plainClothes", "plausibleAnatomy", "noGlitches"],
  },
};

/* ------------------------------------------------------------ the body templates */

/**
 * The body templates: one standing man for each build and height band (scripts/body-templates.mjs makes
 * them once; they are reviewed, then kept here as static files). A missing one isn't an error: the drawing
 * then follows the words alone.
 */
export const TEMPLATES_DIR = new URL("./templates/", import.meta.url);
export const templateName = (build, stature) => `${build}-${stature}.jpg`;
const templates = new Map();
export function templateFor(build, stature, dir = TEMPLATES_DIR) {
  const name = templateName(build, stature);
  const key = `${dir}${name}`;
  if (!templates.has(key)) {
    let bytes = null;
    try {
      bytes = readFileSync(new URL(name, dir));
    } catch {
      bytes = null;
    }
    templates.set(key, bytes);
  }
  return templates.get(key);
}

/* ------------------------------------------------------------ pose */

const point = (pose, name) => pose?.keypoints?.[name] ?? null;

/**
 * MediaPipe Pose's answer as two yes-or-noes: one person, and that person whole, from the top of the head
 * (worked out from the nose and shoulders) to both feet, inside the picture.
 */
export function poseCheck(answer, cfg = JOBS.avatar) {
  const onePerson = answer?.persons === 1;
  const p = answer?.poses?.[0];
  const seen = (name) => {
    const k = point(p, name);
    return Boolean(k && k.visibility >= cfg.minVisibility && k.y >= cfg.edgeMargin && k.y <= 1 - cfg.edgeMargin && k.x >= 0 && k.x <= 1);
  };
  const foot = (side) => [`${side}_ankle`, `${side}_heel`, `${side}_foot_index`].some(seen);
  const nose = point(p, "nose");
  const shoulders = [point(p, "left_shoulder"), point(p, "right_shoulder")].filter(Boolean);
  const shoulderY = shoulders.length ? shoulders.reduce((sum, k) => sum + k.y, 0) / shoulders.length : null;
  // The top of the head is above the nose by a share of the nose-to-shoulder length (measured: config).
  const headTop = nose && shoulderY !== null ? nose.y - cfg.headTopFactor * (shoulderY - nose.y) : null;
  const head = seen("nose") && headTop !== null && headTop >= cfg.edgeMargin;
  return { onePerson, fullLength: onePerson && head && foot("left") && foot("right") };
}

/**
 * The face, cut from the picture at its full resolution (no shrinking), for the face match: centred on the
 * nose, sized from the ears (or the eyes, or the shoulders). The whole picture when Pose found no face.
 */
export async function faceCrop(picture, answer, cfg = JOBS.avatar) {
  const p = answer?.poses?.[0];
  const nose = point(p, "nose");
  if (!nose || nose.visibility < cfg.minVisibility) return picture;
  const meta = await sharp(picture).rotate().metadata();
  const W = meta.autoOrient?.width ?? meta.width;
  const H = meta.autoOrient?.height ?? meta.height;
  if (!W || !H) return picture;
  const gap = (a, b, by) => {
    const x = point(p, a);
    const y = point(p, b);
    return x && y && x.visibility >= cfg.minVisibility && y.visibility >= cfg.minVisibility ? Math.abs(x.x - y.x) * W * by : 0;
  };
  const faceWidth = gap("left_ear", "right_ear", 1) || gap("left_eye", "right_eye", 2.2) || gap("left_shoulder", "right_shoulder", 0.45);
  if (!faceWidth) return picture;
  const size = Math.round(Math.max(faceWidth * cfg.faceCropScale, cfg.minFaceCropPx));
  if (size >= Math.min(W, H)) return picture;
  const left = Math.round(Math.min(Math.max(nose.x * W - size / 2, 0), W - size));
  const top = Math.round(Math.min(Math.max(nose.y * H - size * 0.55, 0), H - size));
  return sharp(picture).rotate().extract({ left, top, width: size, height: size }).jpeg({ quality: 95 }).toBuffer();
}

/* ------------------------------------------------------------ helpers */

/** The face match's similarity, or 0 when it finds no face to compare (a drawing with a hidden face). */
async function similarity(tools, source, target) {
  try {
    return (await tools.call("compareFaces", { source, target })).similarity;
  } catch (e) {
    if (e?.code === "validation_error") return 0;
    throw e;
  }
}



/* ------------------------------------------------------------ the avatar */

const avatar = {
  startText: "Starting with your photo.",
  doneText: "Pick the drawing that looks most like you.",
  async prepare({ photo, body }) {
    const b = readBody(body);
    if (!Buffer.isBuffer(photo)) throw new EngineError("validation_error", { reason: "the photo is missing", retryable: false });
    if (!b) throw new EngineError("body_missing", { reason: "the build and height are missing", retryable: false });
    return { photo, body: b, buildFrom: body?.buildFrom === "weight" ? "weight" : "picked", count: JOBS.avatar.count };
  },
  stages: [
    {
      name: "check",
      progress: () => "Checking your photo.",
      estimateUsd: () => estimateUsd("judgePhoto"),
      async run(job, tools) {
        const v = await tools.call("judgePhoto", { photo: job.input.photo });
        const scores = { onePerson: Boolean(v?.onePerson), faceVisible: Boolean(v?.faceVisible), adult: v?.adult === true, suitable: Boolean(v?.suitable) };
        if (!scores.adult) throw Object.assign(new EngineError("person_not_allowed", { reason: "not clearly an adult", retryable: false }), { scores });
        if (!scores.onePerson || !scores.faceVisible) throw Object.assign(new EngineError("person_not_found", { reason: "no single clear face", retryable: false }), { scores });
        if (!scores.suitable) throw Object.assign(new EngineError("photo_unsuitable", { reason: "the photo can't be used", retryable: false }), { scores });
        return { value: scores, scores };
      },
    },
    {
      name: "describe",
      progress: () => "Working out the build and height to draw.",
      estimateUsd: () => estimateUsd("detectPose"),
      async run(job, tools) {
        const { body, photo, buildFrom } = job.input;
        const template = templateFor(body.build.id, body.stature.id);
        const pose = poseCheck(await tools.call("detectPose", { image: photo, purpose: "photo" }), tools.settings.avatar ?? JOBS.avatar);
        // More than one person was already refused by the photo check; Pose seeing several here is odd, not fatal.
        const fullLength = pose.onePerson && pose.fullLength;
        return { value: { template, fullLength }, scores: { template: Boolean(template), fullLength, pickedBuild: buildFrom === "picked" } };
      },
    },
    {
      name: "draw",
      progress: () => "Drawing full-length pictures from your photo, with the build and height you gave.",
      estimateUsd: (input) => estimateUsd("drawBodies", { count: input.count }),
      async run(job, tools) {
        const { photo, body, count } = job.input;
        const { template, fullLength } = job.outputs.describe;
        // A full-length photo is already what the drawing would make: it goes on to the same checks.
        if (fullLength) return { value: [photo], scores: { drawn: 0, fullLength: true } };
        const pictures = await tools.call("drawBodies", { selfie: photo, template, prompt: avatarPrompt(body, { template: Boolean(template) }), count });
        if (!Array.isArray(pictures) || !pictures.length) throw new EngineError("provider_error", { reason: "no drawings came back", retryable: true });
        return { value: pictures, scores: { drawn: pictures.length } };
      },
    },
    {
      name: "score",
      progress: (input) => (input.count ? "Checking the drawings against your photo." : "Checking your photo."),
      estimateUsd: (input) => (estimateUsd("detectPose") + estimateUsd("compareFaces") + estimateUsd("judgeImage")) * input.count,
      async run(job, tools) {
        const { photo } = job.input;
        const cfg = tools.settings.avatar ?? JOBS.avatar;
        const min = tools.settings.minSimilarity;
        const fromPhoto = Boolean(job.outputs.describe?.fullLength);
        const ranked = [];
        // Cheapest first: Pose is free, so a cropped or crowded picture costs nothing more.
        for (const picture of job.outputs.draw) {
          const pose = await tools.call("detectPose", { image: picture, purpose: "candidate" });
          const shape = poseCheck(pose, cfg);
          const c = { picture, similarity: 0, onePerson: shape.onePerson, fullLength: shape.fullLength, plain: false, passed: false };
          if (shape.fullLength) {
            c.similarity = await similarity(tools, photo, await faceCrop(picture, pose, cfg));
            if (c.similarity >= min) {
              const v = await tools.call("judgeImage", { images: [picture], question: BODY_CHECK.question, schema: BODY_CHECK.schema });
              c.plain = Boolean(v?.plainClothes && v?.plausibleAnatomy && v?.noGlitches);
              c.passed = c.plain;
            }
          }
          ranked.push(c);
        }
        ranked.sort((a, b) => Number(b.passed) - Number(a.passed) || b.similarity - a.similarity);
        const passed = ranked.filter((c) => c.passed);
        const scores = {
          similarity: ranked.map((c) => Math.round(c.similarity * 10) / 10),
          fullLength: ranked.filter((c) => c.fullLength).length,
          onePerson: ranked.filter((c) => c.onePerson).length,
          plain: ranked.filter((c) => c.plain).length,
          passed: passed.length,
        };
        if (!passed.length) {
          const best = Math.round(ranked[0]?.similarity ?? 0);
          // Bad luck (a cropped foot, odd hands, another face): draw once more. Then it's the photo.
          if (!fromPhoto && (job.redraws ?? 0) < cfg.redraws) {
            job.redraws = (job.redraws ?? 0) + 1;
            throw Object.assign(new EngineError("body_not_drawn", { reason: `no drawing passed (best face match ${best})`, retryable: true }), { rerunFrom: "draw", scores });
          }
          throw Object.assign(new EngineError("photo_retake", { reason: fromPhoto ? `the full-length photo didn't pass (face match ${best})` : `no drawing passed after ${1 + (job.redraws ?? 0)} tries (best face match ${best})`, retryable: false }), { scores });
        }
        return { value: passed.slice(0, cfg.keep), scores };
      },
    },
  ],
  result(job) {
    return {
      candidates: job.outputs.score.map(({ picture, similarity: s }) => ({ picture, similarity: s, passed: true })),
      best: 0,
      fromPhoto: Boolean(job.outputs.describe?.fullLength),
      body: { build: job.input.body.build.id, stature: job.input.body.stature.id, buildFrom: job.input.buildFrom },
    };
  },
};

/* ------------------------------------------------------------ the try-on */

/** The dressing passes, in the order they go on: trousers, the shirt under a jacket, the outer top, shoes. */
const DRESSING = ["trousers", "inner", "top", "shoes"];
const PIECE_WORDS = { trousers: "trousers", inner: "shirt", top: "top", shoes: "shoes" };
const PIECE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const SOURCES = new Set(["reference", "retail", "wardrobe"]);
/** The garment check's photo types, as FASHN names them. */
const PHOTO_TYPE = { "flat-lay": "flat-lay", "on-model": "model" };

const unavailable = (why = "the look has no top and trousers that are ready to try on") => new EngineError("garments_unavailable", { reason: why, retryable: false });

/**
 * The pieces a look names, as { source, id, slot, layer }. The page sends them (`pieces`); an older page
 * sends only garment ids, which stand for library pieces. Anything that isn't a known shape is dropped.
 */
export function lookPieces({ pieces, garmentIds }) {
  if (Array.isArray(pieces) && pieces.length) {
    return pieces
      .filter((p) => p && SOURCES.has(p.source) && PIECE_ID.test(String(p.id)) && ["top", "bottom", "shoes", "extras"].includes(p.slot))
      .map((p) => ({ source: p.source, id: p.id, slot: p.slot, layer: p.layer === "outer" || p.layer === "base" ? p.layer : null }));
  }
  return (garmentIds ?? []).flatMap((g) => referencePiecesFor(g)).map((p) => ({ source: "reference", id: p.id, slot: p.slot, layer: p.layer ?? null }));
}

/**
 * What the try-on puts on, from the pieces' cut-outs (the garment pipeline, garments.mjs): the trousers, the
 * outermost top, the shoes, and the shirt under a jacket when it is ready too. The worn pieces must all be
 * try-on ready; a shirt under a jacket that isn't is left off (his avatar's plain tee shows instead), and
 * extras are never put on.
 */
export async function piecesToWear(named, { store, owner = "" }) {
  if (!store) throw new EngineError("not_configured", { reason: "there is no garment store on this server", retryable: false });
  // A library piece's slot is its own record's; the page's word is used only for the others.
  const known = named.map((p) => {
    const ref = p.source === "reference" ? referencePiece(p.id) : null;
    return ref ? { ...p, slot: ref.slot, layer: ref.layer ?? null } : p;
  });
  const tops = known.filter((p) => p.slot === "top");
  const outer = tops.find((p) => p.layer === "outer");
  const top = outer ?? tops[0];
  const under = outer ? tops.find((p) => p !== outer) : undefined;
  const bottom = known.find((p) => p.slot === "bottom");
  const shoes = known.find((p) => p.slot === "shoes");
  if (!top || !bottom) throw unavailable();
  const load = async (p) => {
    const who = p.source === "wardrobe" ? owner : "";
    const [details, picture] = await Promise.all([store.details(p.source, p.id, who), store.cutout(p.source, p.id, who)]);
    return details?.ready && picture ? { id: p.id, source: p.source, slot: p.slot, layer: p.layer, photoType: PHOTO_TYPE[details.photoType] ?? "auto", picture } : null;
  };
  const [t, b, s, i] = await Promise.all([load(top), load(bottom), shoes ? load(shoes) : null, under ? load(under) : null]);
  if (!t || !b || (shoes && !s)) throw unavailable("a piece of this look isn't ready to try on");
  return { top: t, bottom: b, shoes: s, inner: i };
}

/** The picture a dressing pass works on: the latest dressed picture, kept in memory between passes, or his avatar. */
const dressed = (job) => job.outputs.dressed ?? job.input.person;
/** A pass's picture becomes the latest dressed picture: the next pass, the venue step and the check use it. */
const dressedAs = (job, picture) => ((job.outputs.dressed = picture), { value: picture });

const garmentPass = (name, piece, category, progress) => ({
  name,
  when: (input) => Boolean(input[piece]),
  progress,
  estimateUsd: () => estimateUsd("tryOnGarment"),
  async run(job, tools) {
    const p = job.input[piece];
    return dressedAs(job, await tools.call("tryOnGarment", { model: dressed(job), garment: p.picture, category, photoType: p.photoType }));
  },
});

/** The scene check's questions (Gemini, JSON schema), each true when the finished picture gets it right. */
export const SCENE_CHECKS = ["timeOfDayMatches", "venueMatches", "onePerson", "clothesUnchanged", "feetGrounded", "lightingMatches", "noTextOrLogos"];

/**
 * The final check. The face match compares his face with the approved avatar; Gemini compares each piece with
 * its photo, in the finished picture and in the dressed picture before the scene step (kept in memory for
 * this), and answers the scene questions (SCENE_CHECKS) against the time and venue he asked for.
 *
 * What goes wrong decides what reruns, and only that: a piece wrong before the scene step reruns its own
 * pass (put on again over the latest dressed picture), then the scene; a piece right before the scene but
 * wrong after it, his face, or any scene question reruns the scene alone. A shirt under a jacket goes on
 * again with the jacket over it. Shoes that come out wrong are put on again at `balanced`.
 */
export async function finalCheck(job, tools) {
  const { person, scene, shoesInScene } = job.input;
  const final = job.outputs.venue;
  const before = job.outputs.dressed;
  const worn = DRESSING.map((k) => [k, job.input[k === "trousers" ? "bottom" : k]]).filter(([, p]) => p);
  // Shoes the scene draws have no picture before it.
  const hasBefore = (k) => !(k === "shoes" && shoesInScene);
  const face = await similarity(tools, person, final);
  const properties = {};
  for (const [k] of worn) {
    properties[k] = { type: "BOOLEAN" };
    if (hasBefore(k)) properties[`${k}Before`] = { type: "BOOLEAN" };
  }
  for (const k of SCENE_CHECKS) properties[k] = { type: "BOOLEAN" };
  const named = worn.map(([k], n) => `image ${n + 3} the ${k === "top" && job.input.inner ? "jacket" : PIECE_WORDS[k]}`).join(", ");
  const question = [
    `Image 1 is a finished picture of a man; image 2 is the same man before he was placed in the scene. ${named[0].toUpperCase()}${named.slice(1)} he should be wearing.`,
    `For each piece answer whether he wears it in image 1, matching its photo in colour, pattern and style (${worn.map(([k]) => k).join(", ")}), and in image 2 (${worn.filter(([k]) => hasBefore(k)).map(([k]) => `${k}Before`).join(", ")}).`,
    job.input.inner ? "The shirt need only show under the jacket, at the collar and the front." : "",
    `Then about image 1. timeOfDayMatches: it looks like ${scene.timeLabel.toLowerCase()} (${scene.light}). venueMatches: the setting is ${scene.setting}. onePerson: he is the only person in it, with no faces in pictures, screens or reflections. clothesUnchanged: he wears the same garments as in image 2, with the same colours, patterns, cut and fit; the new scene's light may make them look lighter, darker or warmer, which is fine${shoesInScene ? "; leave the shoes out of this, since the scene is meant to change them" : ""}. feetGrounded: his whole body is shown and his feet stand on the ground with a shadow, not floating or cut off. lightingMatches: the light on him matches the scene's light in direction and colour. noTextOrLogos: there is no text, sign, logo or brand name anywhere.`,
  ]
    .filter(Boolean)
    .join(" ");
  const v = await tools.call("judgeImage", { images: [final, before, ...worn.map(([, p]) => p.picture)], question, schema: { type: "OBJECT", properties, required: Object.keys(properties) } });
  const scores = { similarity: face, ...Object.fromEntries(Object.keys(properties).map((k) => [k, v?.[k] === true])) };

  const causes = new Set();
  for (const [k] of worn) if (!scores[k]) causes.add(hasBefore(k) && !scores[`${k}Before`] ? k : "venue");
  if (face < tools.settings.minSimilarity || SCENE_CHECKS.some((k) => !scores[k])) causes.add("venue");
  // A pass put on again needs the scene after it; the shirt under a jacket needs the jacket over it again.
  const rerun = new Set(causes);
  if (DRESSING.some((k) => causes.has(k))) rerun.add("venue");
  if (causes.has("inner")) rerun.add("top");
  const order = [...DRESSING, "venue"];
  return { scores, causes: order.filter((n) => causes.has(n)), rerun: order.filter((n) => rerun.has(n)) };
}

const tryon = {
  startText: "Starting your try-on.",
  doneText: "Your try-on is ready.",
  async prepare({ person, drawn = false, outfitId = "", garmentIds = [], pieces, scene, device = "phone", shoesInScene = false, sceneEngine = "nanobanana" }, { services, owner = "" } = {}) {
    if (!Buffer.isBuffer(person)) throw new EngineError("validation_error", { reason: "the avatar is missing", retryable: false });
    let spec;
    try {
      spec = sceneFor(scene ?? {});
    } catch (e) {
      if (e instanceof SceneError) throw new EngineError("validation_error", { reason: e.message, retryable: false });
      throw e;
    }
    const wear = await piecesToWear(lookPieces({ pieces, garmentIds }), { store: services?.garments?.store, owner });
    // The approved plates for this scene (scripts/scene-plates.mjs), read once: none yet means words alone.
    const plateOf = services?.plates ?? diskPlate;
    const plates = Array.from({ length: SCENES.platesPerScene }, (_, k) => plateOf(spec.key, k) ?? null);
    return {
      person,
      drawn: Boolean(drawn),
      outfitId: String(outfitId),
      ...wear,
      shoesInScene: Boolean(shoesInScene),
      shoesMode: "fast",
      scene: spec,
      plates,
      sceneEngine: sceneEngine === "iclight" ? "iclight" : "nanobanana",
      resolution: device === "desktop" ? "2K" : "1K",
      garmentIds: [...garmentIds],
    };
  },
  stages: [
    garmentPass("trousers", "bottom", "bottoms", () => "Putting on the trousers."),
    garmentPass("inner", "inner", "tops", () => "Putting on the shirt."),
    garmentPass("top", "top", "tops", (input) => (input.top.layer === "outer" ? "Putting on the jacket." : "Putting on the top.")),
    {
      name: "shoes",
      when: (input) => Boolean(input.shoes) && !input.shoesInScene,
      progress: () => "Putting on the shoes.",
      estimateUsd: (input) => estimateUsd("tryOnShoes", { mode: input.shoesMode }),
      async run(job, tools) {
        return dressedAs(job, await tools.call("tryOnShoes", { model: dressed(job), shoes: job.input.shoes.picture, mode: job.input.shoesMode }));
      },
    },
    {
      name: "venue",
      progress: () => "Setting the scene.",
      // The dearer of the two engines, so a try with the other one is already held.
      estimateUsd: (input) => Math.max(estimateUsd("placeInScene", { resolution: input.resolution }), estimateUsd("relight") + estimateUsd("cutOutPerson")),
      async run(job, tools) {
        const { scene, shoes, shoesInScene, resolution, plates } = job.input;
        const n = job.sceneTry ?? 0;
        const t = sceneTry(job.input, n) ?? { plate: null, engine: "nanobanana" };
        const plate = t.plate === null ? null : plates[t.plate];
        const scores = { sceneTry: n + 1, engine: t.engine, plate: t.plate === null ? 0 : t.plate + 1 };
        if (t.engine === "iclight") {
          const cutout = await tools.call("cutOutPerson", { image: dressed(job) });
          const standing = await standOnPlate(cutout, plate);
          return { value: await tools.call("relight", { picture: standing, prompt: relightPrompt(scene) }), scores };
        }
        const drawShoes = Boolean(shoes && shoesInScene);
        const references = [...(plate ? [plate] : []), ...(drawShoes ? [shoes.picture] : [])];
        return { value: await tools.call("placeInScene", { picture: dressed(job), references, prompt: scenePrompt(scene, { plate: Boolean(plate), shoes: drawShoes }), resolution }), scores };
      },
    },
    {
      name: "check",
      progress: () => "Checking the picture.",
      estimateUsd: () => estimateUsd("compareFaces") + estimateUsd("judgeImage"),
      async run(job, tools) {
        const { scores, causes, rerun } = await finalCheck(job, tools);
        if (causes.length) {
          if (causes.includes("shoes")) job.input.shoesMode = "balanced";
          if (causes.includes("venue")) {
            // The scene missed: the other plate, then the other engine, then give up.
            const next = nextSceneTry(job.input, job.sceneTry ?? 0);
            if (next === null) throw Object.assign(new EngineError("scene_not_made", { reason: `the scene missed after ${1 + (job.sceneTry ?? 0)} tries`, retryable: false }), { scores });
            job.sceneTry = next;
          }
          throw Object.assign(new EngineError("check_failed", { reason: `the finished picture missed: ${causes.join(", ")}`, retryable: true }), { rerun, causes, scores });
        }
        return { value: job.outputs.venue, scores };
      },
    },
  ],
  async result(job) {
    const picture = job.outputs.venue;
    const { width, height } = await sharp(picture)
      .metadata()
      .catch(() => ({}));
    const worn = [job.input.bottom, job.input.inner, job.input.top, job.input.shoes].filter(Boolean).map((p) => p.id);
    return { picture, width, height, outfitId: job.input.outfitId, scores: job.stages.find((s) => s.name === "check")?.scores ?? null, bodyDrawn: job.input.drawn, sourceGarmentIds: worn };
  },
};

export const PIPELINES = { avatar, tryon, garment: garmentPipeline };
