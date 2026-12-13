/**
 * A free stand-in for every AI provider: fal, FASHN, Google Gemini and Praxis's own ai service. Nothing is sent
 * anywhere and nothing is paid. Each provider lives under its own path, in the shape of its real API:
 *
 *   /fal/<endpoint-id>                         fal's synchronous run (Nano Banana, FASHN v1.6)
 *   /fashn/v1/run, /fashn/v1/status/<id>       FASHN's run and status (Try-On Max, Background Remove)
 *   /gemini/models, /gemini/models/<m>:generateContent
 *   /ai/pose?for=photo|candidate               Praxis's own ai service, MediaPipe Pose (services/ai/app/pose.py):
 *                                              "photo" answers a head-and-shoulders selfie, "candidate" a man
 *                                              standing whole in the picture
 *   /ai/cutout                                 the ai service's cut-out (BiRefNet): the picture back as a PNG
 *   /ai/face/compare                           the ai service's face match (services/ai/app/face.py); its
 *                                              answers are queued as "face", apart from the pose's
 *
 * The engine (server/engine) uses it when AI_ENGINE is not "real", at AI_ENGINE_STANDIN_URL (default
 * http://127.0.0.1:4199). The old try-on path still works against it too:
 *   GEMINI_API_BASE=http://127.0.0.1:4199/gemini FAL_API_BASE=http://127.0.0.1:4199/fal
 *
 * What each call answers is chosen per provider, in order, then "ok" when nothing is queued:
 *   ok, refuse, 400, 401, 403-balance, 404, 429, 429-limit0, 503, slow, link
 * Errors use each provider's own documented shape (fal { detail }, FASHN { error, message }, Gemini
 * { error: { code, message, status } }, the ai service { detail }). "refuse" is a content-policy refusal
 * (the face match: no face found in the source). "slow" answers after STANDIN_SLOW_MS. "link" sends a picture link on
 * this server instead of the picture in the answer.
 *
 *   curl -X POST localhost:4199/__standin/outcomes -d '{"provider":"gemini","outcomes":["429","ok"]}'
 *   curl localhost:4199/__standin/calls                 what was called (never what was sent)
 *   curl -X DELETE localhost:4199/__standin/outcomes    clears the queues and the calls
 *
 * The old modes still work for the whole run:
 *   STANDIN=noface   the selfie check finds no clear face
 *   STANDIN=child    the selfie check says not an adult
 *   STANDIN=notme    the drawn body never matches the selfie, and faces never match
 *   STANDIN_DELAY_MS=8000   each call takes this long (default 2000 from the command line, 0 in tests)
 *
 * Its pictures are a Praxis library photograph, obviously not the customer: this checks the flow,
 * the waiting, the answers and the money, not the picture.
 */
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";

export const OUTCOMES = ["ok", "refuse", "400", "401", "403-balance", "404", "429", "429-limit0", "503", "slow", "link"];
export const PROVIDER_NAMES = ["fal", "fashn", "gemini", "ai"];

const PICTURE = readFileSync(fileURLToPath(new URL("../public/images/date_sharper_01.jpg", import.meta.url)));
const PICTURE_URL = `data:image/jpeg;base64,${PICTURE.toString("base64")}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Each provider's errors, in its own documented shape. */
const ERRORS = {
  fal: {
    refuse: [422, { detail: [{ loc: ["body", "image_urls"], msg: "The content could not be processed because it contained material flagged by a content checker.", type: "content_policy_violation", url: "https://fal.ai/docs/errors#content_policy_violation" }] }],
    400: [400, { detail: "Bad request", error_type: "bad_request" }],
    401: [401, { detail: "Authentication is required to access this application." }],
    "403-balance": [403, { detail: "User is locked. Reason: Exhausted balance. Top up your balance at fal.ai/dashboard/billing." }],
    404: [404, { detail: "Application not found" }],
    429: [429, { detail: "Rate limit exceeded. Please try again later." }],
    "429-limit0": [429, { detail: "Quota exceeded for this endpoint, limit: 0" }],
    503: [503, { detail: "Runner scheduling failure", error_type: "runner_scheduling_failure" }],
  },
  fashn: {
    400: [400, { error: "BadRequest", message: "Invalid request format" }],
    401: [401, { error: "UnauthorizedAccess", message: "Unauthorized: Invalid token" }],
    "403-balance": [403, { error: "Forbidden", message: "Insufficient balance: top up your credits" }],
    404: [404, { error: "NotFound", message: "Resource not found" }],
    429: [429, { error: "RateLimitExceeded", message: "Too many requests" }],
    "429-limit0": [429, { error: "OutOfCredits", message: "No credits remaining" }],
    503: [503, { error: "ServiceUnavailable", message: "Service unavailable" }],
  },
  gemini: {
    400: [400, { error: { code: 400, message: "Request contains an invalid argument.", status: "INVALID_ARGUMENT" } }],
    401: [401, { error: { code: 401, message: "API key not valid. Please pass a valid API key.", status: "UNAUTHENTICATED" } }],
    "403-balance": [403, { error: { code: 403, message: "The billing account for this project is locked or has no balance.", status: "PERMISSION_DENIED" } }],
    404: [404, { error: { code: 404, message: "This model is not found for API version v1beta, or is not supported for generateContent.", status: "NOT_FOUND" } }],
    // Google's real 429 mentions billing: the engine must still read it as a rate limit.
    429: [429, { error: { code: 429, message: "You exceeded your current quota, please check your plan and billing details.", status: "RESOURCE_EXHAUSTED" } }],
    "429-limit0": [429, { error: { code: 429, message: "Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: gemini-2.5-flash. Please check your plan and billing details.", status: "RESOURCE_EXHAUSTED" } }],
    503: [503, { error: { code: 503, message: "The model is overloaded. Please try again later.", status: "UNAVAILABLE" } }],
  },
  // Praxis's ai service is FastAPI: { detail }.
  ai: {
    400: [400, { detail: "No image was sent." }],
    404: [404, { detail: "Not Found" }],
    refuse: [422, { detail: "not a readable image" }],
    503: [503, { detail: "The pose model is not loaded on this server." }],
  },
  face: {
    400: [400, { detail: "The source picture isn't base64." }],
    404: [404, { detail: "Not Found" }],
    503: [503, { detail: "The face models are not loaded on this server." }],
  },
};

/** A pose answer in the ai service's shape: one man, whole ("candidate"), or head and shoulders ("photo"). */
export function poseAnswer(kind = "candidate") {
  const at = (x, y, visibility = 0.99) => ({ x, y, visibility });
  const whole = kind !== "photo";
  const keypoints = whole
    ? {
        nose: at(0.5, 0.13), left_eye: at(0.52, 0.12), right_eye: at(0.48, 0.12), left_ear: at(0.54, 0.13), right_ear: at(0.46, 0.13),
        left_shoulder: at(0.6, 0.2), right_shoulder: at(0.4, 0.2), left_hip: at(0.56, 0.5), right_hip: at(0.44, 0.5),
        left_ankle: at(0.55, 0.9), right_ankle: at(0.45, 0.9), left_heel: at(0.55, 0.92), right_heel: at(0.45, 0.92), left_foot_index: at(0.56, 0.94), right_foot_index: at(0.44, 0.94),
      }
    : {
        nose: at(0.5, 0.45), left_eye: at(0.57, 0.38), right_eye: at(0.43, 0.38), left_ear: at(0.65, 0.42), right_ear: at(0.35, 0.42),
        left_shoulder: at(0.8, 0.95, 0.7), right_shoulder: at(0.2, 0.95, 0.7), left_hip: at(0.6, 1.6, 0.01), right_hip: at(0.4, 1.6, 0.01),
        left_ankle: at(0.55, 2.6, 0.01), right_ankle: at(0.45, 2.6, 0.01), left_heel: at(0.55, 2.7, 0.01), right_heel: at(0.45, 2.7, 0.01), left_foot_index: at(0.56, 2.7, 0.01), right_foot_index: at(0.44, 2.7, 0.01),
      };
  const ys = Object.values(keypoints).map((k) => k.y);
  const xs = Object.values(keypoints).map((k) => k.x);
  return { width: 768, height: 1365, persons: 1, poses: [{ box: { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }, keypoints }], ms: 1 };
}

/**
 * A call's plain settings, for tests to read: the category, mode, resolution and the like, and how many
 * pictures it sent. Never a picture, a prompt or anything else from the body.
 */
const SETTING_KEYS = ["category", "mode", "garment_photo_type", "resolution", "num_images", "aspect_ratio", "generation_mode"];
function settingsOf(body) {
  const from = body?.inputs && typeof body.inputs === "object" ? body.inputs : body ?? {};
  const out = Object.fromEntries(SETTING_KEYS.filter((k) => typeof from[k] === "string" || typeof from[k] === "number").map((k) => [k, from[k]]));
  if (Array.isArray(from.image_urls)) out.images = from.image_urls.length;
  return out;
}

/** An answer that fits a Gemini schema: true, the first listed value, empty lists. */
export function answerFor(schema) {
  switch (schema?.type) {
    case "OBJECT":
      return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, v]) => [k, answerFor(v)]));
    case "ARRAY":
      return [];
    case "BOOLEAN":
      return true;
    case "NUMBER":
    case "INTEGER":
      return 1;
    case "STRING":
      return schema.enum?.[0] ?? "ok";
    default:
      return null;
  }
}

/**
 * The stand-in as a server, not yet listening. `queue(provider, ...outcomes)` chooses the next answers
 * ("*" for any provider; an outcome may be { kind, answer } to give Gemini's exact JSON). `calls` lists
 * what was called, never what was sent.
 */
export function createStandin({ mode = process.env.STANDIN ?? "pass", delayMs = 0, slowMs = Number(process.env.STANDIN_SLOW_MS ?? 8000), log = () => {} } = {}) {
  const queues = new Map();
  const calls = [];
  const jobs = new Map();
  let jobCount = 0;

  const next = (provider) => {
    const item = queues.get(provider)?.shift() ?? queues.get("*")?.shift() ?? "ok";
    return typeof item === "string" ? { kind: item } : { kind: item.kind ?? "ok", answer: item.answer };
  };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      const path = (req.url ?? "").split("?")[0];
      const origin = `http://${req.headers.host}`;
      const send = (status, value, headers = {}) => res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(value));
      let body = {};
      try {
        // The pose route takes a picture's bytes; everything else is JSON.
        body = chunks.length && !String(req.headers["content-type"] ?? "").startsWith("image/") ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      } catch {
        return send(400, { error: "not JSON" });
      }
      const picture = (link) => (link ? `${origin}/__standin/picture.jpg` : PICTURE_URL);

      /* ---- control */
      if (path === "/__standin/picture.jpg") return res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": PICTURE.length }).end(PICTURE);
      if (path === "/__standin/calls") return send(200, { calls });
      if (path === "/__standin/outcomes" && req.method === "DELETE") return reset(), send(200, { ok: true });
      if (path === "/__standin/outcomes" && req.method === "POST") {
        queue(body.provider ?? "*", ...(Array.isArray(body.outcomes) ? body.outcomes : []));
        return send(200, { ok: true });
      }

      const named = PROVIDER_NAMES.find((p) => path === `/${p}` || path.startsWith(`/${p}/`));
      // The ai service's face match has its own queue, so a test can line up face scores apart from poses.
      const provider = named === "ai" && path.startsWith("/ai/face/") ? "face" : named;
      if (!provider) return send(404, { error: "not a stand-in route" });
      if (provider === "gemini" && path === "/gemini/models") {
        return send(200, { models: ["gemini-3-pro-image-preview", "gemini-2.5-flash", "gemini-3.5-flash-lite"].map((n) => ({ name: `models/${n}`, supportedGenerationMethods: ["generateContent"] })) });
      }

      // A FASHN status call answers the job it belongs to; it takes no outcome of its own.
      const status = /^\/fashn\/v1\/status\/([^/]+)$/.exec(path);
      if (status) {
        const job = jobs.get(decodeURIComponent(status[1]));
        if (!job) return send(404, ERRORS.fashn[404][1]);
        job.polls += 1;
        if (job.polls === 1) return send(200, { id: job.id, status: "processing", output: null, error: null });
        if (job.kind === "refuse") return send(200, { id: job.id, status: "failed", output: null, error: { name: "ContentModerationError", message: "The image was flagged by content moderation." } });
        return send(200, { id: job.id, status: "completed", output: [picture(job.kind === "link")], error: null }, { "x-fashn-credits-used": String(job.credits) });
      }

      const { kind, answer } = next(provider);
      const model = provider === "face" ? "sface" : provider === "ai" ? "pose" : provider === "fal" ? path.slice("/fal/".length) : provider === "gemini" ? decodeURIComponent(path.split("/").pop() ?? "").replace(/:generateContent$/, "") : String(body.model_name ?? "");
      calls.push({ provider, method: req.method, path, model, outcome: kind, settings: settingsOf(body) });
      await wait(delayMs + (kind === "slow" ? slowMs : 0));
      const error = ERRORS[provider][kind];
      if (error) return send(error[0], error[1]);
      const link = kind === "link";

      if (provider === "ai") {
        // BiRefNet's cut-out (services/ai/app/main.py, POST /cutout): a PNG of the picture sent, with a clear background.
        if (path === "/ai/cutout") {
          log("ai: cuts him out");
          const png = await sharp(Buffer.concat(chunks)).ensureAlpha().png().toBuffer();
          return res.writeHead(200, { "Content-Type": "image/png", "X-Model": "birefnet" }).end(png);
        }
        if (path !== "/ai/pose") return send(404, ERRORS.ai[404][1]);
        const purpose = new URL(req.url ?? "/", origin).searchParams.get("for") === "photo" ? "photo" : "candidate";
        log(`ai: pose (${purpose})`);
        return send(200, answer ?? poseAnswer(purpose));
      }

      if (provider === "fal") {
        if (!Array.isArray(body.image_urls) && !body.model_image && typeof body.prompt === "string") {
          const n = Number(body.num_images) || 1;
          log("fal: draws a body template");
          return send(200, { images: Array.from({ length: n }, (_, i) => ({ url: picture(link), content_type: "image/jpeg", file_name: `template_${i}.jpg` })), description: "", usage: { cost: Math.round(0.04 * n * 10000) / 10000 } });
        }
        if (Array.isArray(body.image_urls)) {
          const n = Number(body.num_images) || 1;
          log(`fal: draws ${n} (${String(body.prompt ?? "").match(/His body: [^\n]*/)?.[0] ?? "an edit"})`);
          return send(200, { images: Array.from({ length: n }, (_, i) => ({ url: picture(link), content_type: "image/jpeg", file_name: `standin_${i}.jpg` })), description: "", usage: { cost: Math.round((body.resolution === "2K" ? 0.06 : 0.04) * n * 10000) / 10000 } });
        }
        // FASHN v1.6 (model_image), FLUX Virtual Try-On (human_image_url), IC-Light (image_url): the picture back.
        log(body.category ? `fal: puts on the ${body.category}` : body.human_image_url ? "fal: FLUX try-on" : "fal: relights");
        return send(200, { images: [{ url: link ? picture(true) : (body.model_image ?? body.human_image_url ?? body.image_url ?? PICTURE_URL), content_type: "image/jpeg" }] });
      }

      if (provider === "fashn") {
        if (path !== "/fashn/v1/run") return send(404, ERRORS.fashn[404][1]);
        const id = `standin_${(jobCount += 1)}`;
        const byMode = { fast: 1, balanced: 2, quality: 3 };
        const credits =
          body.model_name === "tryon-max"
            ? byMode[body.inputs?.generation_mode ?? "balanced"] ?? 2
            : body.model_name === "model-create"
              ? (byMode[body.inputs?.generation_mode ?? "fast"] ?? 1) + (body.inputs?.face_reference ? 3 : 0)
              : 1;
        jobs.set(id, { id, kind, credits, polls: 0 });
        log(`fashn: ${body.model_name}`);
        return send(200, { id, error: null });
      }

      if (provider === "gemini") {
        if (kind === "refuse") return send(200, { promptFeedback: { blockReason: "SAFETY" } });
        const schema = body.generationConfig?.responseSchema;
        if (!schema) {
          log("gemini: draws the body");
          return send(200, { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/jpeg", data: PICTURE.toString("base64") } }] } }] });
        }
        let verdict = answer ?? answerFor(schema);
        if (answer === undefined && schema.properties?.adult && schema.properties?.faceClear) verdict = { onePerson: true, faceClear: mode !== "noface", adult: mode !== "child" };
        if (answer === undefined && schema.properties?.samePerson) verdict = { samePerson: mode !== "notme", fullLength: true, onePerson: true, plainClothes: true, plausibleAnatomy: true, problems: mode === "notme" ? ["the face is a different man"] : [] };
        log(`gemini: ${model} checks`);
        return send(200, { candidates: [{ content: { parts: [{ text: JSON.stringify(verdict) }] }, finishReason: "STOP" }] });
      }

      // The face match. A queued { kind: "ok", answer: { similarity } } gives that score (a drifted face: a low
      // one); "refuse" is a source with no face.
      if (path !== "/ai/face/compare") return send(404, ERRORS.face[404][1]);
      if (kind === "refuse") return send(200, { similarity: 0, cosine: 0, sourceFace: false, targetFaces: 0, ms: 1 });
      const similarity = typeof answer?.similarity === "number" ? answer.similarity : mode === "notme" ? 30 : 92.5;
      log(`ai: face match ${similarity}`);
      return send(200, { similarity, cosine: similarity / 100, sourceFace: true, targetFaces: 1, ms: 1 });
    });
  });

  function queue(provider, ...outcomes) {
    if (!queues.has(provider)) queues.set(provider, []);
    queues.get(provider).push(...outcomes);
  }
  function reset() {
    queues.clear();
    calls.length = 0;
    jobs.clear();
  }

  return { server, queue, reset, calls };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.STANDIN_PORT ?? 4199);
  const mode = process.env.STANDIN ?? "pass";
  const { server } = createStandin({ mode, delayMs: Number(process.env.STANDIN_DELAY_MS ?? 2000), log: (line) => console.log(line) });
  server.listen(port, "127.0.0.1", () => console.log(`AI stand-in on http://127.0.0.1:${port} (${mode})`));
}
