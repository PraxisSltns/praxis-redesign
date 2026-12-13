/**
 * Readies a photo for upload, in the browser: HEIC, PNG, WebP and large JPEGs become one JPEG no larger
 * than PHOTO_PREP.maxEdge on its longer side, turned the right way up. Nothing is uploaded here.
 *
 * HEIC is decoded by the browser itself. Safari (every iPhone browser, and Safari on a Mac) can; most
 * others can't, and then he is asked for a JPEG or to use the camera. (An iPhone's photo picker usually
 * hands the page a JPEG already.)
 */

export const PHOTO_PREP = {
  /** The longer edge of what is sent: enough for the face, small enough to send quickly. */
  maxEdge: 1600,
  /** The shorter edge below which a photo is too small to draw from. */
  minEdge: 480,
  quality: 0.88,
  /** A JPEG already within maxEdge and under this size is sent as it is. */
  keepJpegUnderBytes: 2 * 1024 * 1024,
  /** Files larger than this aren't read at all. */
  maxFileBytes: 30 * 1024 * 1024,
} as const;

export type PrepProblem = "not_an_image" | "too_large_file" | "heic_unsupported" | "unreadable" | "too_small";

export const isHeic = (file: { type: string; name: string }) => /^image\/hei[cf]/.test(file.type) || /\.(heic|heif)$/i.test(file.name);

/** Whether a file is a photo at all, and small enough to read. */
export function checkUpload(file: { type: string; name: string; size: number }): PrepProblem | null {
  if (!file.type.startsWith("image/") && !isHeic(file)) return "not_an_image";
  if (file.size > PHOTO_PREP.maxFileBytes) return "too_large_file";
  return null;
}

/** The size to draw at: the longer edge at most maxEdge, never enlarged. */
export function fitWithin(width: number, height: number, maxEdge: number = PHOTO_PREP.maxEdge): { width: number; height: number } {
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Whether a decoded photo must be redrawn as a JPEG, or can be sent as it is. */
export function needsRedraw(file: { type: string; size: number }, width: number, height: number): boolean {
  return file.type !== "image/jpeg" || Math.max(width, height) > PHOTO_PREP.maxEdge || file.size > PHOTO_PREP.keepJpegUnderBytes;
}

export const PREP_COPY: Record<PrepProblem, string> = {
  not_an_image: "That file isn’t a photo. Choose a photo instead.",
  too_large_file: "That file is too large to open. Choose a photo under 30 MB.",
  heic_unsupported: "This browser can’t open HEIC photos. Take the photo with the camera here, or choose a JPEG.",
  unreadable: "I couldn’t open that photo. Try another one, or take one with the camera.",
  too_small: "That photo is too small to draw from. Try a larger one, or take one with the camera.",
};

export type Prepared = { ok: true; image: string; width: number; height: number } | { ok: false; problem: PrepProblem };

async function decode(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() };
    } catch {
      /* some browsers decode with <img> only */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("unreadable"));
      i.src = url;
    });
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch (e) {
    URL.revokeObjectURL(url);
    throw e;
  }
}

const readAsDataUrl = (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("unreadable"));
    r.readAsDataURL(blob);
  });

/** A file he chose, as a JPEG data URL ready to check and send, or why it can't be used. */
export async function preparePhoto(file: File): Promise<Prepared> {
  const refused = checkUpload(file);
  if (refused) return { ok: false, problem: refused };
  let decoded;
  try {
    decoded = await decode(file);
  } catch {
    return { ok: false, problem: isHeic(file) ? "heic_unsupported" : "unreadable" };
  }
  try {
    if (Math.min(decoded.width, decoded.height) < PHOTO_PREP.minEdge) return { ok: false, problem: "too_small" };
    if (!needsRedraw(file, decoded.width, decoded.height)) return { ok: true, image: await readAsDataUrl(file), width: decoded.width, height: decoded.height };
    const size = fitWithin(decoded.width, decoded.height);
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { ok: false, problem: "unreadable" };
    // A transparent PNG goes onto white, not black.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, size.width, size.height);
    ctx.drawImage(decoded.source, 0, 0, size.width, size.height);
    return { ok: true, image: canvas.toDataURL("image/jpeg", PHOTO_PREP.quality), ...size };
  } finally {
    decoded.close();
  }
}
