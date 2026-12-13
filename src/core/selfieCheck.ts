/**
 * The selfie check, before an avatar is drawn (docs/ai-engine.md, "Selfie check"). It runs on his device
 * only and is free: MediaPipe Face Landmarker finds the faces (src/core/adapters/selfieCheck.ts), and this
 * file judges what it found. Exactly one face, big enough and not cut off, facing the camera, sharp, and
 * neither too dark nor too bright.
 *
 * Everything here is a pure function of numbers, so the thresholds can be tested on fixed inputs. Every
 * threshold is in SELFIE_THRESHOLDS; nothing else in the code decides what passes.
 */

export const SELFIE_THRESHOLDS = {
  /** Faces in the photo: exactly this many. */
  faces: 1,
  /** The face mesh's box (brow to chin, no hair) as a share of the photo's height (or width, if larger): at least this... */
  minFaceShare: 0.18,
  /** ...and no more than this, or he is too close and the drawing loses his hair and jaw. */
  maxFaceShare: 0.8,
  /** The face's box must keep this share of the photo clear at each edge, or part of it is cut off. */
  edgeMargin: 0.01,
  /** Head turn, in degrees from facing the camera: left or right (yaw), up or down (pitch), and tilt (roll). */
  maxYawDeg: 20,
  maxPitchDeg: 20,
  maxRollDeg: 20,
  /** Sharpness: the variance of the Laplacian over the face, scaled to `sharpnessEdgePx` wide. */
  sharpnessEdgePx: 160,
  minSharpness: 35,
  /** Mean brightness of the face, 0 to 255. */
  minBrightness: 60,
  maxBrightness: 215,
} as const;

export type SelfieThresholds = { -readonly [K in keyof typeof SELFIE_THRESHOLDS]: number };

export type SelfieProblem =
  | "no_face"
  | "many_faces"
  | "face_too_small"
  | "face_too_close"
  | "face_cut_off"
  | "turned_sideways"
  | "looking_up_or_down"
  | "head_tilted"
  | "blurry"
  | "too_dark"
  | "too_bright";

export type Device = "phone" | "desktop";

/** What was measured on one photo. Angles in degrees; shares are of the photo; brightness 0 to 255. */
export interface SelfieMeasures {
  faces: number;
  /** The rest are about the first face, and missing when there is none. */
  faceShare?: number;
  /** The face's box, as shares of the photo: left, top, right, bottom. */
  box?: { left: number; top: number; right: number; bottom: number };
  yawDeg?: number;
  pitchDeg?: number;
  rollDeg?: number;
  sharpness?: number;
  brightness?: number;
}

/**
 * Everything wrong with the photo, most important first: the first is the one he is told about. An
 * empty list means it passes.
 */
export function judgeSelfie(m: SelfieMeasures, t: SelfieThresholds = SELFIE_THRESHOLDS): SelfieProblem[] {
  if (m.faces < 1) return ["no_face"];
  if (m.faces > t.faces) return ["many_faces"];
  const out: SelfieProblem[] = [];
  const b = m.box;
  if (b && (b.left < t.edgeMargin || b.top < t.edgeMargin || b.right > 1 - t.edgeMargin || b.bottom > 1 - t.edgeMargin)) out.push("face_cut_off");
  if (m.faceShare !== undefined && m.faceShare < t.minFaceShare) out.push("face_too_small");
  if (m.faceShare !== undefined && m.faceShare > t.maxFaceShare) out.push("face_too_close");
  if (m.yawDeg !== undefined && Math.abs(m.yawDeg) > t.maxYawDeg) out.push("turned_sideways");
  if (m.pitchDeg !== undefined && Math.abs(m.pitchDeg) > t.maxPitchDeg) out.push("looking_up_or_down");
  if (m.rollDeg !== undefined && Math.abs(m.rollDeg) > t.maxRollDeg) out.push("head_tilted");
  if (m.brightness !== undefined && m.brightness < t.minBrightness) out.push("too_dark");
  if (m.brightness !== undefined && m.brightness > t.maxBrightness) out.push("too_bright");
  if (m.sharpness !== undefined && m.sharpness < t.minSharpness) out.push("blurry");
  return out;
}

/* ------------------------------------------------------------ measuring */

/** The face's box from its landmarks (x and y as shares of the photo), and its share of the photo. */
export function faceBox(points: readonly { x: number; y: number }[]): { box: NonNullable<SelfieMeasures["box"]>; faceShare: number } {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const p of points) {
    left = Math.min(left, p.x);
    right = Math.max(right, p.x);
    top = Math.min(top, p.y);
    bottom = Math.max(bottom, p.y);
  }
  return { box: { left, top, right, bottom }, faceShare: Math.max(bottom - top, right - left) };
}

/**
 * Yaw, pitch and roll in degrees from MediaPipe's facial transformation matrix (4 by 4, column-major).
 * Facing the camera is 0, 0, 0.
 */
export function headAngles(matrix: ArrayLike<number>): { yawDeg: number; pitchDeg: number; rollDeg: number } {
  const r = (row: number, col: number) => matrix[col * 4 + row];
  const deg = (rad: number) => (rad * 180) / Math.PI;
  const clamp = (v: number) => Math.max(-1, Math.min(1, v));
  return {
    yawDeg: deg(Math.asin(clamp(-r(2, 0)))),
    pitchDeg: deg(Math.atan2(r(2, 1), r(2, 2))),
    rollDeg: deg(Math.atan2(r(1, 0), r(0, 0))),
  };
}

/** Grey levels (0 to 255) of an RGBA picture. */
export function toGrey(rgba: ArrayLike<number>, width: number, height: number): Float32Array {
  const grey = new Float32Array(width * height);
  for (let i = 0; i < width * height; i += 1) grey[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
  return grey;
}

/** Mean grey level. */
export function brightnessOf(grey: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < grey.length; i += 1) sum += grey[i];
  return grey.length ? sum / grey.length : 0;
}

/** Sharpness: the variance of the 4-neighbour Laplacian. A blurred face has little fine detail, so a low variance. */
export function sharpnessOf(grey: ArrayLike<number>, width: number, height: number): number {
  if (width < 3 || height < 3) return 0;
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      const lap = grey[i - 1] + grey[i + 1] + grey[i - width] + grey[i + width] - 4 * grey[i];
      sum += lap;
      sumSq += lap * lap;
      n += 1;
    }
  }
  const mean = sum / n;
  return sumSq / n - mean * mean;
}

/* ------------------------------------------------------------ what he is told */

const PHONE_BASE = "Hold the phone at arm’s length, facing a window.";
const DESKTOP_BASE = "Sit facing a window, with the camera at eye level.";

const HINTS: Record<SelfieProblem, { title: string; phone: string; desktop: string }> = {
  no_face: { title: "I couldn’t find a face.", phone: `${PHONE_BASE} Keep your whole face in the frame.`, desktop: `${DESKTOP_BASE} Keep your whole face in view.` },
  many_faces: { title: "There’s more than one face.", phone: "Take it on your own, with no one behind you and no photos of faces in the background.", desktop: "Take it on your own, with no one behind you and no posters or screens with faces behind you." },
  face_too_small: { title: "Your face is too far away.", phone: "Bring the phone a little closer, so your face fills about half the frame.", desktop: "Move closer to the camera, so your face fills about half the frame." },
  face_too_close: { title: "Your face is too close.", phone: `${PHONE_BASE} Your hair and chin should both be in the frame.`, desktop: "Sit back a little, so your hair and chin are both in view." },
  face_cut_off: { title: "Part of your face is cut off.", phone: "Hold the phone straight in front of you, with your face in the middle of the frame.", desktop: "Move so your face is in the middle of the picture, with space around it." },
  turned_sideways: { title: "Your head is turned to the side.", phone: "Look straight into the camera, with your nose towards the lens.", desktop: "Turn to face the screen, and look straight into the camera." },
  looking_up_or_down: { title: "Your head is tipped up or down.", phone: "Hold the phone level with your eyes, not above or below.", desktop: "Raise or lower the screen so the camera is at eye level." },
  head_tilted: { title: "Your head is tilted.", phone: "Keep your head straight, with your eyes level.", desktop: "Sit up straight, with your eyes level." },
  blurry: { title: "The photo is blurry.", phone: "Hold the phone still with both hands, and wipe the lens.", desktop: "Keep still while it takes the photo, and wipe the camera lens." },
  too_dark: { title: "It’s too dark to see your face.", phone: PHONE_BASE, desktop: DESKTOP_BASE },
  too_bright: { title: "It’s too bright to see your face.", phone: "Move out of direct sun, and face a window instead.", desktop: "Close the blind on any direct sun, and sit facing a window." },
};

/** The retake hint for one problem, worded for his device. */
export function retakeHint(problem: SelfieProblem, device: Device): { title: string; body: string } {
  const h = HINTS[problem];
  return { title: h.title, body: device === "phone" ? h.phone : h.desktop };
}

/** Phone or desktop, from the browser: a touch screen that is narrower than a laptop counts as a phone. */
export function deviceKind(win: Pick<Window, "matchMedia"> | undefined = typeof window !== "undefined" ? window : undefined): Device {
  if (!win?.matchMedia) return "desktop";
  return win.matchMedia("(pointer: coarse)").matches && !win.matchMedia("(min-width: 1024px)").matches ? "phone" : "desktop";
}
