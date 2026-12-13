/** The selfie check's thresholds (src/core/selfieCheck.ts), on fixed measurements: no camera, no model. */
import { describe, expect, it } from "vitest";
import { brightnessOf, deviceKind, faceBox, headAngles, judgeSelfie, retakeHint, SELFIE_THRESHOLDS as T, sharpnessOf, toGrey, type SelfieMeasures, type SelfieProblem } from "../selfieCheck";

/** A good selfie: one face, a third of the photo, facing the camera, sharp and evenly lit. */
const good: SelfieMeasures = { faces: 1, faceShare: 0.4, box: { left: 0.3, top: 0.2, right: 0.7, bottom: 0.6 }, yawDeg: 0, pitchDeg: 0, rollDeg: 0, sharpness: 200, brightness: 130 };

/** A rotation about one axis, as MediaPipe's column-major 4 by 4 matrix. */
function rotation(axis: "x" | "y" | "z", deg: number): number[] {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  const R = axis === "x" ? [[1, 0, 0], [0, c, -s], [0, s, c]] : axis === "y" ? [[c, 0, s], [0, 1, 0], [-s, 0, c]] : [[c, -s, 0], [s, c, 0], [0, 0, 1]];
  const m = new Array(16).fill(0);
  for (let row = 0; row < 3; row += 1) for (let col = 0; col < 3; col += 1) m[col * 4 + row] = R[row][col];
  m[15] = 1;
  return m;
}

describe("the selfie check's thresholds", () => {
  it("passes a good selfie", () => {
    expect(judgeSelfie(good)).toEqual([]);
  });

  it("wants exactly one face", () => {
    expect(judgeSelfie({ faces: 0 })).toEqual(["no_face"]);
    expect(judgeSelfie({ ...good, faces: 2 })).toEqual(["many_faces"]);
  });

  it("wants the face big enough, not too close, and not cut off", () => {
    expect(judgeSelfie({ ...good, faceShare: T.minFaceShare })).toEqual([]);
    expect(judgeSelfie({ ...good, faceShare: T.minFaceShare - 0.01 })).toEqual(["face_too_small"]);
    expect(judgeSelfie({ ...good, faceShare: T.maxFaceShare })).toEqual([]);
    expect(judgeSelfie({ ...good, faceShare: T.maxFaceShare + 0.01 })).toEqual(["face_too_close"]);
    expect(judgeSelfie({ ...good, box: { ...good.box!, top: 0 } })).toEqual(["face_cut_off"]);
    expect(judgeSelfie({ ...good, box: { ...good.box!, right: 1 } })).toEqual(["face_cut_off"]);
  });

  it("wants the head facing the camera: turned, tipped and tilted each have their own limit", () => {
    expect(judgeSelfie({ ...good, yawDeg: T.maxYawDeg })).toEqual([]);
    expect(judgeSelfie({ ...good, yawDeg: -(T.maxYawDeg + 1) })).toEqual(["turned_sideways"]);
    expect(judgeSelfie({ ...good, pitchDeg: T.maxPitchDeg + 1 })).toEqual(["looking_up_or_down"]);
    expect(judgeSelfie({ ...good, rollDeg: T.maxRollDeg + 1 })).toEqual(["head_tilted"]);
  });

  it("wants it sharp, and neither too dark nor too bright", () => {
    expect(judgeSelfie({ ...good, sharpness: T.minSharpness })).toEqual([]);
    expect(judgeSelfie({ ...good, sharpness: T.minSharpness - 1 })).toEqual(["blurry"]);
    expect(judgeSelfie({ ...good, brightness: T.minBrightness - 1 })).toEqual(["too_dark"]);
    expect(judgeSelfie({ ...good, brightness: T.maxBrightness + 1 })).toEqual(["too_bright"]);
  });

  it("lists every problem, the one to fix first at the front", () => {
    expect(judgeSelfie({ ...good, faceShare: 0.1, yawDeg: 40, brightness: 20, sharpness: 1 })).toEqual(["face_too_small", "turned_sideways", "too_dark", "blurry"]);
  });

  it("takes its numbers from the one config object", () => {
    const strict = { ...T, maxYawDeg: 5 };
    expect(judgeSelfie({ ...good, yawDeg: 10 })).toEqual([]);
    expect(judgeSelfie({ ...good, yawDeg: 10 }, strict)).toEqual(["turned_sideways"]);
  });
});

describe("measuring", () => {
  it("reads yaw, pitch and roll from MediaPipe's matrix", () => {
    expect(headAngles(rotation("y", 30)).yawDeg).toBeCloseTo(30, 5);
    expect(headAngles(rotation("x", -15)).pitchDeg).toBeCloseTo(-15, 5);
    expect(headAngles(rotation("z", 12)).rollDeg).toBeCloseTo(12, 5);
    const straight = headAngles(rotation("y", 0));
    expect([straight.yawDeg, straight.pitchDeg, straight.rollDeg].map((v) => Math.abs(Math.round(v)))).toEqual([0, 0, 0]);
  });

  it("boxes the face from its landmarks", () => {
    const { box, faceShare } = faceBox([
      { x: 0.3, y: 0.25 },
      { x: 0.6, y: 0.7 },
      { x: 0.45, y: 0.5 },
    ]);
    expect(box).toEqual({ left: 0.3, top: 0.25, right: 0.6, bottom: 0.7 });
    expect(faceShare).toBeCloseTo(0.45);
  });

  it("finds fine detail sharp and a flat face blurred, and measures the light", () => {
    const size = 32;
    const rgba = (value: (x: number, y: number) => number) => {
      const out = new Uint8ClampedArray(size * size * 4);
      for (let y = 0; y < size; y += 1)
        for (let x = 0; x < size; x += 1) {
          const v = value(x, y);
          out.set([v, v, v, 255], (y * size + x) * 4);
        }
      return out;
    };
    const checks = toGrey(rgba((x, y) => ((x + y) % 2 ? 200 : 60)), size, size);
    const flat = toGrey(rgba(() => 120), size, size);
    const soft = toGrey(rgba((x) => 100 + x), size, size);
    expect(sharpnessOf(checks, size, size)).toBeGreaterThan(T.minSharpness);
    expect(sharpnessOf(flat, size, size)).toBe(0);
    expect(sharpnessOf(soft, size, size)).toBeLessThan(T.minSharpness);
    expect(brightnessOf(flat)).toBeCloseTo(120);
    expect(brightnessOf(checks)).toBeCloseTo(130);
  });
});

describe("the retake hints", () => {
  const all: SelfieProblem[] = ["no_face", "many_faces", "face_too_small", "face_too_close", "face_cut_off", "turned_sideways", "looking_up_or_down", "head_tilted", "blurry", "too_dark", "too_bright"];

  it("give every problem its own hint, worded for a phone and for a desktop", () => {
    for (const p of all) {
      const phone = retakeHint(p, "phone");
      const desktop = retakeHint(p, "desktop");
      expect(phone.title).toBeTruthy();
      expect(phone.title).toBe(desktop.title);
      expect(phone.body).not.toBe(desktop.body);
    }
    expect(new Set(all.map((p) => retakeHint(p, "phone").title)).size).toBe(all.length);
    expect(retakeHint("too_dark", "phone").body).toBe("Hold the phone at arm’s length, facing a window.");
    expect(retakeHint("too_dark", "desktop").body).toBe("Sit facing a window, with the camera at eye level.");
  });

  it("never say the drawing is his body, and are in UK English", () => {
    const text = all.flatMap((p) => [retakeHint(p, "phone"), retakeHint(p, "desktop")]).map((h) => `${h.title} ${h.body}`).join(" ");
    expect(text).not.toMatch(/your body|color|center/i);
  });

  it("tell a phone from a desktop by its screen", () => {
    const media = (coarse: boolean, wide: boolean) => ({ matchMedia: (q: string) => ({ matches: q.includes("coarse") ? coarse : wide }) }) as unknown as Window;
    expect(deviceKind(media(true, false))).toBe("phone");
    expect(deviceKind(media(true, true))).toBe("desktop");
    expect(deviceKind(media(false, false))).toBe("desktop");
    expect(deviceKind(undefined)).toBe("desktop");
  });
});
