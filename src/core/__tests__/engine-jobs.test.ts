/**
 * The job runner (server/engine/runner.mjs) on a small scripted pipeline: stage order, deadlines, stage
 * caps, cancel, retry by cause, resuming after a failure, and the spend settled however a job ends. The
 * adapters here are scripted functions and the clock is the test's: nothing reaches a provider.
 */
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript module
import { createRunner } from "../../../server/engine/runner.mjs";
// @ts-expect-error plain JavaScript module
import { createMemoryJobStore } from "../../../server/engine/store.mjs";
// @ts-expect-error plain JavaScript module
import { createSpendGuard } from "../../../server/engine/spend.mjs";
// @ts-expect-error plain JavaScript module
import { EngineError } from "../../../server/engine/errors.mjs";
// @ts-expect-error plain JavaScript module
import { GEMINI_MODELS } from "../../../server/engine/config.mjs";
// @ts-expect-error plain JavaScript module
import { stageLine } from "../../../server/engine/log.mjs";

type Ctx = { signal: AbortSignal; timeoutMs: number; model: string };
type Call = (input: Record<string, unknown>, ctx: Ctx) => Promise<{ output: unknown; costUsd: number }>;
type Tools = { call: (cap: string, input: Record<string, unknown>) => Promise<unknown>; settings: unknown };
type Job = {
  id: string;
  status: string;
  stage: string | null;
  progress: string;
  stageIndex: number;
  costUsd: number;
  outputs: Record<string, unknown>;
  result: unknown;
  error: { code: string; retryable: boolean } | null;
  stages: { name: string; status: string; attempts: number; costUsd: number; scores: unknown }[];
};

const PRICE = 0.1;
const SETTINGS = {
  ttlMs: 60_000,
  retries: 2,
  backoffMs: 100,
  minSimilarity: 80,
  kinds: {
    demo: {
      deadlineMs: 10_000,
      stages: { a: { capMs: 3000, expectMs: 1000 }, b: { capMs: 3000, expectMs: 1000 }, c: { capMs: 3000, expectMs: 1000 } },
    },
  },
};

/** A pipeline of three stages, a, b and c, each one tryOnGarment call on the previous stage's output. */
function demoPipeline(extra: { check?: (job: Job) => void } = {}) {
  const stage = (name: string, from: string | null) => ({
    name,
    progress: () => `Doing ${name}.`,
    estimateUsd: () => PRICE,
    async run(job: Job, tools: Tools) {
      const value = await tools.call("tryOnGarment", { from: from ? job.outputs[from] : "photo", stage: name });
      if (name === "c") extra.check?.(job);
      return { value, scores: { stage: name.charCodeAt(0) } };
    },
  });
  return {
    demo: {
      startText: "Starting.",
      doneText: "Done.",
      prepare: async (input: unknown) => input,
      stages: [stage("a", null), stage("b", "a"), stage("c", "b")],
      result: (job: Job) => ({ final: job.outputs.c }),
    },
  };
}

/** A runner with a clock the adapters move, a $10 in-memory budget and recorded logs and pauses. */
async function setup(script: (input: Record<string, unknown>, ctx: Ctx, clock: { t: number }) => Promise<{ output: unknown; costUsd: number }>, options: { settings?: typeof SETTINGS; check?: (job: Job) => void; capsUsd?: number } = {}) {
  const clock = { t: 1_000_000 };
  const calls: { stage: unknown; model: string; timeoutMs: number }[] = [];
  const tryOnGarment: Call = async (input, ctx) => {
    calls.push({ stage: input.stage, model: ctx.model, timeoutMs: ctx.timeoutMs });
    return script(input, ctx, clock);
  };
  const guard = await createSpendGuard({ env: { AI_ENGINE_BUDGET_USD: String(options.capsUsd ?? 10), AI_ENGINE_DAILY_USD: String(options.capsUsd ?? 10) }, file: null, now: () => clock.t });
  const lines: Record<string, unknown>[] = [];
  const pauses: number[] = [];
  const settings = options.settings ?? SETTINGS;
  const runner = createRunner({
    store: createMemoryJobStore({ ttlMs: settings.ttlMs, now: () => clock.t }),
    adapters: { tryOnGarment, judgeImage: tryOnGarment },
    guard,
    pipelines: demoPipeline({ check: options.check }),
    env: {},
    settings,
    now: () => clock.t,
    sleep: async (ms: number) => {
      pauses.push(ms);
      clock.t += ms;
    },
    log: (f: Record<string, unknown>) => lines.push(f),
  });
  const run = async (input: unknown = {}) => {
    const job: Job = await runner.start("demo", input, { owner: "me" });
    await runner.done(job.id);
    return (await runner.get(job.id)) as Job;
  };
  return { runner, guard, clock, calls, lines, pauses, run };
}

const ok = (clock: { t: number }, ms = 500) => {
  clock.t += ms;
  return { output: `picture-${clock.t}`, costUsd: PRICE };
};
const fail = (code: string, retryable: boolean, extra: Record<string, unknown> = {}) => Object.assign(new EngineError(code, { status: 503, reason: "busy", retryable, ...extra }));

describe("a job's stages", () => {
  it("run in order, each on the one before, with one log line per stage", async () => {
    const s = await setup(async (_i, _c, clock) => ok(clock));
    const job = await s.run();
    expect(job.status).toBe("succeeded");
    expect(s.calls.map((c) => c.stage)).toEqual(["a", "b", "c"]);
    expect(job.stages.map((x) => x.status)).toEqual(["done", "done", "done"]);
    expect(job.result).toEqual({ final: job.outputs.c });
    expect(job.progress).toBe("Done.");
    expect(s.lines.map((l) => [l.stage, l.outcome])).toEqual([
      ["a", "ok"],
      ["b", "ok"],
      ["c", "ok"],
    ]);
    expect(s.lines[0]).toMatchObject({ jobId: job.id, kind: "demo", attempts: 1, costUsd: PRICE, scores: { stage: 97 } });
    expect(job.costUsd).toBeCloseTo(0.3);
  });

  it("logs a line with the job, stage, outcome, status, time, cost and scores, and never a picture", () => {
    const line = stageLine({ jobId: "j1", kind: "tryon", stage: "top", outcome: "failed", status: 429, ms: 812.4, costUsd: 0.075, code: "rate_limited", scores: { similarity: 97.456, top: true, picture: "data:image/jpeg;base64,AAAA", note: "x".repeat(100) } });
    expect(line).toBe('engine job=j1 kind=tryon stage=top outcome=failed attempts=1 status=429 ms=812 cost=0.0750 code=rate_limited scores={"similarity":97.46,"top":true}');
    expect(stageLine({ jobId: "j", kind: "k", stage: "s", outcome: "failed", note: `see data:image/png;base64,${"A".repeat(80)} and https://fal.media/files/x.png` })).not.toMatch(/data:image|AAAA|files\/x/);
  });
});

describe("deadlines", () => {
  it("never starts a stage when it and the stages after it no longer fit, and says it timed out", async () => {
    // a takes 8.5 s of a 10 s job: b and c need about 2 s together, so b never starts.
    const s = await setup(async (input, _c, clock) => ok(clock, input.stage === "a" ? 8500 : 500));
    const job = await s.run();
    expect(job.status).toBe("failed");
    expect(job.error).toMatchObject({ code: "timed_out", retryable: true });
    expect(s.calls.map((c) => c.stage)).toEqual(["a"]);
    expect(s.lines.at(-1)).toMatchObject({ stage: "b", outcome: "not_started", code: "timed_out" });
  });

  it("gives each call no more than the stage's cap, and never the time the later stages need", async () => {
    const s = await setup(async (_i, _c, clock) => ok(clock));
    await s.run();
    // a: capped at 3 s. c: 10 s less 1 s used, nothing after it, still capped at 3 s.
    expect(s.calls.every((c) => c.timeoutMs <= 3000)).toBe(true);
    const tight = await setup(async (input, _c, clock) => ok(clock, input.stage === "a" ? 6500 : 100), { settings: { ...SETTINGS } });
    await tight.run();
    // b starts at 6.5 s with c's 1 s to keep: 10 − 6.5 − 1 = 2.5 s, under b's 3 s cap.
    expect(tight.calls.find((c) => c.stage === "b")?.timeoutMs).toBe(2500);
  });
});

describe("retry by cause", () => {
  it("reruns a stage after a retryable error, at most twice, with a growing pause", async () => {
    let n = 0;
    const s = await setup(async (input, _c, clock) => {
      if (input.stage === "b" && n++ < 2) throw fail("rate_limited", true);
      return ok(clock);
    });
    const job = await s.run();
    expect(job.status).toBe("succeeded");
    expect(job.stages[1].attempts).toBe(3);
    expect(s.pauses).toEqual([100, 200]);

    const always = await setup(async (input, _c, clock) => {
      if (input.stage === "b") throw fail("provider_error", true);
      return ok(clock);
    });
    const failed = await always.run();
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatchObject({ code: "provider_error", retryable: true });
    expect(always.calls.filter((c) => c.stage === "b")).toHaveLength(3);
    expect(always.lines.at(-1)).toMatchObject({ stage: "b", outcome: "failed", status: 503, attempts: 3 });
  });

  it("moves to the next model in the config list when a model is unavailable, and stays on it", async () => {
    const s = await setup(async (_input, ctx, clock) => {
      if (ctx.model === "fal-ai/fashn/tryon/v1.6") throw fail("model_unavailable", false, { status: 404 });
      return ok(clock);
    });
    // tryOnGarment has one model: with none left, model_unavailable stops the job.
    const job = await s.run();
    expect(job.error?.code).toBe("model_unavailable");
    expect(s.calls).toHaveLength(1);

    // judgeImage has three: the runner walks the Gemini list.
    const g = await setup(async (_input, ctx, clock) => {
      if (ctx.model === GEMINI_MODELS[0]) throw fail("model_unavailable", false, { status: 404 });
      return ok(clock);
    });
    const pipelines = demoPipeline();
    for (const st of pipelines.demo.stages) st.run = async (job: Job, tools: Tools) => ({ value: await tools.call("judgeImage", { stage: st.name, from: job.id }), scores: { stage: 0 } });
    const viaGemini = createRunner({ store: createMemoryJobStore({ ttlMs: 60_000, now: () => g.clock.t }), adapters: { judgeImage: async (i: Record<string, unknown>, c: Ctx) => (g.calls.push({ stage: i.stage, model: c.model, timeoutMs: c.timeoutMs }), c.model === GEMINI_MODELS[0] ? Promise.reject(fail("model_unavailable", false)) : ok(g.clock)) }, guard: g.guard, pipelines, env: {}, settings: SETTINGS, now: () => g.clock.t, sleep: async () => {}, log: () => {} });
    g.calls.length = 0;
    const started = await viaGemini.start("demo", {}, { owner: "me" });
    await viaGemini.done(started.id);
    expect((await viaGemini.get(started.id)).status).toBe("succeeded");
    expect(g.calls.map((c) => c.model)).toEqual([GEMINI_MODELS[0], GEMINI_MODELS[1], GEMINI_MODELS[1], GEMINI_MODELS[1]]);
  });

  it("stops at once, with its code, on any other error", async () => {
    const s = await setup(async (input, _c, clock) => {
      if (input.stage === "a") throw fail("provider_refused", false, { status: 422 });
      return ok(clock);
    });
    const job = await s.run();
    expect(job.error).toMatchObject({ code: "provider_refused", retryable: false });
    expect(s.calls).toHaveLength(1);
    expect(s.pauses).toEqual([]);
  });

  it("reruns from an earlier stage when a check finds bad luck there, within that stage's retries", async () => {
    let misses = 0;
    const s = await setup(async (_i, _c, clock) => ok(clock), {
      check: (job) => {
        if (misses++ < 1) throw Object.assign(new EngineError("check_failed", { reason: "missed b", retryable: true }), { rerunFrom: "b", scores: { b: false } });
        expect(job.stages[1].attempts).toBe(2);
      },
    });
    const job = await s.run();
    expect(job.status).toBe("succeeded");
    expect(s.calls.map((c) => c.stage)).toEqual(["a", "b", "c", "b", "c"]);
    expect(s.lines.map((l) => l.outcome)).toContain("rerun:b");
  });
});

describe("cancel", () => {
  it("stops the running call, marks the job cancelled and settles what the call may have cost", async () => {
    let started: () => void = () => {};
    const inCall = new Promise<void>((r) => (started = r));
    const s = await setup(async (input, ctx, clock) => {
      if (input.stage !== "b") return ok(clock);
      started();
      return new Promise((_, reject) => ctx.signal.addEventListener("abort", () => reject(Object.assign(fail("cancelled", false), { costUsd: PRICE }))));
    });
    const job: Job = await s.runner.start("demo", {}, { owner: "me" });
    await inCall;
    expect(await s.runner.cancel(job.id, { owner: "someone else" })).toBeNull();
    const stopped = await s.runner.cancel(job.id, { owner: "me" });
    expect(stopped.status).toBe("cancelled");
    await s.runner.done(job.id);
    const after = (await s.runner.get(job.id)) as Job;
    expect(after.status).toBe("cancelled");
    expect(after.stages.map((x) => x.status)).toEqual(["done", "cancelled", "waiting"]);
    expect(s.calls.map((c) => c.stage)).toEqual(["a", "b"]);
    expect(s.lines.at(-1)).toMatchObject({ stage: "b", outcome: "cancelled" });
    // a's price, and b's, which may still be charged; nothing is held any more.
    expect(s.guard.snapshot()).toMatchObject({ spentUsd: 0.2, reservedUsd: 0 });
  });
});

describe("resuming a failed job", () => {
  it("carries on from the stage that failed, and never pays for a finished stage twice", async () => {
    let down = true;
    const s = await setup(async (input, _c, clock) => {
      if (input.stage === "b" && down) throw Object.assign(fail("provider_error", true), { costUsd: 0 });
      return ok(clock);
    });
    const failed = await s.run();
    expect(failed.status).toBe("failed");
    const firstA = failed.outputs.a;
    expect(s.guard.snapshot()).toMatchObject({ spentUsd: 0.1, reservedUsd: 0 });

    down = false;
    s.calls.length = 0;
    const resumed = await s.runner.resume(failed.id, { owner: "me" });
    expect(resumed.status).toBe("running");
    await s.runner.done(failed.id);
    const job = (await s.runner.get(failed.id)) as Job;
    expect(job.status).toBe("succeeded");
    expect(s.calls.map((c) => c.stage)).toEqual(["b", "c"]);
    expect(job.outputs.a).toBe(firstA);
    expect(job.costUsd).toBeCloseTo(0.3);
    expect(s.guard.snapshot()).toMatchObject({ spentUsd: 0.3, reservedUsd: 0 });
  });

  it("is refused for a job that is running, finished, or failed in a way a retry won't fix", async () => {
    const s = await setup(async (input, _c, clock) => {
      if (input.stage === "a") throw fail("provider_refused", false);
      return ok(clock);
    });
    const job = await s.run();
    await expect(s.runner.resume(job.id, { owner: "me" })).rejects.toMatchObject({ code: "validation_error" });
    expect(await s.runner.resume(job.id, { owner: "not me" })).toBeNull();
  });
});

describe("the spend", () => {
  it("holds the whole job before it starts, and refuses one the budget can't cover", async () => {
    const s = await setup(async (_i, _c, clock) => ok(clock), { capsUsd: 0.25 });
    await expect(s.runner.start("demo", {}, { owner: "me" })).rejects.toMatchObject({ code: "budget_spent" });
    expect(s.calls).toHaveLength(0);
  });

  it("is settled on a failure, counting what the failed call may have cost", async () => {
    const s = await setup(async (input, _c, clock) => {
      if (input.stage === "c") throw Object.assign(fail("provider_refused", false), { costUsd: 0.05 });
      return ok(clock);
    });
    const job = await s.run();
    expect(job.status).toBe("failed");
    expect(job.costUsd).toBeCloseTo(0.25);
    expect(s.guard.snapshot()).toMatchObject({ spentUsd: 0.25, reservedUsd: 0 });
  });

  it("holds more before each rerun, and stops a rerun the budget can't cover", async () => {
    // 0.35: the 0.3 job, but not a fourth stage's worth for a rerun.
    const s = await setup(
      async (input, _c, clock) => {
        if (input.stage === "b") throw Object.assign(fail("rate_limited", true), { costUsd: 0 });
        return ok(clock);
      },
      { capsUsd: 0.35 },
    );
    const job = await s.run();
    expect(job.error?.code).toBe("budget_spent");
    expect(s.calls.filter((c) => c.stage === "b")).toHaveLength(1);
    expect(s.guard.snapshot()).toMatchObject({ spentUsd: 0.1, reservedUsd: 0 });
  });
});

describe("the job store", () => {
  it("forgets a job, and its pictures, once its time is up", async () => {
    const clock = { t: 0 };
    const store = createMemoryJobStore({ ttlMs: 1000, now: () => clock.t });
    await store.put({ id: "j", outputs: { a: Buffer.from("x") } });
    expect(await store.get("j")).not.toBeNull();
    clock.t = 999;
    expect(await store.size()).toBe(1);
    clock.t = 1000;
    expect(await store.get("j")).toBeNull();
    expect(await store.size()).toBe(0);
  });
});
