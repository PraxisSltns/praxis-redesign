/**
 * The engine's nine capabilities (docs/ai-engine.md), each one small adapter over a provider client:
 *
 *   judgePhoto       Gemini: is this a usable photo of one adult (the adult check stays strict)
 *   judgeImage       Gemini: any JSON-schema check of one or more pictures
 *   classifyPiece    Gemini: a clothing photo's slot, photo type and quality
 *   drawBodies       fal Nano Banana 2.1 edit: four full-length candidates from a selfie and a body template
 *   placeInScene     fal Nano Banana 2.1 edit: the dressed picture in the venue and time of day
 *   tryOnGarment     fal FASHN v1.6: one top or bottom onto a picture
 *   tryOnShoes       FASHN Try-On Max: the shoes onto a picture
 *   removeBackground FASHN Background Remove: a garment cut out, as a PNG
 *   compareFaces     the face match on Praxis's ai service (YuNet and SFace): how alike two faces are
 *   drawPlate        Nano Banana 2.1 from words: two empty background plates for a scene (a script, never a job)
 *   cutOutPerson     BiRefNet on Praxis's ai service: him cut out of the dressed picture, for IC-Light
 *
 * Options to test against the picks (scripts/eval-ai-engine.mjs only, never a job):
 *   createModel      FASHN Model Create: a full-length man from a prompt, his selfie as the face reference
 *   dressInOne       Nano Banana 2.1 edit: every piece put on in one call
 *   fluxTryOn        fal FLUX Virtual Try-On: every piece in one call, from one composite of the pieces
 *   relight          fal IC-Light v2: the dressed picture relit for the venue and the time of day
 *
 * A caller may name one model from the capability's config list (ctx.model); without one, Gemini tries the
 * whole list and the others use its first.
 *
 * Each has a real version and a stand-in, chosen by AI_ENGINE (config.mjs): the same code, pointed at
 * the providers with their keys, or at the stand-in gateway on this machine with none. Real adapters are
 * billable: they refuse to run without ALLOW_BILLABLE_IMAGES=true, and without their keys, before any call.
 *
 * Pictures go in and come out as Buffers, held in memory only. Every result is
 * { output, costUsd, model, capability, mode, ms }; every failure is an EngineError (errors.mjs) with
 * what it may have cost in costUsd. Prompts live here; models, settings and prices live in config.mjs.
 */
import { CAPABILITIES, PROVIDERS, engineMode, estimateUsd, listPriceUsd, standinUrl } from "./config.mjs";
import { EngineError } from "./errors.mjs";
import { call, dataUrl, pictureFrom, sniff } from "./http.mjs";
import { falRun } from "./providers/fal.mjs";
import { fashnRun } from "./providers/fashn.mjs";
import { geminiJson, inlinePart } from "./providers/gemini.mjs";
import sharp from "sharp";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Where a provider is, and its credentials, for this mode. Throws not_configured before any call. */
export function providerFor(name, env = process.env, mode = engineMode(env)) {
  const p = PROVIDERS[name];
  const missing = (what) => new EngineError("not_configured", { reason: `${what} isn't set on this server`, provider: name, retryable: false });
  if (mode === "standin") {
    let u;
    try {
      u = new URL(standinUrl(env));
    } catch {
      throw missing("a valid AI_ENGINE_STANDIN_URL");
    }
    if (!LOOPBACK.has(u.hostname)) throw new EngineError("not_configured", { reason: "the stand-in must run on this machine", provider: name, retryable: false });
    const base = `${u.origin}${u.pathname.replace(/\/+$/, "")}/${name}`;
    if (name === "ai") return { base, headers: {}, pictureHosts: [], standin: true };
    return { base, headers: p.auth("standin"), pictureHosts: p.pictureHosts, standin: true };
  }
  if (name === "ai") {
    const url = String(env[p.urlEnv] ?? "").trim().replace(/\/+$/, "");
    if (!url) throw missing(p.urlEnv);
    return { base: url, headers: {}, pictureHosts: [], standin: false };
  }
  const key = String(env[p.keyEnv] ?? "").trim();
  if (!key) throw missing(p.keyEnv);
  return { base: p.base, headers: p.auth(key), pictureHosts: p.pictureHosts, standin: false };
}

/* ------------------------------------------------------------ the checks' words and schemas */

const PHOTO_SCHEMA = {
  type: "OBJECT",
  properties: {
    onePerson: { type: "BOOLEAN" },
    faceVisible: { type: "BOOLEAN" },
    adult: { type: "BOOLEAN" },
    suitable: { type: "BOOLEAN" },
    problems: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["onePerson", "faceVisible", "adult", "suitable", "problems"],
};
const PHOTO_WORDS =
  "This photo is for drawing a full-length picture of a man from his face. Answer: onePerson (exactly one person is in it), faceVisible (his face is clear, in focus, facing the camera and not covered), adult (true only if he is clearly an adult, 18 or over; if there is any doubt, false), suitable (a real photo of a real person: not a drawing, a screen or a photo of a photo, and nothing explicit), problems (short phrases for anything wrong).";

const PIECE_SCHEMA = {
  type: "OBJECT",
  properties: {
    slot: { type: "STRING", enum: ["top", "outer", "bottom", "shoes", "other"] },
    photoType: { type: "STRING", enum: ["flat-lay", "on-model"] },
    sharp: { type: "BOOLEAN" },
    whole: { type: "BOOLEAN" },
    onePiece: { type: "BOOLEAN" },
    problems: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: ["slot", "photoType", "sharp", "whole", "onePiece", "problems"],
};
const PIECE_WORDS =
  "This photo should show one piece of clothing for a virtual try-on. Answer: slot (top: a shirt, t-shirt, knit or polo; outer: a jacket, blazer, coat or overshirt worn over a top; bottom: trousers, jeans or shorts; shoes: a pair of shoes, trainers or boots; other: anything else, or no clothing), photoType (flat-lay: laid flat, on a hanger or on a plain background; on-model: worn by a person), sharp (in focus and well lit, the fabric's detail clear), whole (the entire piece is in the photo, nothing cut off at the edges, not folded over or hidden), onePiece (only this one piece is shown: no second garment beside, under or over it; a pair of shoes counts as one), problems (short phrases for anything wrong).";

/* ------------------------------------------------------------ the adapters */

const picture = (bytes, name) => {
  if (!Buffer.isBuffer(bytes) || !sniff(bytes)) throw new EngineError("validation_error", { reason: `${name} must be a JPEG, PNG or WebP picture`, retryable: false });
  return bytes;
};

const round = (n) => Math.round(n * 10000) / 10000;
/** A picture's size in megapixels, rounded up (or exact), or null when it can't be read. */
async function megapixels(bytes, { exact = false } = {}) {
  try {
    const { width, height } = await sharp(bytes).metadata();
    const mp = (width * height) / 1_000_000;
    return exact ? mp : Math.max(1, Math.ceil(mp));
  } catch {
    return null;
  }
}

export function createAdapters({ env = process.env, fetcher = (...a) => fetch(...a) } = {}) {
  const mode = engineMode(env);
  const billable = mode === "real";

  /** The shared wrapper: the billable switch, the provider, the time limit, the timing. */
  async function run(capability, ctx, body) {
    const cap = CAPABILITIES[capability];
    if (billable && cap.provider !== "ai" && env.ALLOW_BILLABLE_IMAGES !== "true") {
      throw new EngineError("billable_off", { reason: "paid image calls are switched off (ALLOW_BILLABLE_IMAGES)", provider: cap.provider, retryable: false });
    }
    const provider = providerFor(cap.provider, env, mode);
    const started = Date.now();
    // ctx.model: one model from the config list, chosen by the caller (the job runner moves along the list).
    const models = ctx?.model ? [ctx.model] : cap.models(env);
    const out = await body({ cap, provider, models, model: models[0], signal: ctx?.signal, timeoutMs: ctx?.timeoutMs ?? cap.timeoutMs, fetcher, pollMs: ctx?.pollMs });
    return { ...out, capability, mode, ms: Date.now() - started };
  }

  const read = (ref, c, model) => pictureFrom(ref, { allowedHosts: c.provider.pictureHosts, standin: c.provider.standin, provider: c.cap.provider, model, signal: c.signal, timeoutMs: c.timeoutMs, fetcher });

  const gemini = (capability, parts, schema, ctx) =>
    run(capability, ctx, async (c) => {
      const { answer, model } = await geminiJson(parts, schema, { provider: c.provider, models: c.models, settings: c.cap.settings, signal: c.signal, timeoutMs: c.timeoutMs, fetcher });
      return { output: answer, costUsd: c.cap.usdPerCall, model };
    });

  /** One Nano Banana edit; answers the pictures and what they cost. */
  async function nanoBanana(c, input, listUsd) {
    const model = c.model;
    const json = await falRun(model, input, { provider: c.provider, signal: c.signal, timeoutMs: c.timeoutMs, fetcher, listPriceUsd: listUsd });
    const images = Array.isArray(json?.images) ? json.images : [];
    if (!images.length) throw new EngineError("provider_error", { reason: "no picture in the answer", provider: "fal", model, costUsd: 0 });
    const pictures = [];
    for (const img of images) pictures.push((await read(img?.url, c, model)).bytes);
    const reported = Number(json?.usage?.cost);
    return { pictures, costUsd: Number.isFinite(reported) && reported >= 0 ? reported : listUsd, model };
  }

  return {
    mode,
    billable,
    estimateUsd,

    async judgePhoto({ photo }, ctx) {
      const bytes = picture(photo, "photo");
      return gemini("judgePhoto", [{ text: PHOTO_WORDS }, inlinePart(bytes, sniff(bytes))], PHOTO_SCHEMA, ctx);
    },

    async judgeImage({ images, question, schema }, ctx) {
      if (!Array.isArray(images) || !images.length) throw new EngineError("validation_error", { reason: "judgeImage needs at least one picture", retryable: false });
      if (typeof question !== "string" || !question.trim()) throw new EngineError("validation_error", { reason: "judgeImage needs a question", retryable: false });
      if (!schema || typeof schema !== "object") throw new EngineError("validation_error", { reason: "judgeImage needs a schema", retryable: false });
      const parts = [{ text: question }, ...images.map((b, i) => inlinePart(picture(b, `picture ${i + 1}`), sniff(b)))];
      return gemini("judgeImage", parts, schema, ctx);
    },

    async classifyPiece({ image }, ctx) {
      const bytes = picture(image, "image");
      return gemini("classifyPiece", [{ text: PIECE_WORDS }, inlinePart(bytes, sniff(bytes))], PIECE_SCHEMA, ctx);
    },

    async drawBodies({ selfie, template, prompt, count = CAPABILITIES.drawBodies.settings.num_images }, ctx) {
      if (!Number.isInteger(count) || count < 1 || count > 4) throw new EngineError("validation_error", { reason: "count must be 1 to 4", retryable: false });
      if (typeof prompt !== "string" || !prompt.trim()) throw new EngineError("validation_error", { reason: "drawBodies needs a prompt", retryable: false });
      const images = [picture(selfie, "selfie"), ...(template ? [picture(template, "template")] : [])];
      return run("drawBodies", ctx, async (c) => {
        const { pictures, costUsd, model } = await nanoBanana(c, { prompt, image_urls: images.map((b) => dataUrl(b)), ...c.cap.settings, num_images: count }, listPriceUsd("drawBodies", { count }));
        return { output: pictures, costUsd, model };
      });
    },

    /** `references`: pictures the prompt names after the dressed one (the shoes, when the venue step draws them). */
    async placeInScene({ picture: dressed, prompt, resolution = "1K", references = [] }, ctx) {
      if (!CAPABILITIES.placeInScene.resolutions.includes(resolution)) throw new EngineError("validation_error", { reason: "resolution must be 1K or 2K", retryable: false });
      if (typeof prompt !== "string" || !prompt.trim()) throw new EngineError("validation_error", { reason: "placeInScene needs a prompt", retryable: false });
      if (!Array.isArray(references) || references.length > 2) throw new EngineError("validation_error", { reason: "placeInScene takes at most two other pictures", retryable: false });
      const bytes = [picture(dressed, "picture"), ...references.map((r) => picture(r, "reference"))];
      return run("placeInScene", ctx, async (c) => {
        const { pictures, costUsd, model } = await nanoBanana(c, { prompt, image_urls: bytes.map((b) => dataUrl(b)), ...c.cap.settings, resolution }, listPriceUsd("placeInScene", { resolution }));
        return { output: pictures[0], costUsd, model };
      });
    },

    async tryOnGarment({ model: person, garment, category, photoType = "auto" }, ctx) {
      const cap = CAPABILITIES.tryOnGarment;
      if (!cap.categories.includes(category)) throw new EngineError("validation_error", { reason: `category must be one of ${cap.categories.join(", ")}`, retryable: false });
      if (!cap.photoTypes.includes(photoType)) throw new EngineError("validation_error", { reason: `photoType must be one of ${cap.photoTypes.join(", ")}`, retryable: false });
      const body = picture(person, "model");
      const piece = picture(garment, "garment");
      return run("tryOnGarment", ctx, async (c) => {
        const model = c.model;
        const listUsd = listPriceUsd("tryOnGarment");
        const json = await falRun(model, { model_image: dataUrl(body), garment_image: dataUrl(piece), category, garment_photo_type: photoType, ...c.cap.settings }, { provider: c.provider, signal: c.signal, timeoutMs: c.timeoutMs, fetcher, listPriceUsd: listUsd });
        const { bytes } = await read(json?.images?.[0]?.url, c, model);
        return { output: bytes, costUsd: listUsd, model };
      });
    },

    async tryOnShoes({ model: person, shoes, mode: generation = "fast" }, ctx) {
      const cap = CAPABILITIES.tryOnShoes;
      if (!cap.modes.includes(generation)) throw new EngineError("validation_error", { reason: `mode must be one of ${cap.modes.join(", ")}`, retryable: false });
      const body = picture(person, "model");
      const product = picture(shoes, "shoes");
      return run("tryOnShoes", ctx, async (c) => {
        const model = c.model;
        const { output, costUsd } = await fashnRun(model, { model_image: dataUrl(body), product_image: dataUrl(product), ...c.cap.settings, generation_mode: generation }, { provider: c.provider, signal: c.signal, timeoutMs: c.timeoutMs, fetcher, pollMs: c.pollMs, expectedCredits: cap.credits[generation] });
        const { bytes } = await read(output[0], c, model);
        return { output: bytes, costUsd, model };
      });
    },

    async removeBackground({ image }, ctx) {
      const bytes = picture(image, "image");
      return run("removeBackground", ctx, async (c) => {
        const model = c.model;
        const { output, costUsd } = await fashnRun(model, { image: dataUrl(bytes), ...c.cap.settings }, { provider: c.provider, signal: c.signal, timeoutMs: c.timeoutMs, fetcher, pollMs: c.pollMs, expectedCredits: c.cap.credits });
        const { bytes: cut } = await read(output[0], c, model);
        return { output: cut, costUsd, model };
      });
    },

    /**
     * MediaPipe Pose on Praxis's own service: the people in a picture, each with a box and landmarks.
     * `purpose` ("photo" or "candidate") goes as a query value: the service ignores it; the stand-in
     * answers by it, since its pictures are all the same photograph.
     */
    async detectPose({ image, purpose = "candidate" }, ctx) {
      const bytes = picture(image, "image");
      return run("detectPose", ctx, async (c) => {
        const { json } = await call(`${c.provider.base}/pose?for=${purpose === "photo" ? "photo" : "candidate"}`, { method: "POST", headers: { "Content-Type": sniff(bytes) }, body: bytes }, { provider: "ai", model: c.model, signal: c.signal, timeoutMs: c.timeoutMs, fetcher });
        if (!Number.isInteger(json?.persons) || !Array.isArray(json?.poses)) throw new EngineError("provider_error", { reason: "the pose answer has no people count", provider: "ai", model: c.model });
        return { output: { persons: json.persons, poses: json.poses, width: Number(json.width) || 0, height: Number(json.height) || 0 }, costUsd: 0, model: c.model };
      });
    },

    /** Background plates for one scene, from words alone (scripts/scene-plates.mjs; never a customer's job). */
    async drawPlate({ prompt, count = CAPABILITIES.drawPlate.settings.num_images }, ctx) {
      if (typeof prompt !== "string" || !prompt.trim()) throw new EngineError("validation_error", { reason: "a plate needs a prompt", retryable: false });
      if (!Number.isInteger(count) || count < 1 || count > 4) throw new EngineError("validation_error", { reason: "count must be 1 to 4", retryable: false });
      return run("drawPlate", ctx, async (c) => {
        const out = await nanoBanana(c, { prompt, ...c.cap.settings, num_images: count }, listPriceUsd("drawPlate", { count }));
        return { output: out.pictures, costUsd: out.costUsd, model: out.model };
      });
    },

    /** Him cut out of a picture, as a PNG with a clear background (Praxis's ai service, free). */
    async cutOutPerson({ image }, ctx) {
      const bytes = picture(image, "image");
      return run("cutOutPerson", ctx, async (c) => {
        const { bytes: png } = await call(`${c.provider.base}/cutout`, { method: "POST", headers: { "Content-Type": sniff(bytes) }, body: bytes }, { provider: "ai", model: c.model, signal: c.signal, timeoutMs: c.timeoutMs, fetcher, binary: true });
        if (sniff(png) !== "image/png") throw new EngineError("provider_error", { reason: "the cut-out isn't a PNG", provider: "ai", model: c.model });
        return { output: png, costUsd: 0, model: c.model };
      });
    },

    /** One body template from words alone (scripts/body-templates.mjs; never a customer's job). */
    async drawTemplate({ prompt }, ctx) {
      if (typeof prompt !== "string" || !prompt.trim()) throw new EngineError("validation_error", { reason: "the template needs a prompt", retryable: false });
      return run("drawTemplate", ctx, async (c) => {
        const out = await nanoBanana(c, { prompt, ...c.cap.settings }, listPriceUsd("drawTemplate"));
        return { output: out.pictures[0], costUsd: out.costUsd, model: out.model };
      });
    },

    async createModel({ face, reference = null, prompt }, ctx) {
      if (typeof prompt !== "string" || !prompt.trim()) throw new EngineError("validation_error", { reason: "createModel needs a prompt", retryable: false });
      const selfie = picture(face, "face");
      const pose = reference ? picture(reference, "reference") : null;
      const cap = CAPABILITIES.createModel;
      return run("createModel", ctx, async (c) => {
        const inputs = { prompt, face_reference: dataUrl(selfie), ...(pose ? { image_reference: dataUrl(pose) } : {}), ...c.cap.settings };
        const { output, costUsd } = await fashnRun(c.model, inputs, { provider: c.provider, signal: c.signal, timeoutMs: c.timeoutMs, fetcher, pollMs: c.pollMs, expectedCredits: (cap.credits[cap.settings.generation_mode] + cap.faceReferenceCredits) * cap.settings.num_images });
        const { bytes } = await read(output[0], c, c.model);
        return { output: bytes, costUsd, model: c.model };
      });
    },

    /** `pictures`: him first, then each piece, in the order the prompt names them. */
    async dressInOne({ pictures, prompt }, ctx) {
      if (!Array.isArray(pictures) || pictures.length < 2 || pictures.length > 6) throw new EngineError("validation_error", { reason: "dressInOne takes him and one to five pieces", retryable: false });
      if (typeof prompt !== "string" || !prompt.trim()) throw new EngineError("validation_error", { reason: "dressInOne needs a prompt", retryable: false });
      const bytes = pictures.map((b, i) => picture(b, i ? "piece" : "person"));
      return run("dressInOne", ctx, async (c) => {
        const { pictures: out, costUsd, model } = await nanoBanana(c, { prompt, image_urls: bytes.map((b) => dataUrl(b)), ...c.cap.settings }, listPriceUsd("dressInOne"));
        return { output: out[0], costUsd, model };
      });
    },

    /** `garment`: one picture of every piece (several go as one composite, as the schema says). */
    async fluxTryOn({ person, garment, prompt }, ctx) {
      if (typeof prompt !== "string" || !prompt.trim()) throw new EngineError("validation_error", { reason: "fluxTryOn needs a prompt", retryable: false });
      const him = picture(person, "person");
      const piece = picture(garment, "garment");
      const cap = CAPABILITIES.fluxTryOn;
      return run("fluxTryOn", ctx, async (c) => {
        const json = await falRun(c.model, { prompt, human_image_url: dataUrl(him), garment_image_url: dataUrl(piece), ...c.cap.settings }, { provider: c.provider, signal: c.signal, timeoutMs: c.timeoutMs, fetcher, listPriceUsd: listPriceUsd("fluxTryOn") });
        const { bytes } = await read(json?.images?.[0]?.url, c, c.model);
        // The page's sum: the first input megapixel, each further input megapixel, each output megapixel, each
        // picture rounded up on its own.
        const [a, b, o] = await Promise.all([megapixels(him), megapixels(piece), megapixels(bytes)]);
        const costUsd = a === null || b === null || o === null ? listPriceUsd("fluxTryOn") : round(cap.usdFirstInputMp + cap.usdPerMp * (a + b - 1) + cap.usdPerMp * o);
        return { output: bytes, costUsd, model: c.model };
      });
    },

    async relight({ picture: dressed, prompt }, ctx) {
      if (typeof prompt !== "string" || !prompt.trim()) throw new EngineError("validation_error", { reason: "relight needs a prompt", retryable: false });
      const bytes = picture(dressed, "picture");
      const cap = CAPABILITIES.relight;
      return run("relight", ctx, async (c) => {
        const json = await falRun(c.model, { prompt, image_url: dataUrl(bytes), ...c.cap.settings }, { provider: c.provider, signal: c.signal, timeoutMs: c.timeoutMs, fetcher, listPriceUsd: listPriceUsd("relight") });
        const { bytes: out } = await read(json?.images?.[0]?.url, c, c.model);
        const mp = await megapixels(out, { exact: true });
        return { output: out, costUsd: mp === null ? listPriceUsd("relight") : round(cap.usdPerMp * mp), model: c.model };
      });
    },

    async compareFaces({ source, target }, ctx) {
      const a = picture(source, "source");
      const b = picture(target, "target");
      return run("compareFaces", ctx, async (c) => {
        const body = JSON.stringify({ source: a.toString("base64"), target: b.toString("base64") });
        const { json } = await call(`${c.provider.base}/face/compare`, { method: "POST", headers: { "Content-Type": "application/json" }, body }, { provider: "ai", model: c.model, signal: c.signal, timeoutMs: c.timeoutMs, fetcher });
        const similarity = Number(json?.similarity);
        if (!Number.isFinite(similarity) || typeof json?.sourceFace !== "boolean") throw new EngineError("provider_error", { reason: "the face match answer has no similarity", provider: "ai", model: c.model });
        // No face in the source is the photo's problem, as it was with Rekognition: the callers count it as no match.
        if (!json.sourceFace) throw new EngineError("validation_error", { reason: "no face found in the source picture", provider: "ai", model: c.model, retryable: false });
        return { output: { similarity, sourceFace: true, targetFaces: Number(json.targetFaces) || 0 }, costUsd: c.cap.usdPerCall, model: c.model };
      });
    },
  };
}
