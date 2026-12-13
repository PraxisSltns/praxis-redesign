/**
 * The AI engine's one config module (docs/ai-engine.md): every provider's address, every model id, every
 * setting and every list price lives here and nowhere else.
 *
 * Two modes, AI_ENGINE:
 *   standin (default)  every provider is the stand-in gateway (scripts/tryon-standin.mjs) on this machine.
 *                      Nothing leaves the machine and nothing is paid. A stand-in address that isn't loopback
 *                      is refused.
 *   real               the providers' own addresses, with their keys from the environment. Also needs
 *                      ALLOW_BILLABLE_IMAGES=true, or every adapter refuses before any call.
 *
 * Where each value comes from (read 2026-12-11):
 *   fal Nano Banana 2.1 edit   https://fal.ai/models/google/nano-banana-2.1/edit/llms.txt
 *   fal Nano Banana 2.1        https://fal.ai/models/google/nano-banana-2.1/llms.txt (text to image: the body
 *                              templates, scripts/body-templates.mjs; num_images 1 to 4, aspect_ratio 9:16)
 *   MediaPipe Pose             Praxis's own ai service (services/ai, POST /pose): free, never leaves Praxis
 *   fal FASHN v1.6             https://fal.ai/models/fal-ai/fashn/tryon/v1.6/llms.txt ($0.075 a generation)
 *   fal errors                 https://fal.ai/docs/model-apis/errors
 *   FASHN API                  https://docs.fashn.ai (api-fundamentals, tryon-max, background-remove, error-handling)
 *   Gemini                     https://ai.google.dev/api/generate-content and /gemini-api/docs/models
 *   Face match                 OpenCV Zoo YuNet (MIT) and SFace (Apache-2.0) on Praxis's own ai service
 *                              (services/ai/app/face.py, POST /face/compare): free, never leaves Praxis
 *   FASHN Model Create         https://docs.fashn.ai/api-reference/model-create (experimental; face_reference
 *                              adds 3 credits an image and caps output at 2K)
 *   fal FLUX Virtual Try-On    https://fal.ai/models/fal-ai/flux-pro/v1/vto/llms.txt (one garment_image_url:
 *                              several garments go as one composite; $0.0375 the first input megapixel, $0.005
 *                              each further input or output megapixel)
 *   fal IC-Light v2            https://fal.ai/models/fal-ai/iclight-v2/llms.txt ($0.1 a megapixel; image_size's
 *                              values aren't listed, so it is left at its default)
 *   Pruna                      no endpoint found on fal.ai (llms.txt, explore, search for try-on, 2026-12-11)
 *
 * Not confirmed by those pages, to check on the first real call (with a named spend cap):
 *   - Nano Banana's per-image price: the page bills by token; $0.04 at 1K and $0.06 at 2K are the design's
 *     figures. Each answer's `usage.cost` is used when it is there.
 *   - FASHN's dollars per credit: not on docs.fashn.ai. $0.075 is the design's figure (fast/1k is 1 credit).
 *   - FASHN's status address: the docs say "poll /v1/status/" in prose; GET /v1/status/<id> is assumed.
 *   - Gemini's key header: x-goog-api-key, as the existing provider has used successfully.
 *   - That Nano Banana's image_urls takes data URLs (the old provider sent them to nano-banana/edit and it worked).
 *   - Gemini 2.5 Flash is marked deprecated on the models page ("requests automatically route to its
 *     replacement, gemini-3.5-flash-lite"), so the backups below matter.
 */

/** Which mode the engine runs in. Anything but "real" is the stand-in. */
export const engineMode = (env = process.env) => ((env.AI_ENGINE ?? "").trim() === "real" ? "real" : "standin");

/** The stand-in gateway's address (scripts/tryon-standin.mjs). */
export const standinUrl = (env = process.env) => (env.AI_ENGINE_STANDIN_URL ?? "").trim().replace(/\/+$/, "") || "http://127.0.0.1:4199";

/** How much higher than the list price a hold is, so a small price change can't pass a cap. */
export const ESTIMATE_HEADROOM = 1.25;

/** The providers: address, key, how the key is sent, and where their pictures may be fetched from. */
export const PROVIDERS = {
  fal: {
    base: "https://fal.run",
    keyEnv: "FAL_KEY",
    auth: (key) => ({ Authorization: `Key ${key}` }),
    pictureHosts: ["fal.media", "fal.run", "fal.ai"],
  },
  fashn: {
    base: "https://api.fashn.ai",
    keyEnv: "FASHN_API_KEY",
    auth: (key) => ({ Authorization: `Bearer ${key}` }),
    pictureHosts: ["cdn.fashn.ai", "media.fashn.ai"],
    runPath: "/v1/run",
    statusPath: (id) => `/v1/status/${encodeURIComponent(id)}`,
    pollMs: 1500,
    /** The design's figure; not stated on docs.fashn.ai. */
    usdPerCredit: 0.075,
    creditsHeader: "x-fashn-credits-used",
  },
  gemini: {
    base: "https://generativelanguage.googleapis.com/v1beta",
    keyEnv: "GEMINI_API_KEY",
    auth: (key) => ({ "x-goog-api-key": key }),
    pictureHosts: [],
  },
  /** Praxis's own ai service (services/ai) at AI_SERVICE_URL: MediaPipe Pose and the face match. Free, and private to Praxis. */
  ai: {
    urlEnv: "AI_SERVICE_URL",
    pictureHosts: [],
  },
};

/** Gemini models for every check, first choice first. A 404 (retired or renamed) moves on to the next. */
export const GEMINI_MODELS = ["gemini-2.5-flash", "gemini-3.5-flash-lite", "gemini-3.6-flash"];

/** The models that judge, with AI_GEMINI_MODELS (comma separated) to reorder or replace them. */
export const geminiModels = (env = process.env) => {
  const named = (env.AI_GEMINI_MODELS ?? "").split(",").map((m) => m.trim()).filter(Boolean);
  return named.length ? named : GEMINI_MODELS;
};

const NANO_BANANA = "google/nano-banana-2.1/edit";
const FLUX_VTO = "fal-ai/flux-pro/v1/vto";
const IC_LIGHT = "fal-ai/iclight-v2";
const NANO_BANANA_TEXT = "google/nano-banana-2.1";
const FASHN_ON_FAL = "fal-ai/fashn/tryon/v1.6";

/**
 * The capabilities. `models` is tried in order on a 404. Settings use the providers' own parameter names.
 * Prices are list prices in USD; a hold is the estimate times ESTIMATE_HEADROOM.
 */
export const CAPABILITIES = {
  judgePhoto: { provider: "gemini", models: geminiModels, usdPerCall: 0.003, timeoutMs: 30_000, settings: { temperature: 0 } },
  judgeImage: { provider: "gemini", models: geminiModels, usdPerCall: 0.003, timeoutMs: 30_000, settings: { temperature: 0 } },
  classifyPiece: { provider: "gemini", models: geminiModels, usdPerCall: 0.003, timeoutMs: 30_000, settings: { temperature: 0 } },
  drawBodies: {
    provider: "fal",
    models: () => [NANO_BANANA],
    timeoutMs: 120_000,
    usdPerImage: { "1K": 0.04, "2K": 0.06 },
    settings: { num_images: 4, aspect_ratio: "9:16", resolution: "1K", output_format: "jpeg", sync_mode: true },
  },
  placeInScene: {
    provider: "fal",
    models: () => [NANO_BANANA],
    timeoutMs: 90_000,
    usdPerImage: { "1K": 0.04, "2K": 0.06 },
    /** 1K on phones, 2K on desktop: the caller picks with `resolution`. */
    settings: { num_images: 1, aspect_ratio: "auto", resolution: "1K", output_format: "jpeg", sync_mode: true },
    resolutions: ["1K", "2K"],
  },
  tryOnGarment: {
    provider: "fal",
    models: () => [FASHN_ON_FAL],
    timeoutMs: 90_000,
    usdPerImage: 0.075,
    settings: { mode: "quality", num_samples: 1, output_format: "jpeg", sync_mode: true },
    categories: ["tops", "bottoms", "one-pieces"],
    photoTypes: ["auto", "model", "flat-lay"],
  },
  tryOnShoes: {
    provider: "fashn",
    models: () => ["tryon-max"],
    timeoutMs: 90_000,
    settings: { generation_mode: "fast", resolution: "1k", num_images: 1, output_format: "jpeg", return_base64: true },
    /** `balanced` when the shoes come out wrong (the caller asks for it). */
    modes: ["fast", "balanced"],
    /** Credits per image by generation_mode at 1k (docs.fashn.ai, tryon-max). */
    credits: { fast: 1, balanced: 2, quality: 3 },
  },
  removeBackground: {
    provider: "fashn",
    models: () => ["background-remove"],
    timeoutMs: 60_000,
    settings: { return_base64: true },
    credits: 1,
  },
  /** One person, whole, from the top of the head to the shoes: MediaPipe Pose on Praxis's own service. */
  detectPose: {
    provider: "ai",
    models: () => ["pose_landmarker_full"],
    timeoutMs: 20_000,
    usdPerCall: 0,
    settings: {},
  },
  /**
   * The body templates (scripts/body-templates.mjs, run once by hand, never by a job): one man for each
   * build and height band, from words alone.
   */
  drawTemplate: {
    provider: "fal",
    models: () => [NANO_BANANA_TEXT],
    timeoutMs: 120_000,
    usdPerImage: { "1K": 0.04, "2K": 0.06 },
    settings: { num_images: 1, aspect_ratio: "9:16", resolution: "1K", output_format: "jpeg", sync_mode: true, safety_tolerance: "4" },
  },
  /** The background plates (scripts/scene-plates.mjs, run by hand): two empty scenes a call, from words alone, 3:4. */
  drawPlate: {
    provider: "fal",
    models: () => [NANO_BANANA_TEXT],
    timeoutMs: 120_000,
    usdPerImage: { "1K": 0.04, "2K": 0.06 },
    settings: { num_images: 2, aspect_ratio: "3:4", resolution: "1K", output_format: "jpeg", sync_mode: true, safety_tolerance: "4" },
  },
  /** Him cut out of the dressed picture, for IC-Light: BiRefNet on Praxis's own ai service (POST /cutout). Free. */
  cutOutPerson: {
    provider: "ai",
    models: () => ["birefnet"],
    timeoutMs: 90_000,
    usdPerCall: 0,
    settings: {},
  },

  /* ---- Options to test against the picks (docs/ai-engine.md); used by scripts/eval-ai-engine.mjs only. ---- */

  /** FASHN Model Create with his selfie as the face reference: the avatar, instead of Nano Banana. */
  createModel: {
    provider: "fashn",
    models: () => ["model-create"],
    timeoutMs: 120_000,
    settings: { aspect_ratio: "9:16", resolution: "1k", generation_mode: "fast", face_reference_mode: "match_base", num_images: 1, output_format: "jpeg", return_base64: true },
    /** Credits an image by generation_mode at 1k, plus faceReference for the face. */
    credits: { fast: 1, balanced: 2, quality: 3 },
    faceReferenceCredits: 3,
  },
  /** Nano Banana 2.1 edit, every piece in one call: the avatar and each piece's picture. */
  dressInOne: {
    provider: "fal",
    models: () => [NANO_BANANA],
    timeoutMs: 120_000,
    usdPerImage: { "1K": 0.04, "2K": 0.06 },
    settings: { num_images: 1, aspect_ratio: "auto", resolution: "1K", output_format: "jpeg", sync_mode: true },
  },
  /** FLUX Virtual Try-On on fal: the avatar and one composite of every piece. */
  fluxTryOn: {
    provider: "fal",
    models: () => [FLUX_VTO],
    timeoutMs: 120_000,
    usdFirstInputMp: 0.0375,
    usdPerMp: 0.005,
    /** The person picture may be up to 2 MP and the garment 1 MP; Praxis sends at most these. */
    maxPersonMp: 1,
    maxGarmentMp: 1,
    settings: { output_format: "jpeg", sync_mode: true, enable_safety_checker: true },
  },
  /** IC-Light v2: the dressed picture relit for the venue and time of day, instead of Nano Banana. */
  relight: {
    provider: "fal",
    models: () => [IC_LIGHT],
    timeoutMs: 120_000,
    usdPerMp: 0.1,
    /** The output size isn't settable by a listed value; counted at 2 MP so the estimate isn't short. */
    assumedMp: 2,
    settings: { num_images: 1, output_format: "jpeg", sync_mode: true },
  },

  /** How alike two faces are: YuNet finds them, SFace compares them, on Praxis's own ai service. */
  compareFaces: {
    provider: "ai",
    models: () => ["sface_2021dec"],
    timeoutMs: 20_000,
    usdPerCall: 0,
    settings: {},
  },
};

/** The list price of one call of a capability with these inputs, before headroom. */
export function listPriceUsd(capability, input = {}) {
  const cap = CAPABILITIES[capability];
  if (!cap) return 0;
  switch (capability) {
    case "drawTemplate":
      return cap.usdPerImage[cap.settings.resolution];
    case "drawPlate":
      return cap.usdPerImage[cap.settings.resolution] * Number(input.count ?? cap.settings.num_images);
    case "drawBodies": {
      const n = Number(input.count ?? cap.settings.num_images);
      return cap.usdPerImage[cap.settings.resolution] * n;
    }
    case "placeInScene":
      return cap.usdPerImage[input.resolution === "2K" ? "2K" : "1K"];
    case "tryOnGarment":
      return cap.usdPerImage;
    case "tryOnShoes":
      return (cap.credits[input.mode === "balanced" ? "balanced" : "fast"] ?? 2) * PROVIDERS.fashn.usdPerCredit;
    case "removeBackground":
      return cap.credits * PROVIDERS.fashn.usdPerCredit;
    case "createModel":
      return (cap.credits[cap.settings.generation_mode] + cap.faceReferenceCredits) * cap.settings.num_images * PROVIDERS.fashn.usdPerCredit;
    case "dressInOne":
      return cap.usdPerImage[cap.settings.resolution];
    case "fluxTryOn":
      // Two inputs (him at most 1 MP, the composite at most 1 MP) and an output the size of him.
      return cap.usdFirstInputMp + cap.usdPerMp * (cap.maxGarmentMp + cap.maxPersonMp);
    case "relight":
      return cap.usdPerMp * cap.assumedMp;
    default:
      return cap.usdPerCall ?? 0;
  }
}

/** The most a call may cost: what a job holds before it starts. */
export const estimateUsd = (capability, input = {}) => Math.round(listPriceUsd(capability, input) * ESTIMATE_HEADROOM * 10000) / 10000;

/**
 * Jobs (runner.mjs). Each kind has an overall deadline; each stage a hard cap (capMs) and the time it
 * usually takes (expectMs). A stage starts only if its own expected time and that of every stage after it
 * still fit before the deadline. The page waits a little longer than the deadline (src/core/tryon.ts).
 */
export const JOBS = {
  /** How long a finished job, and its pictures, stay in memory. */
  ttlMs: 30 * 60_000,
  /** Reruns of a stage after a retryable error, each after a doubling pause. */
  retries: 2,
  backoffMs: 1500,
  /** How often the page asks how a job is going. */
  pollMs: 1000,
  /** Jobs one account (or, with open access, one network address) may start in a day. */
  accountDailyCap: 10,
  /** In stand-in mode nothing is paid: the caps are this, unless AI_ENGINE_* say otherwise. */
  standinCapsUsd: 100,
  /**
   * The face match (SFace's cosine × 100) a drawn body, or a finished try-on, needs against his photo.
   * Provisional: on the library photographs one man against another scored 34 to 54 and the same man, cropped
   * and shrunk, 86 to 91 (2026-12-12). To be set from real, consenting selfies with scripts/eval-ai-engine.mjs.
   */
  minSimilarity: 65,
  /** The avatar's own settings (pipelines.mjs, the avatar). */
  avatar: {
    /** Drawings per call: one Nano Banana call, at 9:16. */
    count: 4,
    /** The drawings he picks from: the best this many that pass every check. */
    keep: 2,
    /** When none pass, draw this many more times before asking for a new photo. */
    redraws: 1,
    /** MediaPipe Pose: a landmark counts as seen at this visibility (0 to 1). */
    minVisibility: 0.5,
    /** How close to the picture's edge a landmark may be (a share of its height): head and shoes inside. */
    edgeMargin: 0.01,
    /**
     * The top of the head is this many nose-to-shoulder lengths above the nose. 0.6 from MediaPipe Pose on
     * Praxis's twelve full-length library photographs (1.0 called ten of them cropped; one with its head
     * really cut off still fails).
     */
    headTopFactor: 0.6,
    /** The face crop sent to the face match: this many times the ear-to-ear width, at full resolution. */
    faceCropScale: 2.6,
    /** A crop smaller than this goes whole: the face match needs some pixels around the face. */
    minFaceCropPx: 80,
  },
  kinds: {
    avatar: {
      deadlineMs: 150_000,
      stages: {
        check: { capMs: 30_000, expectMs: 6_000 },
        describe: { capMs: 25_000, expectMs: 2_000 },
        draw: { capMs: 90_000, expectMs: 35_000 },
        score: { capMs: 60_000, expectMs: 15_000 },
      },
    },
    /** One of his wardrobe photos made try-on ready (garments.mjs): check, then cut out, then keep. */
    garment: {
      deadlineMs: 90_000,
      stages: {
        check: { capMs: 30_000, expectMs: 5_000 },
        cutout: { capMs: 60_000, expectMs: 12_000 },
        keep: { capMs: 15_000, expectMs: 1_000 },
      },
    },
    tryon: {
      deadlineMs: 300_000,
      // A check that finds a stage's bad luck reruns that stage, at most this many times...
      reruns: 1,
      // ...except the scene, which is tried three ways: the other plate, then the other engine (SCENES).
      stageReruns: { venue: 2 },
      stages: {
        trousers: { capMs: 60_000, expectMs: 17_000 },
        // The shirt under a jacket, put on before it.
        inner: { capMs: 60_000, expectMs: 17_000 },
        top: { capMs: 60_000, expectMs: 17_000 },
        shoes: { capMs: 45_000, expectMs: 12_000 },
        // IC-Light's route cuts him out on the ai service first (tens of seconds on a CPU).
        venue: { capMs: 120_000, expectMs: 15_000 },
        check: { capMs: 30_000, expectMs: 6_000 },
      },
    },
  },
};

/**
 * SHOES_IN_SCENE=true: the cheaper try-on route. It skips Try-On Max, and the venue step (Nano Banana 2.1)
 * draws the shoes from their cut-out. Off by default: Try-On Max puts the shoes on.
 */
export const shoesInScene = (env = process.env) => env.SHOES_IN_SCENE === "true";

/**
 * The stacks scripts/eval-ai-engine.mjs compares on the real providers: the picks in docs/ai-engine.md, then
 * each option marked there as one to test, changing one step from the picks. Each step names a way to do it:
 *   avatar  nanoBanana (the pick) | modelCreate
 *   dress   fashnLayers (the pick: FASHN v1.6 for each layer, Try-On Max for the shoes) | tryOnMax (Try-On Max
 *           for every piece) | oneCallNano | oneCallFlux
 *   venue   nanoBanana (the pick) | icLight
 * A stack with `unavailable` is listed and never run.
 */
export const STACKS = [
  { id: "picks", pick: true, label: "The picks", avatar: "nanoBanana", dress: "fashnLayers", venue: "nanoBanana" },
  { id: "avatar-model-create", test: true, label: "FASHN Model Create for the avatar", avatar: "modelCreate", dress: "fashnLayers", venue: "nanoBanana" },
  { id: "dress-tryon-max", test: true, label: "Try-On Max for every piece", avatar: "nanoBanana", dress: "tryOnMax", venue: "nanoBanana" },
  { id: "one-call-nano-banana", test: true, label: "One call for clothes and shoes: Nano Banana 2.1", avatar: "nanoBanana", dress: "oneCallNano", venue: "nanoBanana" },
  { id: "one-call-flux-vto", test: true, label: "One call for clothes and shoes: FLUX Virtual Try-On", avatar: "nanoBanana", dress: "oneCallFlux", venue: "nanoBanana" },
  { id: "one-call-pruna", test: true, label: "One call for clothes and shoes: Pruna", avatar: "nanoBanana", dress: "oneCallPruna", venue: "nanoBanana", unavailable: "no Pruna endpoint with a published schema was found (fal.ai, 2026-12-11)" },
  { id: "venue-ic-light", test: true, label: "IC-Light v2 for the venue", avatar: "nanoBanana", dress: "fashnLayers", venue: "icLight" },
];

/**
 * The scene step (docs/ai-engine.md, "Scenes"). Nano Banana 2.1 edit puts the dressed man into a background
 * plate; SCENE_ENGINE=iclight cuts him out, stands him on the plate and relights him with IC-Light v2 instead.
 * A scene that fails the check is tried with the other plate, then with the other engine, then given up.
 */
export const SCENES = {
  engines: ["nanobanana", "iclight"],
  /** The approved plates, two a scene: <OCCASION>-<VENUE>-<TIME>-<1|2>.jpg (scripts/scene-plates.mjs). */
  platesDir: new URL("./plates/", import.meta.url),
  platesPerScene: 2,
  /** Where he stands on a plate (IC-Light's route): his height as a share of the plate's, and his feet. */
  standHeight: 0.8,
  feetAt: 0.95,
  /** The tries, in order: [plate index, engine index in `engines` starting from SCENE_ENGINE]. */
  tries: [
    [0, 0],
    [1, 0],
    [0, 1],
  ],
};

/** Which engine sets the scene first: SCENE_ENGINE=iclight, or Nano Banana 2.1. */
export const sceneEngine = (env = process.env) => ((env.SCENE_ENGINE ?? "").trim().toLowerCase() === "iclight" ? "iclight" : "nanobanana");

/**
 * The prompt templates for scenes. {setting}, {light}, {camera}, {plateCamera}, {region}, {never},
 * {noOtherPeople} and {noPeople} come from the scene spec (server/providers/scene.mjs).
 */
export const SCENE_PROMPTS = {
  /** An empty background plate, from words alone. */
  plate: [
    "A photograph of an empty scene, ready for a man to be placed in it: {setting}.",
    "{light}",
    "{plateCamera}",
    "{region}",
    "Portrait 3:4. A real photograph: natural materials, sharp focus, believable scale.",
    "{noPeople} {never}",
  ],
  /** Nano Banana 2.1 edit: image 1 the dressed man, image 2 the plate (and image 3 his shoes, when the scene draws them). */
  place: [
    "Image 1 is a full-length photo of a man. Image 2 is an empty scene: {setting}.",
    "Put the man from image 1 into the scene of image 2. Keep his face, body, pose, clothes and shoes exactly as they are in image 1: change nothing about him but the light.",
    "{shoes}",
    "Stand him in the centre foreground at the right scale for the scene, his feet on the ground, with a soft contact shadow under his shoes.",
    "Relight him to match the scene's light. {light}",
    "Keep the scene of image 2 as it is. {camera}",
    "{noOtherPeople} {never}",
  ],
  /** The same without a plate (none approved yet): the scene is drawn from the words. */
  placeWords: [
    "Image 1 is a full-length photo of a man. Keep this same man exactly as he is: the same face, hair, skin tone, body, pose, clothes and shoes. Change only the background and the light.",
    "{shoes}",
    "Set him in {setting}.",
    "{region}",
    "Relight him to match the scene's light. {light}",
    "{camera}",
    "{noOtherPeople} {never}",
  ],
  /** Shoes the scene draws (SHOES_IN_SCENE=true): the extra picture is named last. */
  shoes: "He wears the shoes shown in image {n}, in place of the ones in image 1.",
  /** IC-Light v2: him already standing on the plate; only the light changes. */
  relight: ["A man standing in {setting}.", "{light}", "Keep the background as it is. {noOtherPeople} {never}"],
};

