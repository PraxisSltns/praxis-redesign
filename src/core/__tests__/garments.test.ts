/**
 * The garment pipeline (server/engine/garments.mjs) on stand-ins: the check and its reasons, his wardrobe
 * photo as a job (kept sealed, his photo dropped), library and retailer pieces in a batch, the readiness
 * route, and the recommender's rule that a look offers See it on me only when its worn pieces are ready
 * (src/core/tryonReady.ts). Nothing reaches a real provider.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { createStandin } from "../../../scripts/tryon-standin.mjs";
// @ts-expect-error plain JavaScript module
import { createEngine, handleJobs, WARDROBE_CONSENT } from "../../../server/engine/routes.mjs";
// @ts-expect-error plain JavaScript module
import { handleGarments } from "../../../server/engine/garment-routes.mjs";
// @ts-expect-error plain JavaScript module
import { createGarmentStore, memoryGarmentRows } from "../../../server/engine/garment-store.mjs";
// @ts-expect-error plain JavaScript module
import { memoryObjects } from "../../../server/engine/avatar-store.mjs";
// @ts-expect-error plain JavaScript module
import { libraryPieces, prepareBatch, RETAKE, REASONS, verdict } from "../../../server/engine/garments.mjs";
// @ts-expect-error plain JavaScript module
import { createAdapters } from "../../../server/engine/adapters.mjs";
// @ts-expect-error plain JavaScript module
import { JOBS } from "../../../server/engine/config.mjs";
// @ts-expect-error plain JavaScript module
import { toProduct } from "../../../server/providers/catalogue.mjs";
import { fromStoreProduct } from "../catalogue/garment";
import { lookTryOnReady, loadReadiness, NOT_CONNECTED, wornPieces, type Readiness } from "../tryonReady";
import { pieceRequest } from "../wardrobeTryOn";
import { IMAGE_POLICIES, WARDROBE_TRYON_CONSENT, disclosure } from "../images";
import type { Garment } from "../contracts";

const BYTES = readFileSync(new URL("../../../public/images/date_sharper_01.jpg", import.meta.url));
const PHOTO = `data:image/jpeg;base64,${BYTES.toString("base64")}`;
const ok = (answer: Record<string, unknown>) => ({ kind: "ok", answer: { slot: "top", photoType: "flat-lay", sharp: true, whole: true, onePiece: true, problems: [], ...answer } });

type Call = { provider: string; path: string; model: string };
const standin = createStandin({ slowMs: 50 });
const lines: Record<string, unknown>[] = [];
let api: Server;
let base = "";
let env: Record<string, string> = {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let engine: any;
let objects = memoryObjects();
let garments: { store: ReturnType<typeof createGarmentStore>; durable: boolean };
const KEY = { id: "k1", key: Buffer.alloc(32, 5) };

const localOnly = ((url: string | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  if (u.hostname !== "127.0.0.1") throw new Error(`a test tried to reach ${u.hostname}`);
  return fetch(url, init);
}) as typeof fetch;

beforeAll(async () => {
  await new Promise<void>((r) => standin.server.listen(0, "127.0.0.1", r));
  env = { AI_ENGINE: "standin", AI_ENGINE_STANDIN_URL: `http://127.0.0.1:${(standin.server.address() as AddressInfo).port}` };
  const services = {
    get garments() {
      return garments;
    },
  };
  engine = await createEngine({ env, fetcher: localOnly, sleep: async () => {}, log: (f: Record<string, unknown>) => lines.push(f), settings: { ...JOBS, backoffMs: 1, providerPollMs: 5 }, services });
  api = createServer((req, res) => {
    const opts = { engine: Promise.resolve(engine), who: "acct_1" };
    void handleGarments(req, res, { garments, who: "acct_1" }).then((handled: boolean) => (handled ? undefined : handleJobs(req, res, opts)));
  });
  await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => api.close(r));
  await new Promise((r) => standin.server.close(r));
});
beforeEach(() => {
  standin.reset();
  lines.length = 0;
  objects = memoryObjects();
  garments = { store: createGarmentStore({ objects, rows: memoryGarmentRows(), key: KEY }), durable: true };
});

const calls = (provider: string) => (standin.calls as Call[]).filter((c) => c.provider === provider);
const checkJob = async (body: Record<string, unknown> = {}) => {
  const res = await localOnly(`${base}/api/jobs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "garment", photo: PHOTO, wardrobeItemId: "wardrobe_abc123", slot: "top", consentVersion: WARDROBE_CONSENT, ...body }) });
  if (res.status !== 202) return { status: res.status, body: await res.json() };
  const started = await res.json();
  await engine.runner.done(started.id);
  return { status: 202, body: await (await localOnly(`${base}/api/jobs/${started.id}`)).json(), job: await engine.runner.get(started.id) };
};

/* ------------------------------------------------------------ the check */

describe("the check", () => {
  it("sorts the slot and layer, and gives the first thing to fix", () => {
    const pass = { slot: "outer", photoType: "on-model", sharp: true, whole: true, onePiece: true };
    expect(verdict(pass)).toEqual({ ready: true, slot: "top", layer: "outer", photoType: "on-model", quality: { sharp: true, whole: true, onePiece: true }, reason: null });
    expect(verdict({ ...pass, slot: "bottom" })).toMatchObject({ ready: true, slot: "bottom", layer: null });
    expect(verdict({ ...pass, slot: "other" }).reason).toBe("not_clothing");
    expect(verdict({ ...pass, slot: "shoes" }, { expect: "top" }).reason).toBe("wrong_slot");
    expect(verdict({ ...pass, onePiece: false, whole: false, sharp: false }).reason).toBe("many_pieces");
    expect(verdict({ ...pass, whole: false, sharp: false }).reason).toBe("cut_off");
    expect(verdict({ ...pass, sharp: false }).reason).toBe("blurry");
    // Anything missing from the answer counts as a fail, never a pass.
    expect(verdict({ slot: "top" }).ready).toBe(false);
  });

  it("has a title and what to do for every reason, in UK English", () => {
    for (const r of REASONS) {
      expect(RETAKE[r].title).toBeTruthy();
      expect(RETAKE[r].hint).toBeTruthy();
    }
    expect(RETAKE.many_pieces.hint).toMatch(/Lay it flat on a plain surface/);
    expect(JSON.stringify(RETAKE)).not.toMatch(/\bcolor|center|favorite/i);
  });
});

/* ------------------------------------------------------------ his wardrobe photo */

describe("his wardrobe photo", () => {
  it("is checked, then cut out, and the cut-out is kept sealed with the piece; his photo goes", async () => {
    const { status, body, job } = await checkJob();
    expect(status).toBe(202);
    expect(body.status).toBe("succeeded");
    expect(body.stages.map((s: { name: string }) => s.name)).toEqual(["check", "cutout", "keep"]);
    expect(body.result).toMatchObject({ ready: true, slot: "top", layer: "base", photoType: "flat-lay", reason: null, retake: null });
    expect(JSON.stringify(body)).not.toMatch(/data:image|base64/);
    // Gemini first, then FASHN Background Remove.
    expect(calls("gemini")).toHaveLength(1);
    expect(calls("fashn").map((c) => c.model)).toEqual(["background-remove"]);
    expect(job.input.photo).toBeNull();

    const keys = await objects.list("garments/");
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain("acct_1");
    expect(keys[0]).not.toContain("wardrobe_abc123");
    const sealed = await objects.getBytes(keys[0]);
    expect(sealed.subarray(0, 4).toString()).toBe("PXG1");
    const cut = await garments.store.cutout("wardrobe", "wardrobe_abc123", "acct_1");
    expect(cut.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))).toBe(true);
    expect(await garments.store.cutout("wardrobe", "wardrobe_abc123", "acct_2")).toBeNull();
    expect(JSON.stringify(lines)).not.toMatch(/data:|base64|\/9j\//);
  });

  it("asks for a new photo with the reason, and pays for no cut-out, when the photo fails", async () => {
    standin.queue("gemini", ok({ whole: false }));
    const { body } = await checkJob();
    expect(body.status).toBe("succeeded");
    expect(body.result).toMatchObject({ ready: false, reason: "cut_off", retake: RETAKE.cut_off });
    expect(calls("fashn")).toHaveLength(0);
    expect(await objects.list("garments/")).toHaveLength(0);
    expect(await garments.store.details("wardrobe", "wardrobe_abc123", "acct_1")).toMatchObject({ ready: false, reason: "cut_off" });
  });

  it("says which kind of piece it looks like when he picked another", async () => {
    standin.queue("gemini", ok({ slot: "bottom" }));
    const { body } = await checkJob({ slot: "shoes" });
    expect(body.result).toMatchObject({ ready: false, reason: "wrong_slot" });
  });

  it("asks for a plain surface when FASHN can't cut the piece out", async () => {
    standin.queue("fashn", "refuse");
    const { body } = await checkJob();
    expect(body.result).toMatchObject({ ready: false, reason: "no_cutout", retake: RETAKE.no_cutout });
  });

  it("drops the old cut-out when a new photo fails, and the piece's check when he removes it", async () => {
    await checkJob();
    expect(await objects.list("garments/")).toHaveLength(1);
    standin.queue("gemini", ok({ sharp: false }));
    await checkJob();
    expect(await objects.list("garments/")).toHaveLength(0);
    await checkJob();
    expect(await garments.store.removeWardrobe("acct_1", "wardrobe_abc123")).toBe(true);
    expect(objects.size()).toBe(0);
    expect(await garments.store.details("wardrobe", "wardrobe_abc123", "acct_1")).toBeNull();
  });

  it("needs its own consent, his piece's id, and a photo", async () => {
    expect((await checkJob({ consentVersion: "wardrobe-device-2026-10-12" })).status).toBe(400);
    expect((await checkJob({ consentVersion: "avatar-2026-12-11" })).status).toBe(400);
    expect((await checkJob({ wardrobeItemId: "../etc" })).status).toBe(400);
    expect((await checkJob({ photo: "https://elsewhere.example/x.jpg" })).status).toBe(400);
    expect((await checkJob({ slot: "extras" })).status).toBe(400);
    expect(WARDROBE_TRYON_CONSENT).toBe(WARDROBE_CONSENT);
  });

  it("is refused when the server has nowhere safe to keep it", async () => {
    // @ts-expect-error a server with no store
    garments = null;
    const { status, body } = await checkJob();
    expect(status).toBe(503);
    expect(body.error.code).toBe("not_configured");
  });
});

/* ------------------------------------------------------------ library and retailer pieces */

describe("library and retailer pieces, in a batch", () => {
  const adapters = () => createAdapters({ env, fetcher: localOnly });
  const fast = { pollMs: 5 };
  const piece = (pieceId: string, expect = "top", source = "reference") => ({ source, pieceId, expect, photo: async () => BYTES });

  it("covers every worn library piece: tops, bottoms and shoes with a photo crop", () => {
    const pieces = libraryPieces();
    expect(pieces.length).toBeGreaterThan(40);
    expect(pieces.every((p: { slot: string; region: unknown }) => ["top", "bottom", "shoes"].includes(p.slot) && p.region)).toBe(true);
  });

  it("keeps a passing piece's cut-out in the bucket and skips it next time; a failing one is not offered", async () => {
    const store = garments.store;
    standin.queue("gemini", ok({}), ok({ onePiece: false }), ok({ slot: "bottom" }));
    const report = await prepareBatch([piece("ref_a_outer"), piece("ref_b_base"), piece("prod_1", "bottom", "retail")], { adapters: adapters(), store, ...fast });
    expect(report.ready).toEqual(["ref_a_outer", "prod_1"]);
    expect(report.failed).toEqual([{ pieceId: "ref_b_base", reason: "many_pieces" }]);
    expect(report.spentUsd).toBeGreaterThan(0);
    expect(await store.readyIds("reference")).toEqual(["ref_a_outer"]);
    expect(await store.readyIds("retail")).toEqual(["prod_1"]);
    // Catalogue cut-outs aren't his: they sit in the bucket as pictures, under the piece's id.
    expect((await objects.list("garments/")).sort()).toEqual(["garments/reference/ref_a_outer.png", "garments/retail/prod_1.png"]);
    expect((await store.cutout("retail", "prod_1")).length).toBeGreaterThan(0);

    standin.reset();
    const again = await prepareBatch([piece("ref_a_outer"), piece("ref_b_base")], { adapters: adapters(), store, ...fast });
    expect(again.skipped).toBe(2);
    expect(standin.calls).toHaveLength(0);
  });

  it("stops before a piece that could pass the spend limit", async () => {
    const report = await prepareBatch([piece("ref_1"), piece("ref_2"), piece("ref_3")], { adapters: adapters(), store: garments.store, maxUsd: 0.2, ...fast });
    // About $0.10 held a piece: two fit under $0.20.
    expect(report.ready).toHaveLength(2);
    expect(report.stoppedAt).toBe("ref_3");
  });

  it("lists a provider failure as an error and carries on", async () => {
    standin.queue("gemini", "400");
    const report = await prepareBatch([piece("ref_1"), piece("ref_2")], { adapters: adapters(), store: garments.store, ...fast });
    expect(report.errors).toEqual([{ pieceId: "ref_1", code: "validation_error" }]);
    expect(report.ready).toEqual(["ref_2"]);
  });

  it("says a retailer's piece is try-on ready only when its check passed", () => {
    const row = { product_id: "p1", retailer_id: "r1", retailer: "Shop", title: "Navy wool blazer", slot: "top", layer: "outer", subcategory: "blazer", price_amount: 120, currency: "USD", cutout_url: "cutouts/p1/0123456789abcdef.png" };
    expect(toProduct({ ...row, tryon_ready: true }, "now").tryOnReady).toBe(true);
    expect(toProduct({ ...row, tryon_ready: false }, "now").tryOnReady).toBe(false);
  });
});

/* ------------------------------------------------------------ what the recommender offers */

describe("the readiness route", () => {
  it("lists the library's ready pieces for everyone and his own pieces' checks for him", async () => {
    await checkJob();
    standin.queue("gemini", ok({}));
    await prepareBatch([{ source: "reference", pieceId: "ref_date_sharper_01_outer", expect: "top", photo: async () => BYTES }], { adapters: createAdapters({ env, fetcher: localOnly }), store: garments.store, pollMs: 5 });
    const body = await (await localOnly(`${base}/api/garments/ready`)).json();
    expect(body).toEqual({ connected: true, reference: ["ref_date_sharper_01_outer"], wardrobe: [{ wardrobeItemId: "wardrobe_abc123", ready: true, slot: "top", layer: "base", reason: null }] });
    const r = await loadReadiness(((url: string, init?: RequestInit) => localOnly(String(url).replace(/^.*\/api/, `${base}/api`), init)) as typeof fetch);
    expect(r.connected).toBe(true);
    expect(r.reference.has("ref_date_sharper_01_outer")).toBe(true);
    expect(r.wardrobe.get("wardrobe_abc123")).toEqual({ ready: true, reason: null });
  });
});

describe("which looks offer See it on me", () => {
  const sample = (outfit: string, slot: "top" | "bottom" | "shoes"): Garment => ({ garmentId: `${outfit}_${slot}`, slot, name: slot, source: "retail", product: { productId: `sample_${outfit}_${slot}`, retailerId: "x", retailerName: "X", price: 10, currency: "USD", priceStatus: "example", availability: "unknown" } });
  const look = (garments: Garment[]) => ({ garments });
  const ready = (ids: string[], wardrobe: [string, boolean][] = []): Readiness => ({ connected: true, reference: new Set(ids), wardrobe: new Map(wardrobe.map(([id, r]) => [id, { ready: r, reason: null }])) });
  const sharper = ["ref_date_sharper_01_outer", "ref_date_sharper_01_bottom", "ref_date_sharper_01_shoes"];
  const base = [sample("date_sharper_01", "top"), sample("date_sharper_01", "bottom"), sample("date_sharper_01", "shoes")];

  it("counts only the worn pieces: the outer top, the bottoms and the shoes", () => {
    const shirt: Garment = { garmentId: "s", slot: "top", layer: "base", name: "Shirt", source: "reference", referenceId: "ref_date_sharper_01_base" };
    const jacket: Garment = { garmentId: "j", slot: "top", layer: "outer", name: "Blazer", source: "reference", referenceId: "ref_date_sharper_01_outer" };
    const belt: Garment = { garmentId: "b", slot: "extras", name: "Belt", source: "reference", referenceId: "ref_x" };
    expect(wornPieces(look([shirt, jacket, belt, ...base.slice(1)])).map((g) => g.garmentId)).toEqual(["j", "date_sharper_01_bottom", "date_sharper_01_shoes"]);
    // The shirt under the blazer isn't ready, and doesn't need to be.
    expect(lookTryOnReady(look([shirt, jacket, belt, ...base.slice(1)]), ready(sharper))).toBe(true);
  });

  it("offers a sample look when the library pieces it stands for are ready, and not when one isn't", () => {
    expect(lookTryOnReady(look(base), ready(sharper))).toBe(true);
    expect(lookTryOnReady(look(base), ready(sharper.slice(0, 2)))).toBe(false);
  });

  it("offers a retailer's piece by its own answer, and his piece by his check", () => {
    const store: Garment = { garmentId: "store_top", slot: "top", name: "Blazer", source: "retail", product: { productId: "p9", retailerId: "x", retailerName: "X", price: 90, currency: "USD", priceStatus: "live", availability: "in_stock", tryOnReady: true } };
    const mine: Garment = { garmentId: "own", slot: "bottom", name: "My jeans", source: "wardrobe", wardrobeItemId: "wardrobe_j" };
    const shoes = sample("date_sharper_01", "shoes");
    expect(lookTryOnReady(look([store, mine, shoes]), ready(sharper, [["wardrobe_j", true]]))).toBe(true);
    expect(lookTryOnReady(look([store, mine, shoes]), ready(sharper, [["wardrobe_j", false]]))).toBe(false);
    expect(lookTryOnReady(look([store, mine, shoes]), ready(sharper))).toBe(false);
  });

  it("offers nothing without a top and bottoms, or when the server hasn't answered", () => {
    expect(lookTryOnReady(look(base.slice(1)), ready(sharper))).toBe(false);
    expect(lookTryOnReady(look(base), NOT_CONNECTED)).toBe(false);
  });

  it("keeps a retailer piece's answer through the page's store shape", () => {
    const g = fromStoreProduct({ productId: "p1", retailerId: "r", retailerName: "R", title: "Navy wool blazer", price: 50, currency: "USD", priceStatus: "live", availability: "in_stock", tryOnReady: true, attributes: { slot: "top", subcategory: "blazer", formality: 4 } } as never);
    expect(g?.product?.tryOnReady).toBe(true);
  });
});

describe("his consent and request", () => {
  it("names Google and FASHN, says the cut-out is kept and the photo isn't", () => {
    const d = disclosure("wardrobe_tryon");
    expect(d.leaves).toMatch(/Gemini/);
    expect(d.leaves).toMatch(/FASHN/);
    expect(d.deletion).toMatch(/photo you sent is deleted/);
    expect(IMAGE_POLICIES.wardrobe_tryon.consentVersion).toBe(WARDROBE_TRYON_CONSENT);
  });

  it("sends the photo and ids only, never his name for the piece", () => {
    expect(pieceRequest(PHOTO, "wardrobe_a", "top")).toEqual({ kind: "garment", photo: PHOTO, wardrobeItemId: "wardrobe_a", slot: "top", consentVersion: WARDROBE_TRYON_CONSENT });
    expect(pieceRequest(PHOTO, "wardrobe_a", "extras")).not.toHaveProperty("slot");
  });
});
