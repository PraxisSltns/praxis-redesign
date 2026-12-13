/**
 * The selfie check in the browser: MediaPipe Face Landmarker (served from this site: /mediapipe and
 * /models, the same files as the face colours in onDevice.ts) finds up to two faces, then the first face's
 * box, head angles, sharpness and brightness are measured and judged by src/core/selfieCheck.ts. The photo
 * never leaves the device for this.
 */
import { brightnessOf, faceBox, headAngles, judgeSelfie, SELFIE_THRESHOLDS, sharpnessOf, toGrey, type SelfieMeasures, type SelfieProblem } from "../selfieCheck";
import { quietly } from "./onDevice";

type Result = {
  faceLandmarks: { x: number; y: number }[][];
  facialTransformationMatrixes?: { data: ArrayLike<number> }[];
};
type Landmarker = { detect(img: HTMLImageElement): Result };

let landmarker: Promise<Landmarker> | null = null;

/** Two faces at most: enough to tell "one" from "more than one". */
function selfieLandmarker(): Promise<Landmarker> {
  if (!landmarker) {
    landmarker = quietly(async () => {
      const vision = await import("@mediapipe/tasks-vision");
      const files = await vision.FilesetResolver.forVisionTasks("/mediapipe");
      return vision.FaceLandmarker.createFromOptions(files, {
        baseOptions: { modelAssetPath: "/models/face_landmarker.task", delegate: "CPU" },
        runningMode: "IMAGE",
        numFaces: SELFIE_THRESHOLDS.faces + 1,
        outputFacialTransformationMatrixes: true,
      });
    });
    landmarker.catch(() => (landmarker = null));
  }
  return landmarker;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("unreadable"));
    img.src = src;
  });
}

/** The face's crop, scaled to the width the sharpness threshold is set for, as grey levels. */
function faceCrop(img: HTMLImageElement, box: NonNullable<SelfieMeasures["box"]>): { grey: Float32Array; width: number; height: number } | null {
  const sx = Math.max(0, box.left * img.naturalWidth);
  const sy = Math.max(0, box.top * img.naturalHeight);
  const sw = Math.min(img.naturalWidth - sx, (box.right - box.left) * img.naturalWidth);
  const sh = Math.min(img.naturalHeight - sy, (box.bottom - box.top) * img.naturalHeight);
  if (sw < 8 || sh < 8) return null;
  const width = SELFIE_THRESHOLDS.sharpnessEdgePx;
  const height = Math.max(8, Math.round((sh / sw) * width));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, width, height);
  return { grey: toGrey(ctx.getImageData(0, 0, width, height).data, width, height), width, height };
}

export interface SelfieCheck {
  /** "checked": the problems are the answer. "unavailable": the check couldn't run here (an old browser). */
  status: "checked" | "unavailable";
  problems: SelfieProblem[];
  measures?: SelfieMeasures;
}

/** Checks a selfie held in this tab (a data URL). Never throws. */
export async function checkSelfie(dataUrl: string): Promise<SelfieCheck> {
  let img: HTMLImageElement;
  try {
    img = await loadImage(dataUrl);
  } catch {
    return { status: "checked", problems: ["no_face"] };
  }
  let found: Result;
  try {
    const face = await selfieLandmarker();
    found = await quietly(() => face.detect(img));
  } catch {
    return { status: "unavailable", problems: [] };
  }
  const faces = found.faceLandmarks?.length ?? 0;
  const measures: SelfieMeasures = { faces };
  if (faces >= 1) {
    const { box, faceShare } = faceBox(found.faceLandmarks[0]);
    Object.assign(measures, { box, faceShare });
    const matrix = found.facialTransformationMatrixes?.[0]?.data;
    if (matrix && matrix.length >= 16) Object.assign(measures, headAngles(matrix));
    const crop = faceCrop(img, box);
    if (crop) Object.assign(measures, { brightness: brightnessOf(crop.grey), sharpness: sharpnessOf(crop.grey, crop.width, crop.height) });
  }
  return { status: "checked", problems: judgeSelfie(measures), measures };
}
