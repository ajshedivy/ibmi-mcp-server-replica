export const meta = {
  name: "waiting-jobs",
  description: "Jobs that wait on a message, and the last message in each job log",
  phases: [{ title: "Find" }, { title: "Explain" }],
  args: { type: "object", properties: { limit: { type: "integer", minimum: 1, default: 20 } } },
} satisfies ScriptMeta;

type Job = Pick<QSYS2.ACTIVE_JOB_INFO.Row, "JOB_NAME" | "AUTHORIZATION_NAME" | "FUNCTION">;
type Message = Pick<QSYS2.JOBLOG_INFO.Row, "MESSAGE_ID" | "MESSAGE_TEXT">;

export default async function ({ limit = 20 }: { limit?: number }) {
  phase("Find");
  const jobs = await sql<Job>`
    SELECT JOB_NAME, AUTHORIZATION_NAME, FUNCTION
    FROM TABLE(QSYS2.ACTIVE_JOB_INFO()) X
    WHERE JOB_STATUS = 'MSGW'
    FETCH FIRST ${limit} ROWS ONLY`;

  phase("Explain");
  const last = await pipeline(jobs, (job) =>
    sql<Message>`
      SELECT MESSAGE_ID, MESSAGE_TEXT
      FROM TABLE(QSYS2.JOBLOG_INFO(${job.JOB_NAME})) X
      ORDER BY ORDINAL_POSITION DESC
      FETCH FIRST 1 ROW ONLY`.opts({ label: `joblog ${job.JOB_NAME}` }),
  );

  return jobs.map((job, i) => ({
    job: job.JOB_NAME,
    user: job.AUTHORIZATION_NAME,
    program: job.FUNCTION,
    last_message: last[i]?.[0]?.MESSAGE_TEXT ?? null,
    source: last[i]?.ref ?? jobs.ref,
  }));
}
