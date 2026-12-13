export type BuildId = "slim" | "average" | "athletic" | "broad" | "heavier";
export type StatureId = "short" | "medium" | "tall" | "very_tall";
export interface BodyChoice<T extends string> {
  id: T;
  label: string;
  words: string;
}
export declare const BUILDS: readonly BodyChoice<BuildId>[];
export declare const STATURES: readonly BodyChoice<StatureId>[];
export declare function readBody(body: unknown): { build: BodyChoice<BuildId>; stature: BodyChoice<StatureId> } | null;
export declare const BODY_RANGES: { heightCm: { min: number; max: number }; weightKg: { min: number; max: number } };
export declare function statureFor(heightCm: number): StatureId | null;
export declare function bmi(heightCm: number, weightKg: number): number | null;
export declare function buildForBmi(value: number | null): Exclude<BuildId, "athletic"> | null;
export declare function bodyFrom(answers: { heightCm?: unknown; weightKg?: unknown; build?: unknown } | null | undefined): { build: BuildId; stature: StatureId; buildFrom: "picked" | "weight" } | null;
