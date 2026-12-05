// A stand-in for the query router: canned rows with a delay per call. Not an IBM i.
const col = (name, type = "VARCHAR") => ({ name, type, label: name });
const jobs = [
  { JOB_NAME: "482113/QUSER/QZDASOINIT", SUBSYSTEM: "QUSRWRK", AUTHORIZATION_NAME: "APPSRV", JOB_TYPE: "PJ", FUNCTION_TYPE: "PGM", FUNCTION: "QZDASOINIT", JOB_STATUS: "RUN", CPU_TIME: 918223, TEMPORARY_STORAGE: 412, ELAPSED_CPU_PERCENTAGE: 41.3, ELAPSED_TOTAL_DISK_IO_COUNT: 88121 },
  { JOB_NAME: "481907/BATCH/NIGHTLY", SUBSYSTEM: "QUSRWRK", AUTHORIZATION_NAME: "BATCH", JOB_TYPE: "BCH", FUNCTION_TYPE: "PGM", FUNCTION: "ORD500R", JOB_STATUS: "MSGW", CPU_TIME: 300121, TEMPORARY_STORAGE: 96, ELAPSED_CPU_PERCENTAGE: 0, ELAPSED_TOTAL_DISK_IO_COUNT: 12 },
  { JOB_NAME: "482200/QUSER/QZDASOINIT", SUBSYSTEM: "QUSRWRK", AUTHORIZATION_NAME: "REPORTS", JOB_TYPE: "PJ", FUNCTION_TYPE: null, FUNCTION: null, JOB_STATUS: "RUN", CPU_TIME: 211090, TEMPORARY_STORAGE: 1290, ELAPSED_CPU_PERCENTAGE: 22.8, ELAPSED_TOTAL_DISK_IO_COUNT: 40311 },
];
const TOOLS = {
  system_status: { sql: "SELECT * FROM TABLE(QSYS2.SYSTEM_STATUS(RESET_STATISTICS=>'YES',DETAILED_INFO=>'ALL')) X",
    rows: [{ AVERAGE_CPU_UTILIZATION: 87.4, CONFIGURED_CPUS: 4, MAIN_STORAGE_SIZE: 67108864, SYSTEM_ASP_USED: 71.2, TOTAL_JOBS_IN_SYSTEM: 2841, ACTIVE_JOBS_IN_SYSTEM: 412 }] },
  memory_pools: { sql: "SELECT POOL_NAME, CURRENT_SIZE, DEFINED_SIZE, MAXIMUM_ACTIVE_THREADS, CURRENT_THREADS, RESERVED_SIZE FROM TABLE(QSYS2.MEMORY_POOL(RESET_STATISTICS=>'YES')) X",
    rows: [{ POOL_NAME: "*MACHINE", CURRENT_SIZE: 4096, DEFINED_SIZE: 4096, MAXIMUM_ACTIVE_THREADS: 32767, CURRENT_THREADS: 212, RESERVED_SIZE: 12 },
           { POOL_NAME: "*BASE", CURRENT_SIZE: 51200, DEFINED_SIZE: null, MAXIMUM_ACTIVE_THREADS: 500, CURRENT_THREADS: 500, RESERVED_SIZE: 3 }] },
  active_job_info: { sql: "SELECT CPU_TIME, A.* FROM TABLE(QSYS2.ACTIVE_JOB_INFO(SUBSYSTEM_LIST_FILTER => 'QUSRWRK,QSYSWRK')) A ORDER BY CPU_TIME DESC FETCH FIRST ? ROWS ONLY",
    rows: (p) => jobs.slice(0, p.limit ?? 10) },
};
export const calls = [];
export function fakeExecutor({ delay = 120 } = {}) {
  return async (c) => {
    calls.push(c);
    await new Promise((r) => setTimeout(r, delay));
    const done = (statement, rows) => ({ statement, rows, columns: Object.keys(rows[0] ?? {}).map((n) => col(n)), truncated: false, ran_at: "2026-12-05T14:02:11Z" });
    if (c.kind === "tool") {
      const t = TOOLS[c.name]; if (!t) throw Object.assign(new Error(`Tool not found: ${c.name}`), { code: "TOOL_NOT_FOUND" });
      return done(t.sql, typeof t.rows === "function" ? t.rows(c.params) : t.rows);
    }
    if (/\b(INSERT|UPDATE|DELETE|CALL|DROP|ALTER|CREATE)\b/i.test(c.statement))
      throw Object.assign(new Error("Write operations are not allowed in a script"), { code: "SECURITY_VIOLATION" });
    if (/JOBLOG_INFO/.test(c.statement)) {
      if (String(c.params[0]).includes("482200")) throw Object.assign(new Error("[SQL0443] Job 482200/QUSER/QZDASOINIT not found."), { code: "SQL0443" });
      const rows = String(c.params[0]).includes("NIGHTLY")
        ? [{ MESSAGE_ID: "RNQ1218", SEVERITY: 99, MESSAGE_TEXT: "Unable to allocate a record in file ORDHDR (R C G D F)." },
           { MESSAGE_ID: "CPF5027", SEVERITY: 30, MESSAGE_TEXT: "Record 1042 in use by job 482113/QUSER/QZDASOINIT." }] : [];
      return { ...done(c.statement, rows), columns: ["MESSAGE_ID", "SEVERITY", "MESSAGE_TEXT"].map((n) => col(n)) };
    }
    if (/GROUP_PTF_INFO/.test(c.statement)) {
      const lv = c.system === "prod" ? 24163 : 25100;
      return done(c.statement, [{ PTF_GROUP_NAME: "SF99960", PTF_GROUP_LEVEL: lv, PTF_GROUP_STATUS: "INSTALLED" }, { PTF_GROUP_NAME: "SF99955", PTF_GROUP_LEVEL: 11, PTF_GROUP_STATUS: "INSTALLED" }]);
    }
    return done(c.statement, [{ X: 1 }]);
  };
}
