/** The AI engine's spend guard (server/engine/spend.mjs): hold the most, settle the real cost. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { EngineError } from "../../../server/engine/errors.mjs";
// @ts-expect-error plain JavaScript module
import { createSpendGuard } from "../../../server/engine/spend.mjs";

const dir = mkdtempSync(join(tmpdir(), "engine-spend-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(dir, `spend-${(n += 1)}.json`);
const caps = (total: number, daily: number) => ({ AI_ENGINE_BUDGET_USD: String(total), AI_ENGINE_DAILY_USD: String(daily) });

describe("the spend guard", () => {
  it("runs nothing until the owner sets the caps", async () => {
    const g = await createSpendGuard({ env: {}, file: fresh() });
    expect(() => g.reserve(0.01)).toThrow(EngineError);
    try {
      g.reserve(0.01);
    } catch (e) {
      expect((e as { code: string }).code).toBe("budget_spent");
    }
  });

  it("keeps to the smaller of the total and the daily cap", async () => {
    const g = await createSpendGuard({ env: caps(10, 1), file: fresh() });
    expect(g.left()).toBe(1);
    const a = g.reserve(0.6);
    expect(() => g.reserve(0.6)).toThrow(/budget_spent/);
    g.settle(a, 0.5);
    expect(g.left()).toBe(0.5);
    const t = await createSpendGuard({ env: caps(0.3, 5), file: fresh() });
    expect(() => t.reserve(0.31)).toThrow(/budget_spent/);
  });

  it("two holds can't pass a cap together", async () => {
    const g = await createSpendGuard({ env: caps(1, 1), file: fresh() });
    g.reserve(0.5);
    g.reserve(0.5);
    expect(() => g.reserve(0.01)).toThrow(/budget_spent/);
  });

  it("settling frees the hold and counts the real cost, even above the hold; a missing cost counts the hold", async () => {
    const g = await createSpendGuard({ env: caps(10, 10), file: fresh() });
    const a = g.reserve(0.2);
    expect(g.settle(a, 0.05)).toEqual({ paid: 0.05, over: false });
    const b = g.reserve(0.2);
    expect(g.settle(b, 0.3)).toEqual({ paid: 0.3, over: true });
    const c = g.reserve(0.2);
    expect(g.settle(c, undefined).paid).toBe(0.2);
    expect(g.settle(c, 5)).toEqual({ paid: 0, over: false });
    expect(g.snapshot()).toMatchObject({ spentUsd: 0.55, todayUsd: 0.55, reservedUsd: 0 });
  });

  it("starts each day afresh, keeping the total", async () => {
    let now = Date.parse("2026-12-11T23:00:00Z");
    const g = await createSpendGuard({ env: caps(10, 1), file: fresh(), now: () => now });
    g.settle(g.reserve(0.9), 0.9);
    expect(() => g.reserve(0.2)).toThrow(/budget_spent/);
    now = Date.parse("2026-12-12T01:00:00Z");
    expect(g.left()).toBe(1);
    expect(g.snapshot()).toMatchObject({ spentUsd: 0.9, todayUsd: 0 });
  });

  it("keeps what was spent in its file, and reads it back", async () => {
    const file = fresh();
    const g = await createSpendGuard({ env: caps(10, 10), file });
    g.settle(g.reserve(1), 0.42);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ totalUsd: 0.42, dayUsd: 0.42 });
    const again = await createSpendGuard({ env: caps(10, 10), file });
    expect(again.snapshot().spentUsd).toBe(0.42);
  });

  it("a job settles what it counted, on success and on failure", async () => {
    const g = await createSpendGuard({ env: caps(10, 10), file: fresh() });
    const out = await g.job(0.5, async (count: (usd: number) => number) => {
      count(0.075);
      count(0.075);
      return "done";
    });
    expect(out).toBe("done");
    expect(g.snapshot().spentUsd).toBe(0.15);
    await expect(
      g.job(0.5, async (count: (usd: number) => number) => {
        count(0.04);
        throw new EngineError("provider_error", { costUsd: 0.075 });
      }),
    ).rejects.toMatchObject({ code: "provider_error" });
    expect(g.snapshot()).toMatchObject({ spentUsd: 0.265, reservedUsd: 0 });
  });
});
