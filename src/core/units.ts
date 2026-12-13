/**
 * Height and weight as he gives them (centimetres, or feet and inches; kilograms, or pounds), turned into
 * centimetres and kilograms and checked against the ranges in src/shared/body.mjs. Each problem has its
 * own wording, in the unit he chose.
 */
import { BODY_RANGES } from "../shared/body.mjs";

export const CM_PER_INCH = 2.54;
export const KG_PER_LB = 0.45359237;

export type HeightUnit = "cm" | "ft";
export type WeightUnit = "kg" | "lb";

export const cmFromFeetInches = (feet: number, inches: number) => (feet * 12 + inches) * CM_PER_INCH;
export const kgFromLb = (lb: number) => lb * KG_PER_LB;
export const lbFromKg = (kg: number) => kg / KG_PER_LB;

/** Centimetres as whole feet and inches, rounded to the nearest inch (5 ft 12 in becomes 6 ft 0 in). */
export function feetInchesFromCm(cm: number): { feet: number; inches: number } {
  const total = Math.round(cm / CM_PER_INCH);
  return { feet: Math.floor(total / 12), inches: total % 12 };
}

/** A number typed in a field, or null when it is empty or not a number. Commas count as decimal points. */
export function readNumber(text: string): number | null {
  const t = text.trim().replace(",", ".");
  if (!t || !/^\d+(\.\d+)?$/.test(t)) return null;
  return Number(t);
}

const LIMITS = {
  cm: `${BODY_RANGES.heightCm.min} to ${BODY_RANGES.heightCm.max} cm`,
  // Whole inches inside the range: the shortest that isn't under it, the tallest that isn't over it.
  ft: (() => {
    const lo = Math.ceil(BODY_RANGES.heightCm.min / CM_PER_INCH);
    const hi = Math.floor(BODY_RANGES.heightCm.max / CM_PER_INCH);
    return `${Math.floor(lo / 12)} ft ${lo % 12} in to ${Math.floor(hi / 12)} ft ${hi % 12} in`;
  })(),
  kg: `${BODY_RANGES.weightKg.min} to ${BODY_RANGES.weightKg.max} kg`,
  lb: `${Math.ceil(lbFromKg(BODY_RANGES.weightKg.min))} to ${Math.floor(lbFromKg(BODY_RANGES.weightKg.max))} lb`,
};

export type Reading = { value: number; error: null } | { value: null; error: string };

/** His height in centimetres, or what is wrong with it. */
export function readHeight(input: { unit: "cm"; cm: string } | { unit: "ft"; feet: string; inches: string }): Reading {
  let cm: number | null;
  if (input.unit === "cm") {
    cm = readNumber(input.cm);
    if (cm === null) return { value: null, error: "Enter your height in centimetres." };
  } else {
    const feet = readNumber(input.feet);
    const inches = input.inches.trim() === "" ? 0 : readNumber(input.inches);
    if (feet === null || inches === null || !Number.isInteger(feet)) return { value: null, error: "Enter your height in feet and inches." };
    if (inches >= 12) return { value: null, error: "Inches go up to 11. Use the feet box for the rest." };
    cm = cmFromFeetInches(feet, inches);
  }
  const { min, max } = BODY_RANGES.heightCm;
  if (cm < min || cm > max) return { value: null, error: `Height needs to be from ${LIMITS[input.unit]}.` };
  return { value: Math.round(cm * 10) / 10, error: null };
}

/** His weight in kilograms, or what is wrong with it. */
export function readWeight(input: { unit: WeightUnit; value: string }): Reading {
  const n = readNumber(input.value);
  if (n === null) return { value: null, error: input.unit === "kg" ? "Enter your weight in kilograms." : "Enter your weight in pounds." };
  const kg = input.unit === "kg" ? n : kgFromLb(n);
  const { min, max } = BODY_RANGES.weightKg;
  if (kg < min || kg > max) return { value: null, error: `Weight needs to be from ${LIMITS[input.unit]}.` };
  return { value: Math.round(kg * 10) / 10, error: null };
}
