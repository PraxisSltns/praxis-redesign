/**
 * The stack evaluation (scripts/eval-ai-engine.mjs), on the stand-in gateway only: its plan and estimate, each
 * stack's calls with the settings each provider's schema names, the spend limit, the numbers-only CSV and the
 * review page that serves pictures from memory. The script itself is never run here: its parts are, with
 * pictures made in memory. Nothing reaches a real provider and nothing is written to disk.
 */
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { createStandin } from "../../../scripts/tryon-standin.mjs";
// @ts-expect-error plain JavaScript module
import { CSV_COLUMNS, SCENES, composite, csvLine, looksFor, planRun, readSelfies, reviewServer, runEval, stacksFor, withPictures } from "../../../scripts/eval-ai-engine.mjs";
// @ts-expect-error plain JavaScript module
import { createAdapters } from "../../../server/engine/adapters.mjs";
// @ts-expect-error plain JavaScript module
import { CAPABILITIES, STACKS, estimateUsd, listPriceUsd } from "../../../server/engine/config.mjs";
import { BUILDS, STATURES } from "../../shared/body.mjs";

type Call = { provider: string; model: string; settings: Record<string, string | number> };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const standin = createStandin({ slowMs: 50 });
let env: Record<string, string> = {};
const localOnly = ((url: string | URL, init?: RequestInit) => {
  const u = new URL(String(url));
  if (u.hostname !== "127.0.0.1") throw new Error(`a test tried to reach ${u.hostname}`);
  return fetch(url, init);
}) as typeof fetch;

const LIBRARY = readFileSync(new URL("../../../public/images/date_relaxed_01.jpg", import.meta.url));
const person = (index: number) => ({ index, file: `p${index}.jpg`, bytes: LIBRARY, body: { build: BUILDS[2], stature: STATURES[1] } });
const adapters = () => createAdapters({ env, fetcher: localOnly });

beforeAll(async () => {
  await new Promise<void>((r) => standin.server.listen(0, "127.0.0.1", r));
  env = { AI_ENGINE: "standin", AI_ENGINE_STANDIN_URL: `http://127.0.0.1:${(standin.server.address() as AddressInfo).port}` };
});
afterAll(() => standin.server.close());
beforeEach(() => standin.reset());

describe("the stacks", () => {
  it("are the picks first, then one option each, and Pruna is listed but never run", () => {
    const stacks = stacksFor();
    expect(stacks[0]).toMatchObject({ id: "picks", pick: true, avatar: "nanoBanana", dress: "fashnLayers", venue: "nanoBanana" });
    expect(stacks.slice(1).every((s: Any) => s.test)).toBe(true);
    expect(stacks.map((s: Any) => s.index)).toEqual(STACKS.map((_: unknown, i: number) => i));
    // Every option changes one step from the picks.
    for (const s of stacks.slice(1)) {
      const changed = ["avatar", "dress", "venue"].filter((k) => s[k] !== stacks[0][k]);
      expect(changed).toHaveLength(1);
    }
    expect(stacks.find((s: Any) => s.id === "one-call-pruna").unavailable).toMatch(/no Pruna endpoint/);
    expect(() => stacksFor(["nope"])).toThrow(/no stack called nope/);
  });

  it("price the options from their pages", () => {
    // Model Create: 1 credit (fast, 1k) and 3 for the face reference.
    expect(listPriceUsd("createModel")).toBeCloseTo(4 * 0.075, 6);
    // FLUX Virtual Try-On: $0.0375 the first input megapixel, $0.005 the second and the output's.
    expect(listPriceUsd("fluxTryOn")).toBeCloseTo(0.0475, 6);
    expect(listPriceUsd("relight")).toBeCloseTo(0.2, 6);
    expect(listPriceUsd("dressInOne")).toBe(0.04);
    expect(estimateUsd("fluxTryOn")).toBeGreaterThan(listPriceUsd("fluxTryOn"));
  });
});

describe("the plan", () => {
  it("lays out each library look's pieces in wearing order", () => {
    const [sharper] = looksFor(["date_sharper_01"]);
    expect(sharper.pieces.map((p: Any) => p.role)).toEqual(["bottom", "inner", "outer", "shoes"]);
    expect(() => looksFor(["nope"])).toThrow(/no library look/);
  });

  it("makes each avatar once a person and each dressing once a look, and counts both scenes", () => {
    const looks = looksFor(["date_sharper_01", "work_relaxed_01"]);
    const stacks = stacksFor(["picks", "venue-ic-light"]);
    const plan = planRun({ people: [person(0), person(1)], looks, stacks });
    expect(plan.results).toBe(2 * 2 * 2 * 2);
    // The two stacks share the avatar and the dressing; only the venue differs.
    const avatar = listPriceUsd("drawBodies", { count: 4 }) + 4 * listPriceUsd("compareFaces");
    const dressing = (look: Any) => look.pieces.reduce((t: number, p: Any) => t + (p.role === "shoes" ? listPriceUsd("tryOnShoes", { mode: "fast" }) : listPriceUsd("tryOnGarment")), 0);
    const perResult = 2 * listPriceUsd("compareFaces") + listPriceUsd("judgeImage");
    // 2 avatars, 2 people × 2 looks dressed, 8 venues a stack, 16 results scored.
    const want = 2 * avatar + 2 * (dressing(looks[0]) + dressing(looks[1])) + 8 * (listPriceUsd("placeInScene", { resolution: "1K" }) + listPriceUsd("relight")) + 16 * perResult;
    expect(plan.listUsd).toBeCloseTo(want, 1);
    expect(plan.holdUsd).toBeGreaterThan(plan.listUsd);
    expect(plan.skipped).toEqual([]);
  });

  it("leaves out the stacks that can't run", () => {
    const plan = planRun({ people: [person(0)], looks: looksFor(["date_sharper_01"]), stacks: stacksFor(["picks", "one-call-pruna"]) });
    expect(plan.results).toBe(2);
    expect(plan.skipped.map((s: Any) => s.id)).toEqual(["one-call-pruna"]);
  });

  it("refuses a selfie folder inside the repository, before reading any picture", async () => {
    await expect(readSelfies(new URL("../../../public/images", import.meta.url).pathname)).rejects.toThrow(/outside the repository/);
    await expect(readSelfies(new URL("../../..", import.meta.url).pathname)).rejects.toThrow(/outside the repository/);
  });
});

describe("a run on the stand-in", () => {
  async function run(stackIds: string[] | null, { maxUsd = Infinity, looks = ["date_sharper_01"], people = [person(0)] } = {}) {
    const ls = looksFor(looks);
    await withPictures(ls);
    const rows: Any[] = [];
    const results: Any[] = [];
    const lines: string[] = [];
    const out = await runEval({ people, looks: ls, stacks: stacksFor(stackIds), adapters: adapters(), maxUsd, pollMs: 5, onRow: (r: Any) => rows.push(r), onResult: (e: Any) => results.push(e), log: (l: string) => lines.push(l) });
    return { out, rows, results, lines, calls: standin.calls as Call[] };
  }

  it("runs every stack that can run, on both scenes, and scores each result", async () => {
    const { out, rows, lines } = await run(null);
    const runnable = STACKS.filter((s: Any) => !s.unavailable).length;
    expect(out.rows).toBe(runnable * SCENES.length);
    expect(rows.every((r) => r.ok === 1)).toBe(true);
    for (const r of rows) {
      expect(r.face_selfie).toBe(92.5);
      expect(r.face_avatar).toBe(92.5);
      expect(r.garments_right).toBe(1);
      expect([r.trousers, r.shirt, r.top, r.shoes, r.one_person, r.place, r.time, r.scene_right]).toEqual([true, true, true, true, true, true, true, true]);
      expect(r.tryon_cost_usd).toBeGreaterThan(0);
      expect(r.avatar_cost_usd).toBeGreaterThan(0);
    }
    // Pruna never appears; Model Create's stack has its own avatar.
    expect(new Set(rows.map((r) => r.stack))).not.toContain(STACKS.findIndex((s: Any) => s.id === "one-call-pruna"));
    expect(lines.join("\n")).not.toMatch(/data:|base64|https?:\/\/|p0\.jpg/);
  });

  it("calls each option with its schema's own names and settings", async () => {
    const { calls } = await run(["avatar-model-create", "one-call-nano-banana", "one-call-flux-vto", "venue-ic-light"]);
    const by = (model: string) => calls.filter((c) => c.model === model);
    // FASHN Model Create: 9:16, 1k, fast.
    expect(by("model-create")).toHaveLength(1);
    expect(by("model-create")[0].settings).toMatchObject({ aspect_ratio: "9:16", resolution: "1k", generation_mode: "fast", num_images: 1 });
    // Nano Banana for the avatar (4 drawn once, shared), for the one-call dressing (him and 4 pieces), and venues.
    const nano = by("google/nano-banana-2.1/edit");
    expect(nano.filter((c) => c.settings.num_images === 4)).toHaveLength(1);
    expect(nano.filter((c) => c.settings.images === 5)).toHaveLength(1);
    // FLUX: one call for the look; IC-Light: one a scene.
    expect(by("fal-ai/flux-pro/v1/vto")).toHaveLength(1);
    expect(by("fal-ai/iclight-v2")).toHaveLength(2);
    // The picks' layers dress Model Create's avatar and Nano Banana's (for IC-Light): once each, both scenes.
    expect(by("fal-ai/fashn/tryon/v1.6").map((c) => c.settings.category)).toEqual(["bottoms", "tops", "tops", "bottoms", "tops", "tops"]);
    expect(by("tryon-max").map((c) => c.settings.generation_mode)).toEqual(["fast", "fast"]);
    // Venues by Nano Banana: three stacks, two scenes, one picture each.
    expect(nano.filter((c) => c.settings.num_images === 1 && c.settings.images === 1)).toHaveLength(6);
  });

  it("puts every piece on with Try-On Max in the Try-On Max stack", async () => {
    const { calls } = await run(["dress-tryon-max"]);
    expect(calls.filter((c) => c.model === "tryon-max").map((c) => c.settings)).toEqual(Array(4).fill(expect.objectContaining({ generation_mode: "fast", resolution: "1k" })));
    expect(calls.some((c) => c.model === "fal-ai/fashn/tryon/v1.6")).toBe(false);
  });

  it("never starts a call that could pass the spend limit, and keeps what it made", async () => {
    // Room for the avatar (4 drawings and 4 face matches) and little else.
    const avatar = estimateUsd("drawBodies", { count: 4 }) + 4 * estimateUsd("compareFaces");
    const { out, rows } = await run(["picks"], { maxUsd: avatar + 0.01 });
    expect(out.stopped).toBe(true);
    expect(out.spentUsd).toBeLessThanOrEqual(avatar + 0.01);
    expect(rows).toEqual([]);
    expect(standin.calls.some((c: Call) => c.model === "fal-ai/fashn/tryon/v1.6")).toBe(false);
  });

  it("writes a failed result as a row with no scores, and goes on", async () => {
    standin.queue("fashn", "503");
    const { rows, lines } = await run(["picks", "one-call-nano-banana"]);
    // FASHN is used by the picks' shoes only: the picks fail; the one-call stack still scores.
    const picks = rows.filter((r) => r.stack === 0);
    expect(picks.every((r) => r.ok === 0 && r.face_selfie === undefined)).toBe(true);
    expect(rows.filter((r) => r.stack !== 0).every((r) => r.ok === 1)).toBe(true);
    expect(lines.some((l) => /failed \(provider_error\)/.test(l))).toBe(true);
  });

  it("counts a scene wrong when Gemini says the time of day is", async () => {
    standin.queue("gemini", { kind: "ok", answer: { trousers: true, shirt: true, top: false, shoes: true, onePerson: true, place: true, time: false } });
    const { rows } = await run(["one-call-flux-vto"]);
    expect(rows[0]).toMatchObject({ garments_right: 0.75, top: false, time: false, scene_right: false });
    expect(rows[1]).toMatchObject({ garments_right: 1, scene_right: true });
  });
});

describe("the numbers", () => {
  it("are numbers only, with empty cells where there is nothing", () => {
    const line = csvLine({ stack: 0, person: 1, look: 2, scene: 1, ok: 1, face_selfie: 97.51234, shirt: true, top: false, shoes: undefined, tryon_cost_usd: 0.3 });
    const cells = line.split(",");
    expect(cells).toHaveLength(CSV_COLUMNS.length);
    expect(cells.every((c: string) => c === "" || /^-?\d+(\.\d+)?$/.test(c))).toBe(true);
    expect(cells[CSV_COLUMNS.indexOf("face_selfie")]).toBe("97.5123");
    expect(cells[CSV_COLUMNS.indexOf("shirt")]).toBe("1");
    expect(cells[CSV_COLUMNS.indexOf("top")]).toBe("0");
    expect(() => csvLine({ stack: "picks" })).toThrow(/isn't a number/);
  });
});

describe("the pieces for FLUX", () => {
  it("go on one white canvas of at most 1 MP", async () => {
    const tile = await sharp({ create: { width: 300, height: 600, channels: 3, background: "#333" } }).jpeg().toBuffer();
    for (const n of [1, 3, 4]) {
      const { width, height, format } = await sharp(await composite(Array(n).fill(tile))).metadata();
      expect(format).toBe("jpeg");
      expect((width as number) * (height as number)).toBeLessThanOrEqual(CAPABILITIES.fluxTryOn.maxGarmentMp * 1_000_000);
    }
  });
});

describe("the review page", () => {
  it("serves only on its random path, from memory, and sends nothing to be kept", async () => {
    const page = reviewServer({ legend: { stacks: [{ index: 0, label: "The picks" }], looks: [{ index: 0, id: "date_sharper_01" }], scenes: ["Beach by day", "Beach at night"] } });
    await new Promise<void>((r) => page.server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(page.server.address() as AddressInfo).port}`;
    try {
      page.addPerson(person(0));
      page.addResult({ stack: { index: 0 }, person: { index: 0 }, look: { index: 0 }, scene: { id: 0 }, picture: LIBRARY, avatar: LIBRARY, error: null, row: { ok: 1 } });
      expect((await fetch(`${base}/`)).status).toBe(404);
      expect((await fetch(`${base}/state.json`)).status).toBe(404);
      const html = await fetch(`${base}/${page.token}/`);
      expect(html.status).toBe(200);
      expect(html.headers.get("cache-control")).toBe("no-store");
      const state = await (await fetch(`${base}/${page.token}/state.json`)).json();
      // Pictures by number, never inside the state; and no file name of a selfie.
      expect(JSON.stringify(state)).not.toMatch(/base64|data:|p0\.jpg/);
      const pic = await fetch(`${base}/${page.token}/p/${state.results[0].picture}`);
      expect(pic.headers.get("content-type")).toBe("image/jpeg");
      expect(Buffer.from(await pic.arrayBuffer()).equals(LIBRARY)).toBe(true);
      expect((await fetch(`${base}/${page.token}/p/99`)).status).toBe(404);
    } finally {
      page.server.close();
    }
  });
});
