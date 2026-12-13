/** Height and weight: the unit conversion, the ranges, and the body worked out from them (weight dropped). */
import { describe, expect, it } from "vitest";
import { bmi, BODY_RANGES, bodyFrom, buildForBmi, statureFor } from "../../shared/body.mjs";
import { cmFromFeetInches, feetInchesFromCm, kgFromLb, lbFromKg, readHeight, readNumber, readWeight } from "../units";
import { fitWithin, isHeic, needsRedraw, checkUpload, PHOTO_PREP } from "../photoPrep";

describe("unit conversion", () => {
  it("turns feet and inches into centimetres and back", () => {
    expect(cmFromFeetInches(6, 0)).toBeCloseTo(182.88);
    expect(cmFromFeetInches(5, 9)).toBeCloseTo(175.26);
    expect(feetInchesFromCm(182.88)).toEqual({ feet: 6, inches: 0 });
    expect(feetInchesFromCm(175)).toEqual({ feet: 5, inches: 9 });
    // 5 ft 11.8 in rounds up to 6 ft 0 in, never 5 ft 12 in.
    expect(feetInchesFromCm(182.4)).toEqual({ feet: 6, inches: 0 });
  });

  it("turns pounds into kilograms and back", () => {
    expect(kgFromLb(100)).toBeCloseTo(45.359);
    expect(lbFromKg(80)).toBeCloseTo(176.37);
    expect(kgFromLb(lbFromKg(73))).toBeCloseTo(73);
  });

  it("reads typed numbers, with a comma as a decimal point, and nothing else", () => {
    expect(readNumber(" 72,5 ")).toBe(72.5);
    expect(readNumber("180")).toBe(180);
    expect(readNumber("")).toBeNull();
    expect(readNumber("1.8m")).toBeNull();
    expect(readNumber("-70")).toBeNull();
  });
});

describe("the ranges", () => {
  it("takes a height in either unit, inside the range", () => {
    expect(readHeight({ unit: "cm", cm: "178" })).toEqual({ value: 178, error: null });
    expect(readHeight({ unit: "ft", feet: "5", inches: "10" }).value).toBeCloseTo(177.8);
    expect(readHeight({ unit: "ft", feet: "6", inches: "" }).value).toBeCloseTo(182.9);
    // The limits it states in feet and inches are ones it takes.
    expect(readHeight({ unit: "ft", feet: "7", inches: "2" }).value).toBeCloseTo(218.4);
    expect(readHeight({ unit: "ft", feet: "4", inches: "8" }).value).toBeCloseTo(142.2);
    expect(readHeight({ unit: "ft", feet: "4", inches: "7" }).value).toBeNull();
    expect(readHeight({ unit: "cm", cm: String(BODY_RANGES.heightCm.max) }).value).toBe(BODY_RANGES.heightCm.max);
  });

  it("says what's wrong with a height, in the unit he chose", () => {
    expect(readHeight({ unit: "cm", cm: "" }).error).toBe("Enter your height in centimetres.");
    expect(readHeight({ unit: "cm", cm: "95" }).error).toBe("Height needs to be from 140 to 220 cm.");
    expect(readHeight({ unit: "cm", cm: "250" }).error).toBe("Height needs to be from 140 to 220 cm.");
    expect(readHeight({ unit: "ft", feet: "8", inches: "0" }).error).toBe("Height needs to be from 4 ft 8 in to 7 ft 2 in.");
    expect(readHeight({ unit: "ft", feet: "5", inches: "12" }).error).toBe("Inches go up to 11. Use the feet box for the rest.");
    expect(readHeight({ unit: "ft", feet: "5.5", inches: "0" }).error).toBe("Enter your height in feet and inches.");
  });

  it("takes a weight in either unit, inside the range, and says what's wrong otherwise", () => {
    expect(readWeight({ unit: "kg", value: "82" })).toEqual({ value: 82, error: null });
    expect(readWeight({ unit: "lb", value: "180" }).value).toBeCloseTo(81.6);
    expect(readWeight({ unit: "kg", value: "20" }).error).toBe("Weight needs to be from 35 to 250 kg.");
    expect(readWeight({ unit: "lb", value: "600" }).error).toBe("Weight needs to be from 78 to 551 lb.");
    // Its stated limits in pounds are inside the range.
    expect(readWeight({ unit: "lb", value: "78" }).value).not.toBeNull();
    expect(readWeight({ unit: "lb", value: "551" }).value).not.toBeNull();
    expect(readWeight({ unit: "lb", value: "" }).error).toBe("Enter your weight in pounds.");
  });
});

describe("the body from height and weight", () => {
  it("puts a height in its band, lower edges inclusive", () => {
    expect([169.9, 170, 179.9, 180, 190].map(statureFor)).toEqual(["short", "medium", "medium", "tall", "very_tall"]);
  });

  it("works out a build class from the BMI; athletic only ever comes from his pick", () => {
    expect(bmi(180, 81)).toBeCloseTo(25);
    expect([18, 19.99, 20, 24.9, 25, 29.9, 30].map(buildForBmi)).toEqual(["slim", "slim", "average", "average", "broad", "broad", "heavier"]);
    expect(bodyFrom({ heightCm: 180, weightKg: 70 })).toEqual({ build: "average", stature: "tall", buildFrom: "weight" });
    expect(bodyFrom({ heightCm: 175, weightKg: 100 })).toEqual({ build: "heavier", stature: "medium", buildFrom: "weight" });
  });

  it("lets the build he picked win, and never passes his weight on", () => {
    const out = bodyFrom({ heightCm: 175, weightKg: 100, build: "athletic" });
    expect(out).toEqual({ build: "athletic", stature: "medium", buildFrom: "picked" });
    expect(JSON.stringify(out)).not.toMatch(/100|weight/i);
  });

  it("refuses answers out of range or missing", () => {
    expect(bodyFrom({ heightCm: 100, weightKg: 70 })).toBeNull();
    expect(bodyFrom({ heightCm: 180, weightKg: 400 })).toBeNull();
    expect(bodyFrom({ heightCm: 180 })).toBeNull();
    expect(bodyFrom({ heightCm: 180, build: "slim" })).toEqual({ build: "slim", stature: "tall", buildFrom: "picked" });
    expect(bodyFrom({ heightCm: 180, weightKg: 70, build: "huge" })?.buildFrom).toBe("weight");
  });
});

describe("readying an upload", () => {
  it("knows HEIC by its type or its name", () => {
    expect(isHeic({ type: "image/heic", name: "x" })).toBe(true);
    expect(isHeic({ type: "", name: "IMG_0001.HEIC" })).toBe(true);
    expect(isHeic({ type: "image/jpeg", name: "a.jpg" })).toBe(false);
    expect(checkUpload({ type: "", name: "IMG_0001.heic", size: 3e6 })).toBeNull();
    expect(checkUpload({ type: "application/pdf", name: "a.pdf", size: 1 })).toBe("not_an_image");
    expect(checkUpload({ type: "image/jpeg", name: "a.jpg", size: PHOTO_PREP.maxFileBytes + 1 })).toBe("too_large_file");
  });

  it("shrinks to the longest edge allowed, never enlarges, and redraws anything but a small JPEG", () => {
    expect(fitWithin(4032, 3024)).toEqual({ width: 1600, height: 1200 });
    expect(fitWithin(3024, 4032)).toEqual({ width: 1200, height: 1600 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
    expect(needsRedraw({ type: "image/jpeg", size: 500_000 }, 1200, 1600)).toBe(false);
    expect(needsRedraw({ type: "image/jpeg", size: 500_000 }, 3024, 4032)).toBe(true);
    expect(needsRedraw({ type: "image/jpeg", size: 3e6 }, 1200, 1600)).toBe(true);
    expect(needsRedraw({ type: "image/png", size: 500_000 }, 800, 600)).toBe(true);
    expect(needsRedraw({ type: "image/heic", size: 500_000 }, 800, 600)).toBe(true);
  });
});
