/**
 * The body an avatar is drawn with. A selfie shows only the face, so the customer gives his height, his
 * weight and his build, and the avatar job (server/engine/pipelines.mjs) draws him with them. Only the
 * build class and the height band are kept: the weight is used to work out the class, then dropped.
 * Shared by the page (the choices) and the server (the check and the words sent to the image model).
 */

/** Build: the id, what the customer reads, and the words the image model gets. */
export const BUILDS = [
  { id: "slim", label: "Slim", words: "a slim, lean build with narrow shoulders" },
  { id: "average", label: "Average", words: "an average, medium build" },
  { id: "athletic", label: "Athletic", words: "an athletic build with defined shoulders and a trim waist" },
  { id: "broad", label: "Broad", words: "a broad, solid build with wide shoulders and chest" },
  { id: "heavier", label: "Heavier", words: "a heavier build with a fuller chest and stomach" },
];

/** Height, in bands: the id, what the customer reads, and the words the image model gets. */
export const STATURES = [
  { id: "short", label: "Under 170 cm", words: "about 165 cm tall" },
  { id: "medium", label: "170 to 180 cm", words: "about 175 cm tall" },
  { id: "tall", label: "180 to 190 cm", words: "about 185 cm tall" },
  { id: "very_tall", label: "Over 190 cm", words: "about 193 cm tall" },
];

/**
 * The ranges the form accepts, in centimetres and kilograms. Feet and inches, and pounds, are converted
 * in the page (src/core/units.ts) and checked against the same numbers.
 */
export const BODY_RANGES = { heightCm: { min: 140, max: 220 }, weightKg: { min: 35, max: 250 } };

/** The height band for a height in centimetres: the band's lower edge is inclusive. */
export function statureFor(heightCm) {
  if (!(heightCm > 0)) return null;
  if (heightCm < 170) return "short";
  if (heightCm < 180) return "medium";
  if (heightCm < 190) return "tall";
  return "very_tall";
}

/** Body mass index, from centimetres and kilograms; null when either is missing. */
export function bmi(heightCm, weightKg) {
  if (!(heightCm > 0) || !(weightKg > 0)) return null;
  const m = heightCm / 100;
  return weightKg / (m * m);
}

/**
 * The build class a BMI suggests. Athletic can't be told from a BMI, so it only ever comes from his own
 * pick. Bands: under 20 slim, under 25 average, under 30 broad, then heavier.
 */
export function buildForBmi(value) {
  if (!(value > 0)) return null;
  if (value < 20) return "slim";
  if (value < 25) return "average";
  if (value < 30) return "broad";
  return "heavier";
}

/**
 * The body to draw, from what the form sent: his height gives the band; his weight, with his height,
 * gives a build class, but the build he picked wins. Only the two ids come out: the weight is used here
 * and dropped, so it is never stored, logged or passed on. Null when the answers are missing or out of
 * range.
 */
export function bodyFrom(answers) {
  const h = Number(answers?.heightCm);
  const w = answers?.weightKg === undefined || answers?.weightKg === null || answers?.weightKg === "" ? null : Number(answers.weightKg);
  const { heightCm, weightKg } = BODY_RANGES;
  if (!Number.isFinite(h) || h < heightCm.min || h > heightCm.max) return null;
  if (w !== null && (!Number.isFinite(w) || w < weightKg.min || w > weightKg.max)) return null;
  const picked = BUILDS.some((b) => b.id === answers?.build) ? answers.build : null;
  const build = picked ?? buildForBmi(w === null ? null : bmi(h, w));
  if (!build) return null;
  return { build, stature: statureFor(h), buildFrom: picked ? "picked" : "weight" };
}

/** The body a request names, or null when either answer is missing or unknown. */
export function readBody(body) {
  const build = BUILDS.find((b) => b.id === body?.build);
  const stature = STATURES.find((s) => s.id === body?.stature);
  return build && stature ? { build, stature } : null;
}
