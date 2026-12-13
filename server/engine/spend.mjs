/**
 * The engine's spend guard. A job holds the most it can cost before it starts, and settles what it
 * really cost afterwards, so two jobs at once can never pass a cap together.
 *
 * Caps, from the environment, both 0 by default, so nothing runs until the owner sets a number:
 *   AI_ENGINE_BUDGET_USD   in all
 *   AI_ENGINE_DAILY_USD    a day (UTC)
 *
 * What was spent is kept in a small JSON file (no pictures, no people): AI_ENGINE_SPEND_FILE, or
 * engine-spend.json beside the outfit pictures (server/visuals.mjs), never the temp folder, where a
 * clean-up would quietly reset the cap (docs/reports/week-4.md).
 *
 * The real cost is counted as it was, even above the hold (marked `over`), so the ledger never hides
 * a price that was wrong. A cost that is missing or not a number counts as the whole hold.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EngineError } from "./errors.mjs";

const num = (v, fallback = 0) => {
  const n = Number(v);
  return v !== undefined && v !== null && v !== "" && Number.isFinite(n) && n >= 0 ? n : fallback;
};
const round = (n) => Math.round(n * 10000) / 10000;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

async function defaultFile(env) {
  const named = String(env.AI_ENGINE_SPEND_FILE ?? "").trim();
  if (named) return named;
  const { visualsDir } = await import("../visuals.mjs");
  return join(visualsDir(), "engine-spend.json");
}

export async function createSpendGuard({ env = process.env, file, now = () => Date.now() } = {}) {
  const path = file === undefined ? await defaultFile(env) : file;
  const state = { totalUsd: 0, day: "", dayUsd: 0 };
  let reserved = 0;
  let holds = 0;

  if (path) {
    try {
      const saved = JSON.parse(readFileSync(path, "utf8"));
      Object.assign(state, { totalUsd: num(saved.totalUsd), day: String(saved.day ?? ""), dayUsd: num(saved.dayUsd) });
    } catch {
      /* nothing spent yet */
    }
  }

  const save = () => {
    if (!path) return;
    try {
      writeFileSync(path, JSON.stringify({ ...state, at: new Date(now()).toISOString() }));
    } catch {
      /* kept in memory */
    }
  };

  const caps = () => ({ totalUsd: num(env.AI_ENGINE_BUDGET_USD), dailyUsd: num(env.AI_ENGINE_DAILY_USD) });
  const today = () => {
    const d = dayOf(now());
    if (state.day !== d) Object.assign(state, { day: d, dayUsd: 0 });
    return d;
  };

  /** What can still be held: the smaller of what's left in all and what's left today, less the holds. */
  function left() {
    today();
    const c = caps();
    return round(Math.min(c.totalUsd - state.totalUsd, c.dailyUsd - state.dayUsd) - reserved);
  }

  function reserve(maxUsd, label = "") {
    if (!(Number.isFinite(maxUsd) && maxUsd > 0)) throw new EngineError("validation_error", { reason: "a hold must be a positive amount", retryable: false });
    const free = left();
    if (free < maxUsd) throw new EngineError("budget_spent", { reason: `${label ? `${label} ` : ""}needs $${maxUsd.toFixed(4)}, $${Math.max(0, free).toFixed(4)} left`, retryable: false });
    reserved = round(reserved + maxUsd);
    holds += 1;
    return { id: holds, maxUsd, label, settled: false };
  }

  /** Holds more on an existing hold (a retry of a paid stage); budget_spent when that would pass a cap. */
  function extend(hold, moreUsd, label = hold?.label ?? "") {
    if (!hold || hold.settled) throw new EngineError("validation_error", { reason: "no open hold to extend", retryable: false });
    if (!(Number.isFinite(moreUsd) && moreUsd > 0)) return hold;
    const free = left();
    if (free < moreUsd) throw new EngineError("budget_spent", { reason: `${label ? `${label} ` : ""}needs $${moreUsd.toFixed(4)} more, $${Math.max(0, free).toFixed(4)} left`, retryable: false });
    reserved = round(reserved + moreUsd);
    hold.maxUsd = round(hold.maxUsd + moreUsd);
    return hold;
  }

  function settle(hold, costUsd) {
    if (!hold || hold.settled) return { paid: 0, over: false };
    hold.settled = true;
    reserved = Math.max(0, round(reserved - hold.maxUsd));
    const paid = round(num(costUsd, hold.maxUsd));
    today();
    state.totalUsd = round(state.totalUsd + paid);
    state.dayUsd = round(state.dayUsd + paid);
    save();
    return { paid, over: paid > hold.maxUsd };
  }

  /**
   * Holds maxUsd, runs fn(count), and settles what was counted. Each adapter's costUsd goes to count().
   * On a failure, what the error says it may have cost is counted too, and the error goes on.
   */
  async function job(maxUsd, fn, label = "") {
    const hold = reserve(maxUsd, label);
    let cost = 0;
    const count = (usd) => {
      cost = round(cost + num(usd));
      return cost;
    };
    try {
      const out = await fn(count);
      settle(hold, cost);
      return out;
    } catch (e) {
      settle(hold, round(cost + num(e?.costUsd)));
      throw e;
    }
  }

  function snapshot() {
    today();
    return { ...caps(), spentUsd: state.totalUsd, todayUsd: state.dayUsd, reservedUsd: reserved, leftUsd: Math.max(0, left()) };
  }

  return { reserve, extend, settle, job, left, snapshot };
}
