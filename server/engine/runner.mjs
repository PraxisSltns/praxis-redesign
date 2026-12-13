/**
 * The job runner. A job is a pipeline of stages (pipelines.mjs) run in order in the background; the page
 * starts one, then asks how it is going until it ends (routes.mjs).
 *
 * Time. The job has an overall deadline and each stage a hard cap (config.mjs JOBS). A stage starts only
 * if its usual time and that of every stage after it still fit in what is left; otherwise the job stops
 * with timed_out (which can be retried). A stage's calls share its cap, never past the time the later
 * stages need.
 *
 * Retry by cause (docs/ai-engine.md):
 *   - a retryable error reruns the same stage, at most `retries` times, after a doubling pause;
 *   - model_unavailable moves on to the next model in the capability's config list (and stays there);
 *   - a check that finds bad luck in an earlier stage's picture (an error with `rerunFrom`) reruns from
 *     that stage, within that stage's own retries;
 *   - or it names just the stages to run again (`rerun`) and the ones to blame (`causes`): only those rerun,
 *     the rest keep their pictures, and a stage to blame reruns at most `reruns` times (the try-on: once;
 *     a stage with its own number in `stageReruns`, that many: the try-on's scene, twice);
 *   - any other error stops the job with its code.
 *
 * Resume. A job that failed with a retryable error can be resumed: it carries on from the stage that
 * failed, with the outputs of the stages that succeeded, so a paid stage is never paid for twice.
 *
 * Money. A run holds the most its remaining stages can cost before it starts (spend.mjs), adds to the hold
 * before each rerun, and settles what it really cost when it ends: done, failed or cancelled. A call cut
 * off part way counts what the provider may still charge (the error's costUsd).
 *
 * Logs. One line per stage (log.mjs): job, stage, outcome, HTTP status, time, cost and check scores.
 * Never a picture: pictures live in the job, in memory (store.mjs), and nowhere else.
 */
import { randomUUID } from "node:crypto";
import { CAPABILITIES, JOBS } from "./config.mjs";
import { EngineError } from "./errors.mjs";
import { logStage } from "./log.mjs";

const num = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
const round = (n) => Math.round(n * 10000) / 10000;

/** A pause that a Stop cuts short. */
export const pause = (ms, signal) =>
  new Promise((done, stop) => {
    if (signal?.aborted) return stop(signal.reason);
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), stop(signal.reason)), { once: true });
  });

const isEngine = (e) => e instanceof EngineError || (e && typeof e.code === "string" && typeof e.retryable === "boolean");
const asEngine = (e) => (isEngine(e) ? e : new EngineError("provider_error", { reason: String(e?.message ?? e ?? "failed") }));
const OPEN = (s) => s.status !== "done" && s.status !== "skipped";

export function createRunner({ store, adapters, guard, pipelines, env = process.env, settings = JOBS, now = () => Date.now(), sleep = pause, log = (fields) => logStage(fields), services = {} }) {
  /** The jobs running in this process: id → { controller, done }. */
  const live = new Map();
  const save = (job) => {
    job.updatedAt = now();
    return store.put(job);
  };
  const stageSettings = (job, i) => settings.kinds[job.kind].stages[pipelines[job.kind].stages[i].name];
  /** The usual time of the open stages from `from` on. */
  const expectFrom = (job, from) => job.stages.slice(from).reduce((sum, s, k) => sum + (OPEN(s) ? stageSettings(job, from + k).expectMs : 0), 0);
  /** The most the open stages from `from` to `to` (inclusive) can cost. */
  const costFrom = (job, from, to = job.stages.length - 1) =>
    round(job.stages.slice(from, to + 1).reduce((sum, s, k) => sum + (OPEN(s) ? num(pipelines[job.kind].stages[from + k].estimateUsd(job.input)) : 0), 0));

  function launch(job, hold) {
    const controller = new AbortController();
    job.runs += 1;
    const done = run(job, hold, controller).finally(() => live.delete(job.id));
    live.set(job.id, { controller, done });
  }

  /** Starts a job of this kind. Its input is checked and prepared first; nothing is held or paid before that. */
  async function start(kind, input, { owner = "" } = {}) {
    const def = pipelines[kind];
    if (!def) throw new EngineError("validation_error", { reason: `there is no ${kind} job`, retryable: false });
    const prepared = await def.prepare(input, { services, owner });
    const t = now();
    const job = {
      id: randomUUID(),
      kind,
      owner,
      status: "running",
      stage: null,
      stageIndex: 0,
      progress: def.startText,
      input: prepared,
      outputs: {},
      result: null,
      error: null,
      costUsd: 0,
      models: {},
      runs: 0,
      createdAt: t,
      updatedAt: t,
      deadlineAt: t + settings.kinds[kind].deadlineMs,
      stages: def.stages.map((s) => ({ name: s.name, status: s.when && !s.when(prepared) ? "skipped" : "waiting", attempts: 0, reruns: 0, ms: 0, costUsd: 0, scores: null })),
    };
    const hold = guard.reserve(costFrom(job, 0), `${kind} job`);
    await save(job);
    launch(job, hold);
    return job;
  }

  /** Carries on a job that failed with a retryable error, from the stage that failed. */
  async function resume(id, { owner } = {}) {
    const job = await store.get(id);
    if (!job || (owner !== undefined && job.owner !== owner)) return null;
    if (live.has(id) || job.status !== "failed" || !job.error?.retryable) {
      throw new EngineError("validation_error", { reason: "only a job that failed with an error that can be retried is resumed", retryable: false });
    }
    const def = pipelines[job.kind];
    const from = job.stageIndex;
    // The resumed run has its own retries and its own deadline.
    for (const s of job.stages.slice(from)) if (OPEN(s)) Object.assign(s, { status: "waiting", attempts: 0 });
    const hold = guard.reserve(costFrom(job, from), `${job.kind} job`);
    Object.assign(job, { status: "running", error: null, progress: def.stages[from]?.progress(job.input) ?? def.startText, deadlineAt: now() + settings.kinds[job.kind].deadlineMs });
    await save(job);
    launch(job, hold);
    return job;
  }

  /** Stops a running job. It is marked cancelled at once; its spend is settled when its call returns. */
  async function cancel(id, { owner } = {}) {
    const job = await store.get(id);
    if (!job || (owner !== undefined && job.owner !== owner)) return null;
    const running = live.get(id);
    if (running) {
      Object.assign(job, { status: "cancelled", progress: "Stopped.", error: { code: "cancelled", message: "Stopped.", retryable: false } });
      running.controller.abort();
      await save(job);
    }
    return job;
  }

  async function get(id, { owner } = {}) {
    const job = await store.get(id);
    return !job || (owner !== undefined && job.owner !== owner) ? null : job;
  }

  /** Resolves when the job's current run has ended (for tests and for shutting down). */
  const done = (id) => live.get(id)?.done ?? Promise.resolve();

  async function run(job, hold, controller) {
    const def = pipelines[job.kind];
    const signal = controller.signal;
    let runCost = 0;
    let current = null;
    const count = (rec, usd) => {
      const n = num(usd);
      if (!n) return;
      runCost = round(runCost + n);
      job.costUsd = round(job.costUsd + n);
      rec.costUsd = round(rec.costUsd + n);
    };
    /** More of the budget for a try again; a budget that can't cover it ends the job, and says so in the log. */
    const extend = (rec, usd, why) => {
      try {
        guard.extend(hold, usd);
      } catch (raw) {
        rec.status = "failed";
        line(rec, { outcome: "failed", code: raw?.code ?? "budget_spent", note: `could not hold $${usd} to try again after ${why?.code ?? "an error"}` });
        throw raw;
      }
    };
    const line = (rec, fields) => log({ jobId: job.id, kind: job.kind, stage: rec.name, attempts: rec.attempts, ms: rec.ms, costUsd: rec.costUsd, scores: rec.scores, ...fields });

    try {
      while (job.stageIndex < def.stages.length) {
        const i = job.stageIndex;
        const stage = def.stages[i];
        const rec = job.stages[i];
        if (!OPEN(rec)) {
          job.stageIndex += 1;
          continue;
        }
        if (signal.aborted) throw new EngineError("cancelled", { retryable: false });
        const caps = stageSettings(job, i);
        const later = expectFrom(job, i + 1);
        const left = job.deadlineAt - now();
        if (left < caps.expectMs + later) {
          rec.status = "failed";
          line(rec, { outcome: "not_started", code: "timed_out", note: `needs ${caps.expectMs + later}ms, ${Math.max(0, left)}ms left` });
          throw new EngineError("timed_out", { reason: `${stage.name} and the stages after it need about ${caps.expectMs + later} ms; ${Math.max(0, left)} ms left`, retryable: true });
        }

        Object.assign(job, { stage: stage.name, progress: stage.progress(job.input) });
        rec.status = "running";
        current = rec;
        await save(job);
        const started = now();
        let jumped = false;

        for (;;) {
          rec.attempts += 1;
          const stageEnds = Math.min(now() + caps.capMs, job.deadlineAt - later);
          let lastStatus = null;
          const tools = {
            signal,
            settings,
            /** What a stage may keep things in (the garment store), and who the job is for. */
            services,
            owner: job.owner,
            /** One adapter call: the stage's time and the job's model choice, its cost counted. */
            async call(capability, input) {
              const models = CAPABILITIES[capability].models(env);
              let k = Math.min(job.models[capability] ?? 0, models.length - 1);
              for (;;) {
                const timeLeft = stageEnds - now();
                if (timeLeft <= 0) throw new EngineError("provider_error", { reason: `${stage.name} went over its ${caps.capMs} ms cap`, retryable: true });
                try {
                  const r = await adapters[capability](input, { signal, timeoutMs: Math.min(timeLeft, CAPABILITIES[capability].timeoutMs), model: models[k], ...(settings.providerPollMs ? { pollMs: settings.providerPollMs } : {}) });
                  count(rec, r.costUsd);
                  return r.output;
                } catch (e) {
                  count(rec, e?.costUsd);
                  lastStatus = e?.status ?? lastStatus;
                  if (e?.code === "model_unavailable" && k + 1 < models.length) {
                    k += 1;
                    job.models[capability] = k;
                    continue;
                  }
                  throw e;
                }
              }
            },
            progress(text) {
              job.progress = text;
              void save(job);
            },
          };

          try {
            const out = await stage.run(job, tools);
            job.outputs[stage.name] = out?.value;
            rec.scores = out?.scores ?? null;
            rec.status = "done";
            rec.ms = now() - started;
            line(rec, { outcome: "ok" });
            break;
          } catch (raw) {
            const e = asEngine(raw);
            if (signal.aborted || e.code === "cancelled") throw e;
            rec.ms = now() - started;
            const fits = (waitMs, from) => job.deadlineAt - now() - waitMs >= expectFrom(job, from);

            // A check named the stages whose pictures went wrong: rerun only those, then the check.
            if (e.retryable && Array.isArray(e.rerun) && e.rerun.length) {
              const at = e.rerun.map((n) => def.stages.findIndex((s) => s.name === n));
              const blamed = (e.causes ?? e.rerun).map((n) => job.stages.find((s) => s.name === n));
              // At most `reruns` times a stage, or that stage's own number (`stageReruns`: the scene, twice).
              const most = (b) => settings.kinds[job.kind].stageReruns?.[b.name] ?? settings.kinds[job.kind].reruns ?? 1;
              const reopen = [...at, i];
              const need = reopen.reduce((sum, j) => sum + stageSettings(job, j).expectMs, 0) + expectFrom(job, i + 1);
              const open = at.every((j) => j >= 0 && j < i && job.stages[j].status !== "skipped") && blamed.every((b) => b && (b.reruns ?? 0) < most(b));
              if (open && job.deadlineAt - now() >= need) {
                rec.scores = e.scores ?? rec.scores;
                extend(rec, round(reopen.reduce((sum, j) => sum + num(def.stages[j].estimateUsd(job.input)), 0)), e);
                for (const b of blamed) b.reruns = (b.reruns ?? 0) + 1;
                rec.scores = e.scores ?? rec.scores;
                line(rec, { outcome: `rerun:${e.rerun.join("+")}`, code: e.code });
                for (const j of reopen) {
                  Object.assign(job.stages[j], { status: "waiting", attempts: 0 });
                  delete job.outputs[def.stages[j].name];
                }
                job.stageIndex = Math.min(...at);
                jumped = true;
                break;
              }
              // Already run again once, or no time left: carrying the job on would only repeat the check.
              e.retryable = false;
            } else if (e.retryable && e.rerunFrom) {
              // A check found bad luck in an earlier stage's picture: rerun from that stage.
              const j = def.stages.findIndex((s) => s.name === e.rerunFrom);
              const target = job.stages[j];
              // The time the rerun needs: stages j to i again, then the ones after.
              const need = job.stages.slice(j).reduce((sum, s, k) => sum + (s.status !== "skipped" && (j + k <= i || OPEN(s)) ? stageSettings(job, j + k).expectMs : 0), 0);
              if (j >= 0 && j <= i && target.attempts < 1 + settings.retries && job.deadlineAt - now() >= need) {
                // Held before anything is reopened: a rerun the budget can't cover stops the job as it is.
                extend(rec, round(def.stages.slice(j, i + 1).reduce((sum, s, k) => sum + (job.stages[j + k].status !== "skipped" ? num(s.estimateUsd(job.input)) : 0), 0)), e);
                for (let x = j; x <= i; x += 1) if (job.stages[x].status !== "skipped") job.stages[x].status = "waiting";
                rec.scores = e.scores ?? rec.scores;
                line(rec, { outcome: `rerun:${e.rerunFrom}`, code: e.code });
                for (let x = j; x <= i; x += 1) delete job.outputs[def.stages[x].name];
                job.stageIndex = j;
                jumped = true;
                break;
              }
            } else if (e.retryable && rec.attempts < 1 + settings.retries) {
              // A retryable error: the same stage again, after a pause, if it still fits.
              const wait = settings.backoffMs * 2 ** (rec.attempts - 1);
              if (fits(wait, i)) {
                extend(rec, num(stage.estimateUsd(job.input)), e);
                await sleep(wait, signal);
                continue;
              }
            }
            rec.status = "failed";
            rec.scores = e.scores ?? rec.scores;
            line(rec, { outcome: "failed", code: e.code, status: e.status ?? lastStatus });
            throw e;
          }
        }
        if (!jumped) job.stageIndex += 1;
        await save(job);
      }
      job.result = await def.result(job);
      Object.assign(job, { status: "succeeded", stage: null, progress: def.doneText });
    } catch (raw) {
      const e = asEngine(raw);
      if (signal.aborted || e.code === "cancelled") {
        Object.assign(job, { status: "cancelled", progress: "Stopped.", error: { code: "cancelled", message: "Stopped.", retryable: false } });
        if (current?.status === "running") {
          current.status = "cancelled";
          line(current, { outcome: "cancelled", code: "cancelled" });
        }
      } else {
        Object.assign(job, { status: "failed", progress: "", error: { code: e.code, message: e.reason || e.message, retryable: e.retryable, status: e.status ?? null } });
      }
    } finally {
      guard.settle(hold, runCost);
      await save(job);
    }
  }

  return { start, resume, cancel, get, done, live: () => live.size };
}
