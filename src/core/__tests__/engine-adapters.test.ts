/**
 * The AI engine's nine adapters (server/engine/adapters.mjs) against the stand-in gateway
 * (scripts/tryon-standin.mjs), for every outcome it can give. Every call goes through a fetcher that
 * refuses any host but this machine: no test here can reach a real provider or cost anything.
 */
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { createStandin, OUTCOMES } from "../../../scripts/tryon-standin.mjs";
// @ts-expect-error plain JavaScript module
import { createAdapters } from "../../../server/engine/adapters.mjs";
// @ts-expect-error plain JavaScript module
import { GEMINI_MODELS, estimateUsd } from "../../../server/engine/config.mjs";
// @ts-expect-error plain JavaScript module
import { pictureFrom } from "../../../server/engine/http.mjs";

type Result = { output: unknown; costUsd: number; model: string; capability: string; mode: string; ms: number };
type Failure = { code: string; status: number | null; reason: string; retryable: boolean; message: string; costUsd: number };
type Adapters = Record<string, (input: Record<string, unknown>, ctx?: Record<string, unknown>) => Promise<Result>> & { mode: string; billable: boolean };

const PICTURE = readFileSync(new URL("../../../public/images/date_sharper_01.jpg", import.meta.url));
const standin = createStandin({ slowMs: 60 });
let env: Record<string, string> = {};
/** What was sent, for checking the request shapes: kept in memory for this test only. */
let sent: { url: string; body: Record<string, unknown> | null }[] = [];

/** Only this machine: anything else fails the test loudly. */
const localOnly = (url: string | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  if (u.hostname !== "127.0.0.1") throw new Error(`a test tried to reach ${u.hostname}`);
  let body: Record<string, unknown> | null = null;
  try {
    body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
  } catch {
    body = null;
  }
  sent.push({ url: u.pathname, body });
  return fetch(url, init);
};
const adapters = (): Adapters => createAdapters({ env, fetcher: localOnly });

beforeAll(async () => {
  await new Promise<void>((r) => standin.server.listen(0, "127.0.0.1", r));
  env = { AI_ENGINE_STANDIN_URL: `http://127.0.0.1:${(standin.server.address() as AddressInfo).port}` };
});
afterAll(() => new Promise((r) => standin.server.close(r)));
beforeEach(() => {
  standin.reset();
  sent = [];
});

const isPicture = (b: unknown) => Buffer.isBuffer(b) && b[0] === 0xff && b[1] === 0xd8;

/** Each capability, its provider, an input, and how to recognise a good answer. */
const CASES: { name: string; provider: string; input: Record<string, unknown>; ok: (out: unknown) => boolean }[] = [
  { name: "judgePhoto", provider: "gemini", input: { photo: PICTURE }, ok: (o) => (o as { adult: boolean }).adult === true },
  { name: "judgeImage", provider: "gemini", input: { images: [PICTURE, PICTURE], question: "Same man?", schema: { type: "OBJECT", properties: { same: { type: "BOOLEAN" } }, required: ["same"] } }, ok: (o) => (o as { same: boolean }).same === true },
  { name: "classifyPiece", provider: "gemini", input: { image: PICTURE }, ok: (o) => ["top", "outer", "bottom", "shoes", "other"].includes((o as { slot: string }).slot) },
  { name: "drawBodies", provider: "fal", input: { selfie: PICTURE, template: PICTURE, prompt: "full length" }, ok: (o) => Array.isArray(o) && o.length === 4 && o.every(isPicture) },
  { name: "placeInScene", provider: "fal", input: { picture: PICTURE, prompt: "a rooftop at night", resolution: "2K" }, ok: isPicture },
  { name: "tryOnGarment", provider: "fal", input: { model: PICTURE, garment: PICTURE, category: "bottoms" }, ok: isPicture },
  { name: "tryOnShoes", provider: "fashn", input: { model: PICTURE, shoes: PICTURE }, ok: isPicture },
  { name: "removeBackground", provider: "fashn", input: { image: PICTURE }, ok: isPicture },
];

/** What each error outcome becomes, with the status it keeps. */
const EXPECTED: Record<string, { code: string; status: number | null; retryable: boolean }> = {
  "400": { code: "validation_error", status: 400, retryable: false },
  "401": { code: "not_configured", status: 401, retryable: false },
  "403-balance": { code: "billing_required", status: 403, retryable: false },
  "404": { code: "model_unavailable", status: 404, retryable: false },
  "429": { code: "rate_limited", status: 429, retryable: true },
  "429-limit0": { code: "billing_required", status: 429, retryable: false },
  "503": { code: "provider_error", status: 503, retryable: true },
};
const REFUSAL: Record<string, { code: string; status: number | null }> = {
  fal: { code: "provider_refused", status: 422 },
  fashn: { code: "provider_refused", status: null },
  gemini: { code: "provider_refused", status: null },
};

async function failure(p: Promise<unknown>): Promise<Failure> {
  try {
    await p;
  } catch (e) {
    return e as Failure;
  }
  throw new Error("expected the call to fail");
}

/** No reason, message or log-worthy field may carry a picture. */
const clean = (e: Failure) => {
  for (const text of [e.reason, e.message]) {
    expect(text).not.toMatch(/data:image|base64,|[A-Za-z0-9+/]{64,}/);
  }
};

describe("every adapter, every stand-in outcome", () => {
  it("the stand-in offers every outcome asked for", () => {
    expect(OUTCOMES).toEqual(["ok", "refuse", "400", "401", "403-balance", "404", "429", "429-limit0", "503", "slow", "link"]);
  });

  for (const c of CASES) {
    describe(c.name, () => {
      const ctx = { pollMs: 5 };
      // Gemini moves on to the next model on a 404, so a 404 has to come from every model.
      const times = (outcome: string) => (c.provider === "gemini" && outcome === "404" ? GEMINI_MODELS.length : 1);

      for (const outcome of ["ok", "slow", "link"]) {
        it(`${outcome}: answers with a good result and its cost`, async () => {
          standin.queue(c.provider, outcome);
          const r = await adapters()[c.name](c.input, ctx);
          expect(c.ok(r.output)).toBe(true);
          expect(r.capability).toBe(c.name);
          expect(r.mode).toBe("standin");
          expect(r.costUsd).toBeGreaterThan(0);
          expect(r.costUsd).toBeLessThanOrEqual(estimateUsd(c.name, c.input));
          expect(standin.calls.find((x: { provider: string }) => x.provider === c.provider)?.outcome).toBe(outcome);
        });
      }

      it("refuse: a refusal, never retried", async () => {
        standin.queue(c.provider, "refuse");
        const e = await failure(adapters()[c.name](c.input, ctx));
        expect(e.code).toBe(REFUSAL[c.provider].code);
        expect(e.status).toBe(REFUSAL[c.provider].status);
        expect(e.retryable).toBe(false);
        clean(e);
      });

      for (const [outcome, want] of Object.entries(EXPECTED)) {
        it(`${outcome}: ${want.code}`, async () => {
          standin.queue(c.provider, ...Array(times(outcome)).fill(outcome));
          const e = await failure(adapters()[c.name](c.input, ctx));
          expect({ code: e.code, status: e.status, retryable: e.retryable }).toEqual(want);
          expect(e.reason.length).toBeGreaterThan(0);
          expect(e.reason.length).toBeLessThanOrEqual(300);
          clean(e);
        });
      }

      it("slow past its time limit: a retryable provider error", async () => {
        standin.queue(c.provider, "slow");
        const e = await failure(adapters()[c.name](c.input, { ...ctx, timeoutMs: 20 }));
        expect(e.code).toBe("provider_error");
        expect(e.retryable).toBe(true);
        expect(e.reason).toMatch(/no answer within 20 ms/);
      });
    });
  }
});

describe("the adapters' details", () => {
  it("Gemini moves on to the next model when one is gone", async () => {
    standin.queue("gemini", "404", "ok");
    const r = await adapters().judgePhoto({ photo: PICTURE });
    expect(r.model).toBe(GEMINI_MODELS[1]);
    expect(standin.calls.map((x: { model: string }) => x.model)).toEqual([GEMINI_MODELS[0], GEMINI_MODELS[1]]);
  });

  it("a Gemini rate limit doesn't move on to another model", async () => {
    standin.queue("gemini", "429");
    await failure(adapters().judgePhoto({ photo: PICTURE }));
    expect(standin.calls).toHaveLength(1);
  });

  it("sends Nano Banana four 9:16 1K pictures to draw, and FASHN v1.6 the quality mode and the category", async () => {
    const a = adapters();
    await a.drawBodies({ selfie: PICTURE, template: PICTURE, prompt: "draw" });
    await a.tryOnGarment({ model: PICTURE, garment: PICTURE, category: "tops", photoType: "flat-lay" });
    const [draw, wear] = sent.map((s) => s.body ?? {});
    expect(sent[0].url).toMatch(/\/fal\/google\/nano-banana-2\.1\/edit$/);
    expect(draw).toMatchObject({ num_images: 4, aspect_ratio: "9:16", resolution: "1K", output_format: "jpeg", sync_mode: true });
    expect((draw.image_urls as string[]).length).toBe(2);
    expect(sent[1].url).toMatch(/\/fal\/fal-ai\/fashn\/tryon\/v1\.6$/);
    expect(wear).toMatchObject({ mode: "quality", category: "tops", garment_photo_type: "flat-lay", sync_mode: true });
  });

  it("polls FASHN past processing, and counts its credits", async () => {
    const r = await adapters().tryOnShoes({ model: PICTURE, shoes: PICTURE, mode: "balanced" }, { pollMs: 5 });
    expect(sent.map((s) => s.url.replace(/standin_\d+/, "<id>"))).toEqual(["/fashn/v1/run", "/fashn/v1/status/<id>", "/fashn/v1/status/<id>"]);
    expect(sent[0].body).toMatchObject({ model_name: "tryon-max", inputs: { generation_mode: "balanced", resolution: "1k", return_base64: true } });
    expect(r.costUsd).toBe(0.15);
  });

  it("sends both pictures to Praxis's own face match, free, and answers its score", async () => {
    const sent: { url: string; body: Record<string, string> }[] = [];
    const spy = ((url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/face/")) sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return localOnly(url, init);
    }) as typeof fetch;
    const r = await createAdapters({ env, fetcher: spy }).compareFaces({ source: PICTURE, target: PICTURE });
    expect(r).toMatchObject({ output: { similarity: 92.5, sourceFace: true, targetFaces: 1 }, costUsd: 0, model: "sface_2021dec" });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toMatch(/\/ai\/face\/compare$/);
    expect(Buffer.from(sent[0].body.source, "base64").equals(PICTURE)).toBe(true);
    expect(standin.calls[0]).toMatchObject({ provider: "face", model: "sface" });
  });

  it("the face match: no face in the source is the photo's problem; the service's trouble is retried", async () => {
    standin.queue("face", "refuse", "503", "400");
    const a = adapters();
    const none = await failure(a.compareFaces({ source: PICTURE, target: PICTURE }));
    expect([none.code, none.retryable]).toEqual(["validation_error", false]);
    const down = await failure(a.compareFaces({ source: PICTURE, target: PICTURE }));
    expect([down.code, down.status, down.retryable]).toEqual(["provider_error", 503, true]);
    const bad = await failure(a.compareFaces({ source: PICTURE, target: PICTURE }));
    expect([bad.code, bad.status]).toEqual(["validation_error", 400]);
    for (const e of [none, down, bad]) clean(e);
  });

  it("counts fal's own reported cost, and the list price when a 5xx may have been charged", async () => {
    const a = adapters();
    expect((await a.placeInScene({ picture: PICTURE, prompt: "bar", resolution: "2K" })).costUsd).toBe(0.06);
    standin.queue("fal", "503");
    expect((await failure(a.tryOnGarment({ model: PICTURE, garment: PICTURE, category: "tops" }))).costUsd).toBe(0.075);
    standin.queue("fal", "400");
    expect((await failure(a.tryOnGarment({ model: PICTURE, garment: PICTURE, category: "tops" }))).costUsd).toBe(0);
  });

  it("refuses bad input before any call", async () => {
    const a = adapters();
    expect((await failure(a.tryOnGarment({ model: PICTURE, garment: PICTURE, category: "shoes" }))).code).toBe("validation_error");
    expect((await failure(a.tryOnShoes({ model: PICTURE, shoes: PICTURE, mode: "quality" }))).code).toBe("validation_error");
    expect((await failure(a.drawBodies({ selfie: PICTURE, prompt: "x", count: 5 }))).code).toBe("validation_error");
    expect((await failure(a.placeInScene({ picture: PICTURE, prompt: "x", resolution: "4K" }))).code).toBe("validation_error");
    expect((await failure(a.judgePhoto({ photo: Buffer.from("not a picture at all") }))).code).toBe("validation_error");
    expect(sent).toHaveLength(0);
  });

  it("can be stopped", async () => {
    standin.queue("fal", "slow");
    const stop = new AbortController();
    const p = adapters().tryOnGarment({ model: PICTURE, garment: PICTURE, category: "tops" }, { signal: stop.signal });
    setTimeout(() => stop.abort(), 10);
    const e = await failure(p);
    expect(e.code).toBe("cancelled");
    expect(e.retryable).toBe(false);
  });
});

describe("pictures from links", () => {
  const jpeg = async () => new Response(PICTURE, { status: 200, headers: { "content-type": "image/jpeg" } });

  it("reads a link only from the provider's own https hosts", async () => {
    const got = await pictureFrom("https://v3.fal.media/files/out.jpg", { allowedHosts: ["fal.media"], fetcher: jpeg });
    expect(isPicture(got.bytes)).toBe(true);
    for (const bad of ["https://evil.example/out.jpg", "http://v3.fal.media/out.jpg", "https://fal.media.evil.example/x.jpg", "http://127.0.0.1:1/x.jpg"]) {
      const e = await failure(pictureFrom(bad, { allowedHosts: ["fal.media"], fetcher: jpeg }));
      expect(e.code).toBe("provider_error");
      expect(e.reason).not.toMatch(/out\.jpg|x\.jpg/);
    }
  });

  it("refuses an answer with no picture, or a link that gives something else", async () => {
    expect((await failure(pictureFrom(undefined, {}))).code).toBe("provider_error");
    expect((await failure(pictureFrom("data:image/png;base64,AAAA", {}))).code).toBe("provider_error");
    const html = async () => new Response("<html>", { status: 200 });
    expect((await failure(pictureFrom("https://cdn.fashn.ai/a.png", { allowedHosts: ["cdn.fashn.ai"], fetcher: html }))).code).toBe("provider_error");
  });
});

describe("the real adapters' locks", () => {
  const never = () => {
    throw new Error("a real provider was called");
  };

  it("refuse every call while paid image calls are off, before any request", async () => {
    const a = createAdapters({ env: { AI_ENGINE: "real", FAL_KEY: "k", FASHN_API_KEY: "k", GEMINI_API_KEY: "k" }, fetcher: never });
    expect(a.billable).toBe(true);
    for (const c of CASES) {
      const e = await failure(a[c.name](c.input, { pollMs: 5 }));
      expect(e.code).toBe("billable_off");
    }
  });

  it("refuse without their keys, or without the ai service's address, before any request", async () => {
    const a = createAdapters({ env: { AI_ENGINE: "real", ALLOW_BILLABLE_IMAGES: "true" }, fetcher: never });
    for (const c of CASES) {
      const e = await failure(a[c.name](c.input, { pollMs: 5 }));
      expect(e.code).toBe("not_configured");
    }
    // The face match is free and Praxis's own: no paid-calls switch, only the service's address.
    const e = await failure(createAdapters({ env: { AI_ENGINE: "real" }, fetcher: never }).compareFaces({ source: PICTURE, target: PICTURE }));
    expect(e.code).toBe("not_configured");
    expect(e.reason).toMatch(/AI_SERVICE_URL/);
  });

  it("the stand-in must be on this machine", async () => {
    const a = createAdapters({ env: { AI_ENGINE_STANDIN_URL: "http://stand-in.example:4199" }, fetcher: never });
    expect(a.mode).toBe("standin");
    expect((await failure(a.judgePhoto({ photo: PICTURE }))).code).toBe("not_configured");
  });
});
