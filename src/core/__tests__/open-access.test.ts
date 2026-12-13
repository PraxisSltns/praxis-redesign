import { describe, expect, it } from "vitest";
import { stepsFor } from "../../a/lib/user";

describe("open access (VITE_OPEN_ACCESS)", () => {
  it("lets a visitor into try-on and Style DNA with no sign-in and no Premium step", () => {
    expect(stepsFor("tryon", null, { open: true })).toEqual([]);
    expect(stepsFor("dna", null, { open: true })).toEqual([]);
  });

  it("still offers sign-in when he asks for it, and the gates are back when it is off", () => {
    expect(stepsFor("signin", null, { open: true })).toEqual(["signin"]);
    expect(stepsFor("tryon", null, { open: false })).toEqual(["intro", "signin", "premium"]);
  });
});
