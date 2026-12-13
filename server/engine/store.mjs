/**
 * Where jobs are kept: in this process's memory, each for a time-to-live after its last change. The
 * interface is small and asynchronous (get, put, delete, size) so Redis can take its place later.
 *
 * A job holds pictures (the customer's photo, the drawn bodies, the dressed picture) as Buffers. They stay
 * in memory only and go when the job expires or is deleted. A Redis store must not hold them in clear:
 * that store would keep the pictures out of Redis (or encrypt them), which is why the job's pictures are
 * kept under `job.input` and `job.outputs`, apart from its status.
 */

export function createMemoryJobStore({ ttlMs, now = () => Date.now() } = {}) {
  if (!(ttlMs > 0)) throw new Error("a job store needs a time-to-live");
  const jobs = new Map();

  const sweep = () => {
    const t = now();
    for (const [id, entry] of jobs) if (entry.expiresAt <= t) jobs.delete(id);
  };

  return {
    async get(id) {
      const entry = jobs.get(id);
      if (!entry) return null;
      if (entry.expiresAt <= now()) {
        jobs.delete(id);
        return null;
      }
      return entry.job;
    },
    /** Keeps the job, and starts its time-to-live again. */
    async put(job) {
      sweep();
      jobs.set(job.id, { job, expiresAt: now() + ttlMs });
      return job;
    },
    async delete(id) {
      return jobs.delete(id);
    },
    async size() {
      sweep();
      return jobs.size;
    },
  };
}
