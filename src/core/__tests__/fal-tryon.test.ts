/**
 * Try-on with FASHN on fal.ai (server/providers/fal-tryon.mjs) and the locks in front of it
 * (server/tryon.mjs), against a stand-in fal: nothing here calls fal or costs anything. The account
 * locks run when DATABASE_URL is set.
 */
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import * as fal from "../../../server/providers/fal-tryon.mjs";
// @ts-expect-error plain JavaScript module
import { handleTryOn, holdTryOn, resetTryOnBudget, settleTryOn, tryOnLedger, tryOnSpend } from "../../../server/tryon.mjs";

const PICTURE = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
const LOOK = ["ref_date_sharper_01_outer", "ref_date_sharper_01_base", "ref_date_sharper_01_bottom", "ref_date_sharper_01_shoes"];
const body = { requestId: "tryon_t1", outfitId: "date_sharper_01", garmentIds: LOOK, person: { image: "data:image/jpeg;base64,AAAA", width: 720, height: 960, consentVersion: "tryon-server-2026-10-11" } };

/** A stand-in for fal: records each call and answers with a picture, or fails on the call named. */
let calls: { path: string; auth: string | undefined; body: Record<string, unknown> }[] = [];
let failOn = 0;
const stand = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    calls.push({ path: req.url ?? "", auth: req.headers.authorization, body: JSON.parse(raw) });
    if (failOn && calls.length === failOn) {
      res.writeHead(500).end("{}");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ images: [{ url: PICTURE, content_type: "image/jpeg" }] }));
  });
});
let standUrl = "";
const saved = { ...process.env };
beforeAll(async () => {
  await new Promise<void>((r) => stand.listen(0, "127.0.0.1", r));
  standUrl = `http://127.0.0.1:${(stand.address() as AddressInfo).port}`;
});
afterAll(async () => {
  process.env = saved;
  await new Promise((r) => stand.close(r));
});
beforeEach(() => {
  calls = [];
  failOn = 0;
  resetTryOnBudget();
  Object.assign(process.env, { FAL_API_BASE: standUrl, FAL_KEY: "test-key", VISUALS_DIR: `${process.env.TMPDIR ?? "/tmp"}/praxis-fal-test` });
});

describe("what fal is asked to put on", () => {
  it("the jacket over the shirt, then the trousers; nothing when the look has no trousers", () => {
    expect(fal.piecesToWear(LOOK).map((p: { piece: { id: string }; category: string }) => [p.piece.id, p.category])).toEqual([
      ["ref_date_sharper_01_outer", "tops"],
      ["ref_date_sharper_01_bottom", "bottoms"],
    ]);
    expect(fal.piecesToWear(["ref_date_sharper_01_outer", "ref_date_sharper_01_shoes"])).toBeNull();
    expect(fal.piecesToWear(["anything_from_the_browser", "ref_date_sharper_01_bottom"])).toBeNull();
  });
});

describe("the fal provider", () => {
  it("puts on the top, then the trousers over that picture, with the key on the server and the picture kept out of fal's history", async () => {
    const out = await fal.tryOn(body);
    expect(out).toMatchObject({ status: "ready", storageRef: PICTURE, costUsd: 0.15, sourceGarmentIds: ["ref_date_sharper_01_outer", "ref_date_sharper_01_bottom"] });
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.path === "/fal-ai/fashn/tryon/v1.6" && c.auth === "Key test-key")).toBe(true);
    expect(calls[0].body).toMatchObject({ model_image: body.person.image, category: "tops", sync_mode: true, num_samples: 1 });
    expect(calls[1].body).toMatchObject({ model_image: PICTURE, category: "bottoms" });
    expect(String(calls[0].body.garment_image)).toMatch(/^data:image\/jpeg;base64,/);
  });

  it("counts what a failed call may have cost, and calls nothing without a key or pieces it can picture", async () => {
    failOn = 2;
    expect(await fal.tryOn(body)).toMatchObject({ status: "failed", error: { code: "provider_error", retryable: true }, costUsd: 0.15 });
    calls = [];
    expect(await fal.tryOn({ ...body, garmentIds: ["g1", "g2"] })).toMatchObject({ status: "failed", error: { code: "garments_unavailable" }, costUsd: 0 });
    delete process.env.FAL_KEY;
    expect(await fal.tryOn(body)).toMatchObject({ status: "failed", error: { code: "not_configured" } });
    expect(calls).toHaveLength(0);
  });

  it("refuses an answer that isn't a picture in the answer itself", async () => {
    const fetcher = async () => new Response(JSON.stringify({ images: [{ url: "https://cdn.fashn.ai/x/output_0.png" }] }), { status: 200 });
    expect(await fal.tryOn(body, { fetcher })).toMatchObject({ status: "failed", error: { code: "provider_error" } });
  });
});

describe("the try-on budget", () => {
  const engine = { maxCostPerRequestUsd: 0.15 };
  it("is nothing until the owner sets one, then holds the most each request can cost", () => {
    expect(holdTryOn(engine, "user_a", {})).toEqual({ refuse: "budget_spent" });
    const env = { TRYON_BUDGET_USD: "0.4", TRYON_DAILY_USD: "1", TRYON_ACCOUNT_DAILY_CAP: "5" };
    const a = holdTryOn(engine, "user_a", env);
    const b = holdTryOn(engine, "user_b", env);
    expect([a, b]).toEqual([{ hold: 0.15 }, { hold: 0.15 }]);
    // Two held: 0.10 left, so a third can't start even before either has paid.
    expect(holdTryOn(engine, "user_c", env)).toEqual({ refuse: "budget_spent" });
    settleTryOn(0.15, 0.075);
    settleTryOn(0.15, undefined);
    expect(tryOnSpend(env)).toMatchObject({ budgetUsd: 0.4, spentUsd: 0.225, todayUsd: 0.225 });
    expect(holdTryOn(engine, "user_c", env)).toEqual({ hold: 0.15 });
  });

  it("keeps a daily ceiling and one per account", () => {
    expect(holdTryOn(engine, "user_a", { TRYON_BUDGET_USD: "10", TRYON_DAILY_USD: "0.2" })).toEqual({ hold: 0.15 });
    expect(holdTryOn(engine, "user_b", { TRYON_BUDGET_USD: "10", TRYON_DAILY_USD: "0.2" })).toEqual({ refuse: "budget_spent" });
    resetTryOnBudget();
    const env = { TRYON_BUDGET_USD: "10", TRYON_DAILY_USD: "10", TRYON_ACCOUNT_DAILY_CAP: "2" };
    expect([holdTryOn(engine, "user_a", env), holdTryOn(engine, "user_a", env), holdTryOn(engine, "user_a", env)]).toEqual([{ hold: 0.15 }, { hold: 0.15 }, { refuse: "account_daily_cap" }]);
    expect(holdTryOn(engine, "user_b", env)).toEqual({ hold: 0.15 });
  });
});

async function post(cookie?: string) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) } }) as unknown as IncomingMessage;
  let status = 0;
  let sent = "";
  const res = { writeHead: (s: number) => (status = s), end: (b: string) => (sent = b), writableEnded: false };
  await handleTryOn(req, res);
  return { status, body: JSON.parse(sent) };
}

describe.skipIf(!process.env.DATABASE_URL)("POST /api/tryon with fal switched on", () => {
  it("runs only for a signed-in Premium account inside the budget, and counts what it paid", async () => {
    // @ts-expect-error plain JavaScript module
    const { db } = await import("../../../server/db.mjs");
    // @ts-expect-error plain JavaScript module
    const { makeTestAccount } = await import("../../../server/auth/test-account.mjs");
    // @ts-expect-error plain JavaScript module
    const { createSessions } = await import("../../../server/auth/sessions.mjs");
    const pool = db();
    const stamp = Date.now();
    const premium = await makeTestAccount(pool, { email: `fal.premium.${stamp}@praxis-test.example` });
    const plain = await makeTestAccount(pool, { email: `fal.plain.${stamp}@praxis-test.example` });
    await pool.query("UPDATE users SET premium = false WHERE user_id = $1", [plain.id]);
    const plainCookie = `praxis_session=${await createSessions(pool).start(plain.id)}`;
    try {
      Object.assign(process.env, { TRYON_PROVIDER: "fal-tryon", ALLOW_BILLABLE_IMAGES: "false" });
      expect((await post(`praxis_session=${premium.session}`)).body).toMatchObject({ status: "disabled", error: { code: "billable_off" } });
      process.env.ALLOW_BILLABLE_IMAGES = "true";
      delete process.env.TRYON_BUDGET_USD;
      delete process.env.TRYON_DAILY_USD;
      expect(await post()).toMatchObject({ status: 401, body: { status: "failed", error: { code: "sign_in_required" } } });
      expect(await post(plainCookie)).toMatchObject({ status: 403, body: { error: { code: "premium_required" } } });
      // Premium, but no budget set: refused, and fal is never called.
      expect((await post(`praxis_session=${premium.session}`)).body).toMatchObject({ status: "disabled", error: { code: "budget_spent" } });
      expect(calls).toHaveLength(0);
      Object.assign(process.env, { TRYON_BUDGET_USD: "1", TRYON_DAILY_USD: "1" });
      const ok = await post(`praxis_session=${premium.session}`);
      expect(ok).toMatchObject({ status: 200, body: { status: "ready", storageRef: PICTURE, provider: "fal-tryon", outfitId: body.outfitId, kind: "try_on" } });
      expect(ok.body.costUsd).toBeUndefined();
      expect(calls).toHaveLength(2);
      expect(tryOnLedger).toMatchObject({ made: 1, refused: 1 });
      expect(tryOnSpend()).toMatchObject({ spentUsd: 0.15 });
    } finally {
      for (const k of ["TRYON_PROVIDER", "ALLOW_BILLABLE_IMAGES", "TRYON_BUDGET_USD", "TRYON_DAILY_USD"]) delete process.env[k];
      await pool.query("DELETE FROM users WHERE user_id = ANY($1)", [[premium.id, plain.id]]);
    }
  });
});
