export const meta = {
  name: "slow-system",
  description: "Why the system is slow now: load, memory pools, top CPU jobs and what each is doing",
  whenToUse: "Someone reports the system is slow, or CPU is high",
  phases: [
    { title: "Snapshot", detail: "status, memory pools and top CPU jobs, at once" },
    { title: "Drill down", detail: "last messages of each top job" },
  ],
  args: {
    type: "object",
    properties: { top: { type: "integer", minimum: 1, maximum: 25, default: 5 } },
  },
} satisfies ScriptMeta;

interface Args {
  top?: number;
}

type Message = Pick<QSYS2.JOBLOG_INFO.Row, "MESSAGE_ID" | "SEVERITY" | "MESSAGE_TEXT">;

export default async function ({ top = 5 }: Args) {
  phase("Snapshot");
  // Barrier: the three answers are read together below.
  const [status, pools, jobs] = await parallel([
    () => tools.system_status(),
    () => tools.memory_pools(),
    () => tools.active_job_info({ limit: top }),
  ]);
  if (!status || !jobs) throw new Error("Snapshot failed: see evidence for the SQL error");

  // No barrier: each job's messages are fetched as soon as a SQL job is free.
  const detail = await pipeline(jobs, (job) =>
    sql<Message>`
      SELECT MESSAGE_ID, SEVERITY, MESSAGE_TEXT
      FROM TABLE(QSYS2.JOBLOG_INFO(${job.JOB_NAME}))
      WHERE SEVERITY >= 30
      ORDER BY ORDINAL_POSITION DESC
      FETCH FIRST 3 ROWS ONLY`.opts({ phase: "Drill down", label: `joblog ${job.JOB_NAME}` }),
  );

  const [load] = status;
  return {
    cpu_percent: load.AVERAGE_CPU_UTILIZATION,
    active_jobs: load.ACTIVE_JOBS_IN_SYSTEM,
    pools_at_thread_limit: (pools ?? [])
      .filter((p) => p.CURRENT_THREADS >= p.MAXIMUM_ACTIVE_THREADS)
      .map((p) => p.POOL_NAME),
    top_jobs: jobs.map((job, i) => ({
      job: job.JOB_NAME,
      user: job.AUTHORIZATION_NAME,
      status: job.JOB_STATUS,
      cpu_percent: job.ELAPSED_CPU_PERCENTAGE,
      doing: [job.FUNCTION_TYPE, job.FUNCTION].filter(Boolean).join(" "),
      errors: (detail[i] ?? []).map((m) => `${m.MESSAGE_ID}: ${m.MESSAGE_TEXT}`),
      source: detail[i]?.ref ?? null,
    })),
    sources: { status: status.ref, pools: pools?.ref ?? null, jobs: jobs.ref },
  };
}
