/**
 * One log line per stage (docs/ai-engine.md, "Failure handling"): the job, the stage, how it ended, the
 * provider's HTTP status, the time, the cost and the check scores. Never a picture: the whole line goes
 * through scrub() before it is written, whatever it holds.
 *
 *   engine job=3f2a… kind=tryon stage=top outcome=ok attempts=1 status=- ms=14210 cost=0.0750 scores={}
 */
import { scrub } from "./scrub.mjs";

/** The fields as one line. Scores are numbers, booleans or short words; anything else is dropped. */
export function stageLine({ jobId, kind, stage, outcome, attempts = 1, status = null, ms = 0, costUsd = 0, code = "", scores = null, note = "" }) {
  const kept = {};
  for (const [k, v] of Object.entries(scores ?? {})) {
    if (typeof v === "number" && Number.isFinite(v)) kept[k] = Math.round(v * 100) / 100;
    else if (typeof v === "boolean") kept[k] = v;
    else if (Array.isArray(v) && v.every((x) => typeof x === "number" || typeof x === "boolean")) kept[k] = v.map((x) => (typeof x === "number" ? Math.round(x * 100) / 100 : x));
  }
  const parts = [
    "engine",
    `job=${jobId}`,
    `kind=${kind}`,
    `stage=${stage}`,
    `outcome=${outcome}`,
    `attempts=${attempts}`,
    `status=${status ?? "-"}`,
    `ms=${Math.round(ms)}`,
    `cost=${(Number(costUsd) || 0).toFixed(4)}`,
    ...(code ? [`code=${code}`] : []),
    `scores=${JSON.stringify(kept)}`,
    ...(note ? [`note=${note}`] : []),
  ];
  return scrub(parts.join(" "), { max: 600 });
}

/** Writes one stage's line. `sink` is console.log unless a test gives its own. */
export function logStage(fields, sink = (line) => console.log(line)) {
  sink(stageLine(fields));
}
