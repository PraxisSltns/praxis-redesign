/**
 * The scene spec (server/providers/scene.mjs), its prompts (server/engine/pipelines.mjs, SCENE_PROMPTS in
 * config.mjs) and the plates script (scripts/scene-plates.mjs), all on stand-ins: nothing here reaches a
 * provider, and nothing is written to the repo's plates folder.
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import sharp from "sharp";
import { OCCASIONS, VENUES, TIMES, timesFor, type OccasionId } from "../../shared/catalog";
// @ts-expect-error plain JavaScript module
import { allScenes, cleanScene, NEVER, NO_OTHER_PEOPLE, NO_PEOPLE, sceneFor, SceneError } from "../../../server/providers/scene.mjs";
// @ts-expect-error plain JavaScript module
import { platePrompt, relightPrompt, scenePrompt, sceneTry, standOnPlate } from "../../../server/engine/pipelines.mjs";
// @ts-expect-error plain JavaScript module
import { SCENES, sceneEngine } from "../../../server/engine/config.mjs";
// @ts-expect-error plain JavaScript module
import { createAdapters } from "../../../server/engine/adapters.mjs";
// @ts-expect-error plain JavaScript module
import { makePlates, planPlates, plateServer } from "../../../scripts/scene-plates.mjs";
// @ts-expect-error plain JavaScript module
import { createStandin } from "../../../scripts/tryon-standin.mjs";

type Spec = { key: string; occasion: string; venue: string; time: string; setting: string; light: string; indoor: boolean };

/** Every combination the page can send, from the page's own catalogue. */
const COMBOS = OCCASIONS.flatMap((o) => VENUES[o.id].flatMap((v) => timesFor(o.id as OccasionId).map((t) => ({ occasion: o.id, venue: v.id, time: t.id }))));
const prompts = (s: Spec) => [scenePrompt(s), scenePrompt(s, { plate: false }), scenePrompt(s, { shoes: true }), platePrompt(s), relightPrompt(s)];
const at = (time: string) => (allScenes() as Spec[]).filter((s) => s.time === time);

const DAYLIGHT = /\b(daylight|sunlight|sunny|sunshine|blue sky|clear sky|midday|noon|daytime)\b/i;
// Words for the time, not for things in the place: a date's restaurant has candles by day too, unlit.
const NIGHT_WORDS = /\b(night|nighttime|moon|moonlight|moonlit|dark|darkness|stars|starry|after dark|evening|dusk|twilight)\b/i;
const LIT = /\b(lit|glow|glowing|illuminated|lights on|lamps on)\b/i;
const SCENE_LIGHT_WORDS = /\b(lamps?|lights|candles|lanterns|chandeliers|spotlights|moonlight)\b/i;

describe("the scene spec", () => {
  it("uses the catalogue's own ids: the server's list is the page's list", () => {
    const fromServer = (allScenes() as Spec[]).map((s) => `${s.occasion}-${s.venue}-${s.time}`).sort();
    expect(fromServer).toEqual(COMBOS.map((c) => `${c.occasion}-${c.venue}-${c.time}`).sort());
    expect(TIMES.map((t) => t.id)).toEqual(["SUNRISE", "DAY", "SUNSET", "NIGHT"]);
  });

  it("has a spec and two plate slots for every allowed combination", () => {
    expect(COMBOS.length).toBe(56);
    for (const c of COMBOS) {
      const s = sceneFor(c) as Spec;
      expect(s.key).toBe(`${c.occasion}-${c.venue}-${c.time}`);
      expect(s.setting.length).toBeGreaterThan(40);
      expect(s.light.length).toBeGreaterThan(40);
      expect(SCENES.platesPerScene).toBe(2);
      expect([0, 1].map((i) => sceneTry({ plates: [Buffer.from("a"), Buffer.from("b")], sceneEngine: "nanobanana" }, i).plate)).toEqual([0, 1]);
    }
    const { plates } = planPlates();
    expect(plates).toBe(112);
  });

  it("dresses each place for its occasion: a decorated wedding garden, candles at a date's restaurant and not at dinner", () => {
    expect(sceneFor({ occasion: "WEDDING", venue: "GARDEN", time: "DAY" }).setting).toMatch(/decorated for a wedding/);
    expect(sceneFor({ occasion: "DATE", venue: "RESTAURANT", time: "DAY" }).setting).toMatch(/small tables for two, each with candles/);
    expect(sceneFor({ occasion: "DINNER", venue: "RESTAURANT", time: "NIGHT" }).setting).toMatch(/no candles/);
    expect(sceneFor({ occasion: "WORK", venue: "REMOTE", time: "DAY" }).setting).toMatch(/home study/);
  });

  it("NIGHT has no daylight words and names the scene's own lights", () => {
    for (const s of at("NIGHT")) {
      for (const p of [s.light, ...prompts(s)]) expect(p).not.toMatch(DAYLIGHT);
      expect(s.light).toMatch(SCENE_LIGHT_WORDS);
      expect(s.light).toMatch(/warm key light on him/);
    }
    expect(sceneFor({ occasion: "WEDDING", venue: "BEACH", time: "NIGHT" }).light).toMatch(/moonlight.*lit by lanterns/);
    expect(sceneFor({ occasion: "WORK", venue: "OFFICE", time: "NIGHT" }).light).toMatch(/desk lamps on, and the city's lights in the windows/);
  });

  it("DAY has no night words", () => {
    for (const s of at("DAY")) {
      for (const p of [s.light, ...prompts(s)]) expect(p).not.toMatch(NIGHT_WORDS);
      for (const p of [s.light, ...prompts(s)]) expect(p).not.toMatch(LIT);
    }
  });

  it("SUNRISE and SUNSET use a low sun, and long shadows", () => {
    for (const s of [...at("SUNRISE"), ...at("SUNSET")]) {
      expect(s.light).toMatch(/low, soft sun|low golden sun/);
      expect(s.light).toMatch(/long, soft shadows|long shadows/);
    }
    for (const s of at("SUNSET")) expect(s.light).toMatch(/^Early evening:.*warm rim light on him.*turning (from gold to )?blue/);
    for (const s of at("SUNRISE")) expect(s.light).toMatch(/cool .*warm/);
  });

  it("shows the time indoors through windows and lamps", () => {
    for (const s of (allScenes() as Spec[]).filter((x) => x.indoor && x.time !== "NIGHT")) expect(s.light).toMatch(/windows/);
    for (const s of (allScenes() as Spec[]).filter((x) => x.indoor && x.time === "NIGHT")) expect(s.light).toMatch(/dark windows/);
  });

  it("puts the never-list, the camera and the region in every prompt", () => {
    for (const s of allScenes() as Spec[]) {
      for (const p of prompts(s)) expect(p).toContain(NEVER);
      for (const p of [scenePrompt(s), scenePrompt(s, { plate: false }), relightPrompt(s)]) expect(p).toContain(NO_OTHER_PEOPLE);
      expect(platePrompt(s)).toContain(NO_PEOPLE);
      expect(scenePrompt(s)).toMatch(/eye level.*50 mm.*top of his head to his shoes.*contact shadow/);
      expect(platePrompt(s)).toMatch(/Mediterranean and Lebanese.*No recognisable landmarks and no Gulf skylines/);
      expect(platePrompt(s)).toMatch(/Portrait 3:4/);
    }
  });

  it("asks Nano Banana to keep him exactly as in image 1 and set him in image 2's scene, relit", () => {
    const p = scenePrompt(sceneFor({ occasion: "PARTY", venue: "ROOFTOP", time: "SUNSET" }));
    expect(p).toMatch(/^Image 1 is a full-length photo of a man\. Image 2 is an empty scene/);
    expect(p).toMatch(/Keep his face, body, pose, clothes and shoes exactly as they are in image 1/);
    expect(p).toMatch(/right scale for the scene/);
    expect(p).toMatch(/Relight him to match the scene's light/);
    expect(p).toMatch(/contact shadow/);
  });

  it("gives each occasion its own time when none is given", () => {
    const d = (occasion: string) => sceneFor({ occasion, venue: VENUES[occasion as OccasionId][0].id }) as Spec & { defaulted: boolean };
    expect(["DINNER", "WORK", "DATE", "WEDDING", "PARTY"].map((o) => d(o).time)).toEqual(["NIGHT", "DAY", "SUNSET", "SUNSET", "NIGHT"]);
    expect(d("DINNER").defaulted).toBe(true);
    for (const o of OCCASIONS) expect(timesFor(o.id).map((t) => t.id)).toContain(d(o.id).time);
  });

  it("rejects a time the occasion doesn't allow, and any id the catalogue doesn't have", () => {
    for (const o of OCCASIONS) {
      const allowed = timesFor(o.id).map((t) => t.id);
      for (const t of TIMES.filter((x) => !allowed.includes(x.id))) {
        expect(() => sceneFor({ occasion: o.id, venue: VENUES[o.id][0].id, time: t.id })).toThrow(SceneError);
        expect(cleanScene({ occasion: o.id, venue: VENUES[o.id][0].id, time: t.id })).toBeNull();
      }
    }
    expect(() => sceneFor({ occasion: "BRUNCH", venue: "RESTAURANT", time: "DAY" })).toThrow(SceneError);
    expect(() => sceneFor({ occasion: "DATE", venue: "BEACH", time: "DAY" })).toThrow(SceneError);
    expect(() => sceneFor({ occasion: "DATE", venue: "BAR", time: "noon" })).toThrow(SceneError);
    expect(() => sceneFor({ occasion: "DATE", venue: "toString", time: "DAY" })).toThrow(SceneError);
    expect(cleanScene({ occasion: "DATE", venue: "BAR", time: "NIGHT", vibe: "SHARP", extra: "x" })).toEqual({ occasion: "DATE", venue: "BAR", time: "NIGHT" });
  });

  it("SCENE_ENGINE picks the first engine; anything else is Nano Banana", () => {
    expect(sceneEngine({})).toBe("nanobanana");
    expect(sceneEngine({ SCENE_ENGINE: "iclight" })).toBe("iclight");
    expect(sceneEngine({ SCENE_ENGINE: "other" })).toBe("nanobanana");
  });
});

describe("standing him on a plate for IC-Light", () => {
  it("scales him to the plate, centres him, feet near the bottom, in a JPEG the plate's size", async () => {
    const plate = await sharp({ create: { width: 600, height: 800, channels: 3, background: "#c8b9a6" } }).jpeg().toBuffer();
    const him = await sharp({ create: { width: 100, height: 300, channels: 4, background: { r: 20, g: 20, b: 60, alpha: 1 } } }).extend({ top: 20, bottom: 20, left: 20, right: 20, background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
    const out = await standOnPlate(him, plate);
    const meta = await sharp(out).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["jpeg", 600, 800]);
    const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
    const px = (x: number, y: number) => data[(y * 600 + x) * 3 + 2];
    // His colour (dark blue) fills the middle between 15% and 95% of the height; the plate shows at the sides.
    expect(px(300, 400)).toBeGreaterThan(40);
    expect(px(300, 400)).toBeLessThan(90);
    expect(px(20, 400)).toBeGreaterThan(150);
  });
});

describe("the plates script, on the stand-in", () => {
  const standin = createStandin({ mode: "pass" });
  let adapters: { drawPlate: (i: { prompt: string; count?: number }) => Promise<{ output: Buffer[]; costUsd: number }> };
  const dir = mkdtempSync(join(tmpdir(), "plates-"));
  beforeAll(async () => {
    await new Promise<void>((r) => standin.server.listen(0, "127.0.0.1", r));
    adapters = createAdapters({ env: { AI_ENGINE: "standin", AI_ENGINE_STANDIN_URL: `http://127.0.0.1:${(standin.server.address() as AddressInfo).port}` } });
  });
  afterAll(async () => {
    await new Promise((r) => standin.server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  it("plans two plates a scene at about $0.04 each", () => {
    const all = planPlates();
    expect(all.plates).toBe(112);
    expect(all.perPlateUsd).toBeCloseTo(0.04, 5);
    expect(all.estimateUsd).toBeCloseTo(4.48, 2);
    expect(planPlates({ only: ["WEDDING-BEACH-NIGHT"] }).plates).toBe(2);
    expect(() => planPlates({ only: ["DATE-BEACH-NIGHT"] })).toThrow(/not a scene/);
  });

  it("draws two plates a scene at 3:4 from the plate prompt, and stops before passing the limit", async () => {
    standin.reset();
    const got: string[] = [];
    // In the catalogue's order: dinner first. One scene's hold is $0.10 (2 × $0.04 × 1.25), so $0.20 is two scenes.
    const { scenes } = planPlates({ only: ["WEDDING-BEACH-NIGHT", "DINNER-ROOFTOP-SUNSET", "WORK-OFFICE-DAY"] });
    const out = await makePlates({ adapters, scenes, maxUsd: 0.15, onPlate: (s: Spec, i: number) => got.push(`${s.key}-${i + 1}`), log: () => {} });
    expect(got).toEqual(["DINNER-ROOFTOP-SUNSET-1", "DINNER-ROOFTOP-SUNSET-2"]);
    expect(out.made).toBe(2);
    const call = standin.calls.find((c: { model: string }) => c.model === "google/nano-banana-2.1");
    expect(call.settings).toMatchObject({ aspect_ratio: "3:4", num_images: 2, resolution: "1K" });
  });

  it("serves a grid page on loopback; only an approved plate is written, and unapproving deletes it", async () => {
    const page = plateServer({ dir: pathToFileURL(`${dir}/`) });
    await new Promise<void>((r) => page.server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(page.server.address() as AddressInfo).port}/${page.token}/`;
    const { scenes } = planPlates({ only: ["WEDDING-BEACH-NIGHT"] });
    await makePlates({ adapters, scenes, onPlate: page.add, log: () => {} });
    expect(readdirSync(dir)).toEqual([]);
    expect((await fetch(base)).status).toBe(200);
    expect((await fetch(base.replace(page.token, "wrong"))).status).toBe(404);
    const state = await (await fetch(`${base}state.json`)).json();
    expect(state.scenes.find((s: { key: string }) => s.key === "WEDDING-BEACH-NIGHT").slots).toEqual([{ drawn: true, approved: false }, { drawn: true, approved: false }]);
    expect((await fetch(`${base}drawn/WEDDING-BEACH-NIGHT-1`)).headers.get("content-type")).toBe("image/jpeg");
    // Another site's page can't approve.
    expect((await fetch(`${base}approve/WEDDING-BEACH-NIGHT-1`, { method: "POST", headers: { Origin: "http://evil.example" } })).status).toBe(404);
    const origin = base.slice(0, base.indexOf(`/${page.token}`));
    expect((await fetch(`${base}approve/WEDDING-BEACH-NIGHT-2`, { method: "POST", headers: { Origin: origin } })).status).toBe(204);
    expect(readdirSync(dir)).toEqual(["WEDDING-BEACH-NIGHT-2.jpg"]);
    expect((await fetch(`${base}approve/DATE-BEACH-NIGHT-1`, { method: "POST", headers: { Origin: origin } })).status).toBe(404);
    expect((await fetch(`${base}unapprove/WEDDING-BEACH-NIGHT-2`, { method: "POST", headers: { Origin: origin } })).status).toBe(204);
    expect(readdirSync(dir)).toEqual([]);
    await new Promise((r) => page.server.close(r));
  });
});
