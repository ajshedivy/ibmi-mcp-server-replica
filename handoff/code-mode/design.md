# Code mode for the ibmi CLI: a workflow-style TypeScript SDK

> Exported on 2026-12-05 from https://claude.ai/artifact/9J1B4Pmx6feQqmV4QumYgK for the handoff in `HANDOFF.md`.
> Where this report and `HANDOFF.md` disagree, `HANDOFF.md` wins: it was written later, after reading more of the repository.
> The report's second tab ("SDK and schemas") is not copied here: its files are in `prototype/types/`, `prototype/schema/` and `prototype/runtime/prelude.js`.

Dec 5, 2026 · @Adam Shedivy

## Summary

Add one command, `ibmi run`, that runs a TypeScript script against an IBM i and returns one JSON document. The script has the shape of a Claude workflow script. Where a workflow script calls agents, an ibmi script calls SQL.

- **The agent writes a program, not a chain of commands.** One script holds the whole investigation: the queries, the branches, the joins in code, and the answer.
- **One sign-on, statements side by side.** The script runs on one connection pool. `parallel` and `pipeline` send independent statements at once.
- **Rows stay out of the model's context.** The script reduces them. The agent reads the answer and a list of the statements behind it.
- **Scripts are read-only.** No flag changes that.

Four contracts make it a standard and not just a feature:

| Contract | What it fixes |
| --- | --- |
| Script | `meta`, one default function, arguments in, a return value out |
| SDK | 13 globals: `sql`, `tools`, `db`, `parallel`, `pipeline` and eight more |
| Types | `.d.ts` files generated from the system: SQL services, YAML tools, tables |
| Result | One envelope: the answer, the evidence for it, and the budget spent |

**What I checked.** The SDK types and three example scripts pass `tsc --strict`. A 240-line prototype ran two of them in a QuickJS sandbox, with resume, budgets and the guards. Its SQL executor was a fake: I could not reach an IBM i from this session, so nothing here ran against a real system.

## The ibmi CLI today

The CLI is already built for agents. What it lacks is a way to do several steps as one. I read `packages/cli` in `IBM/ibmi-mcp-server` at commit `a718603` (26 November 2026, version 0.7.0-alpha.0).

What it has:

- **13 commands** that call the MCP server's tool logic in process, with no MCP round trip.
- **One JSON envelope**, `{ok, system, host, command, data, meta}`, and exit codes 0 to 5.
- **Read-only by default**, checked by the server's `SqlSecurityValidator`.
- **72 YAML tools in 17 toolsets**, run with `ibmi tool <name>`.

The docs show how an agent uses it today. This is the "Agent Script" example in `docs/cli/agent-integration.mdx`, without its comments:

```bash
schemas=$(ibmi schemas --raw | jq -r '.data[].SCHEMA_NAME')
tables=$(ibmi tables SAMPLE --raw | jq -r '.data[].TABLE_NAME')
columns=$(ibmi columns SAMPLE EMPLOYEE --raw)
ibmi validate "SELECT EMPNO, SALARY FROM SAMPLE.EMPLOYEE WHERE SALARY > 50000"
ibmi sql "SELECT EMPNO, SALARY FROM SAMPLE.EMPLOYEE WHERE SALARY > 50000" --raw
```

That pattern has five costs. Each one grows with the number of steps.

| Cost | What happens today | Where it comes from |
| --- | --- | --- |
| A sign-on per step | On a password system, each command opens its own connection and closes it | `withConnection` in `utils/command-helpers.ts` |
| Steps run in a row | Five commands are five processes, one after another. Only `ibmi sql --system a,b` fans out | `commands/sql.ts`, `utils/multi-connection.ts` |
| Every row passes through the model | An agent that calls commands one at a time reads each full result to choose the next step | The envelope's `data` |
| No types | A tool declares its parameters, not its result columns. The agent learns the columns by running the query | `tools/*.yaml` |
| No record of the whole | Each envelope stands alone. Nothing ties an answer to the statements behind it | The envelope |

A YAML tool does not close this gap. It is one statement with parameters. It cannot branch, loop, or join two results.

## The script contract

A script is one TypeScript file with two exports. `meta` says what the script is. The default function does the work and returns the answer.

```ts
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
```

### How it maps to a Claude workflow script

An agent that can write a workflow script can already write this. The hooks keep their names and their behavior.

| Claude workflow script | ibmi script | Note |
| --- | --- | --- |
| `meta = {name, description, whenToUse, phases}` | The same, plus `args`, `returns`, `systems`, `budget` | `args` and `returns` are JSON Schemas |
| `agent(prompt, {label, phase, schema})` | `sql`, `tools.<name>()`, `db.*`, each with `.opts({label, phase})` | The unit of work is a statement, not an agent |
| `parallel(thunks)`: a barrier; a failed thunk gives `null` | The same |  |
| `pipeline(items, ...stages)`: no barrier; a stage gets `(prev, item, index)` | The same |  |
| `phase(title)`, `log(message)` | The same | Progress goes to stderr |
| The `args` global | The function's parameter | Typed, and checked against `meta.args` |
| A top-level `return` | The function's return value | A top-level `return` is not valid TypeScript |
| `budget` in tokens: `total`, `spent()`, `remaining()` | `budget.statements`, `.rows`, `.seconds`, each with the same three members | A hard ceiling in both |
| `workflow(name, args)`, one level deep | `script(name, args)`, one level deep |  |
| `Date.now()`, `Math.random()` and `new Date()` throw | The same | Same reason: a resumed run must make the same calls |
| `resumeFromRunId` | `--resume <runId>` | Matched by content, not by position (below) |
| Plain JavaScript | TypeScript, erasable syntax only | The types are the catalog |

### The rules

1. **`meta` is JSON data.** The CLI reads it by loading the file in the sandbox with every call refused. Listing scripts touches no system.
2. **Arguments are checked first.** A value that fails `meta.args` ends the run with exit 2, before any statement.
3. **The return value is the result.** It must be JSON. It is checked against `meta.returns` when the script declares one.
4. **No imports.** Everything a script can reach is a global. The CLI is installed globally, so a script has no package to import from.
5. **Erasable TypeScript only.** Node strips the types and compiles nothing. That rules out `enum`, parameter properties and namespaces that hold values.
6. **No clock and no random.** Use `CURRENT TIMESTAMP` in the SQL: the system's clock is the right one. Pass any other value in the arguments.

### Two places where it departs from the workflow contract

- **Only a failed call becomes `null`.** In `parallel` and `pipeline`, a statement that fails gives `null` and is listed with its error. A bug in the script, a refused statement or a spent budget stops the run. A workflow script turns every throw into `null`, which would hide a misspelled column.
- **Resume matches calls by content.** A workflow replays the unchanged prefix of its agent calls, by position. A SQL call is fully described by its system, statement and parameters, so `--resume` reuses any call whose description is unchanged. Under `pipeline` the order of calls depends on timing, and position would not be stable.

## The SDK

The SDK is 13 globals, declared in one file, `script.d.ts`. The complete file is in the tab "SDK and schemas".

The full file, both JSON Schemas and the sandbox half of the prototype: SDK and schemas

| Global | Signature | What it does |
| --- | --- | --- |
| `sql` | `` sql<R>`…${value}…`  `` → `Query<R>` | Sends one statement. Each `${value}` becomes a parameter marker. An array becomes `(?, ?, …)` |
| `tools` | `tools.<name>(params?, options?)` → `Query<R>` | Runs a YAML tool. Typed by the generated `tools.d.ts` |
| `tool` | `tool<R>(name, params?, options?)` → `Query<R>` | The same by name, for a tool that has no generated type |
| `db` | `db.schemas(filter?)`, `.tables(schema, filter?)`, `.columns(schema, table)`, `.related(library, object, type?)`, `.ddl(object, type?)`, `.validate(statement)` | The CLI's own commands, as calls |
| `system` | `system(name)` → `{ name, host, sql, tools, tool, db }` | The same calls on another configured system |
| `systems` | `readonly SystemApi[]` | Every system the run targets, in `--system` order |
| `parallel` | `parallel(thunks)` → one result or `null` per thunk | Barrier: waits for all. Typed per position, like `Promise.all` |
| `pipeline` | `pipeline(items, ...stages)` → one result or `null` per item | No barrier: each item runs through every stage on its own |
| `phase` | `phase(title)` | Groups the calls that follow |
| `log` | `log(message)` | Writes one progress line to stderr |
| `budget` | `budget.statements`, `.rows`, `.seconds`: each `{ total, spent(), remaining() }` | The run's limits, readable by the script |
| `save` | `save(name, rows, { format? })` → `Promise<Artifact>` | Writes rows to the run folder and returns a handle |
| `script` | `script<T>(name, args?)` → `Promise<T>` | Runs a saved script as one step |

### Three types carry the design

**`Query<R>` is a call that has not been sent.** Awaiting it sends it. `.opts({ label, phase, limit, timeoutSeconds })` returns a copy with options set. So a thunk for `parallel` is just `() => tools.memory_pools()`.

**`Rows<R>` is an array that knows where it came from.** It is `R[]` with six read-only properties: `ref`, `columns`, `truncated`, `system`, `elapsedMs` and `cached`. `ref` is the id of the call in the result's evidence list. `JSON.stringify` drops all six, so returned rows stay plain.

```ts
interface Provenance {
  readonly ref: string;          // "q3": this call in the result's evidence list
  readonly columns: readonly Column[];
  readonly truncated: boolean;   // the row limit cut the result
  readonly system: string;
  readonly elapsedMs: number;
  readonly cached: boolean;      // answered from the journal by --resume
}
type Rows<R = Row> = R[] & Provenance;
```

**`sql` is a tag, so values travel as parameters.** The statement text is fixed when the script is written. Values go beside it:

```ts
const t = sql.id("QSYS2", "SYSTABLES");
await sql`SELECT TABLE_NAME FROM ${t} WHERE TABLE_SCHEMA = ${lib} AND TABLE_TYPE IN ${["T", "P"]}`;
// sent: SELECT TABLE_NAME FROM QSYS2.SYSTABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE IN (?, ?)
// with: ["ORDLIB", "T", "P"]
```

`sql.id` accepts plain SQL names only. The prototype refused `sql.id("X; DROP TABLE Y")` before any call. The tag is there for correctness and for a stable journal key. It is not the security boundary: the read-only check and the profile's authority are.

### Rows are strict

A row throws when a script reads a column the result does not have. The message names the real columns. This is from the prototype, after I changed one column name in the example script:

```json
{
  "code": "SCRIPT_UNKNOWN_COLUMN",
  "message": "no column USER_NAME in q3 (active_job_info). Columns: JOB_NAME, SUBSYSTEM, AUTHORIZATION_NAME, JOB_TYPE, FUNCTION_TYPE, FUNCTION, JOB_STATUS, CPU_TIME, TEMPORARY_STORAGE, ELAPSED_CPU_PERCENTAGE, ELAPSED_TOTAL_DISK_IO_COUNT",
  "at": { "line": 50 }
}
```

Plain JavaScript would have returned `undefined` and the script would have reported an empty user. With the message, the agent fixes line 50 and runs again.

## Types generated from the system

The types are the catalog. An agent finds a service by searching `.d.ts` files, and reads its columns there instead of running a query to see them.

`ibmi types sync` writes these files to `.ibmi/types/`:

| File | Built from | Gives the agent |
| --- | --- | --- |
| `script.d.ts` | Ships with the CLI | The SDK |
| `tools.d.ts` | The YAML tools the CLI has loaded | One typed method per tool: its parameters and its result columns |
| `services.d.ts` | `QSYS2.SERVICES_INFO` on the target system | One `Row` type per SQL service, grouped by schema |
| `tables/<SCHEMA>.d.ts` | `QSYS2.SYSCOLUMNS2`, on request | One `Row` type per table, with the column text as comments |

### Result columns come from a prepare, not a run

Mapepire's `prepare_sql` request returns the name, type and label of every result column and executes nothing. So the CLI can type the result of any statement without running it:

```console
$ ibmi types sql "SELECT JOB_NAME, CPU_TIME FROM TABLE(QSYS2.ACTIVE_JOB_INFO()) X"
interface Row {
  JOB_NAME: string;
  CPU_TIME: number;
}
```

That is how `tools.d.ts` gets the result columns of all 72 tools. Today a tool's YAML declares its parameters and nothing about what comes back.

### What the generated files look like

This is a hand-written sample of the output. The `memory_pools` columns are the ones its statement selects. The service columns are from memory, not from a system.

```ts
// tools.d.ts, from tools/performance/performance.yaml
interface Tools {
  /** Information about memory pool sizes and thread utilization */
  memory_pools(params?: {}, options?: CallOptions): Query<{
    POOL_NAME: string;
    CURRENT_SIZE: number;
    DEFINED_SIZE: number | null;
    MAXIMUM_ACTIVE_THREADS: number;
    CURRENT_THREADS: number;
    RESERVED_SIZE: number;
  }>;
  /** Find the top 10 consumers of CPU in the QUSRWRK and QSYSWRK subsystems */
  active_job_info(params?: { /** default 10 */ limit?: number }, options?: CallOptions): Query<QSYS2.ACTIVE_JOB_INFO.Row>;
}

// services.d.ts, from QSYS2.SERVICES_INFO
declare namespace QSYS2 {
  /** Job log messages of one job. Category: Work Management. Table function. */
  namespace JOBLOG_INFO {
    interface Args {
      JOB_NAME: string;
    }
    interface Row {
      ORDINAL_POSITION: number;
      MESSAGE_ID: string | null;
      MESSAGE_TYPE: string;
      SEVERITY: number;
      MESSAGE_TIMESTAMP: string;
      MESSAGE_TEXT: string | null;
      MESSAGE_SECOND_LEVEL_TEXT: string | null;
    }
  }
}
```

### A wrong column is caught in one of three places

| Where | How | Needs |
| --- | --- | --- |
| While writing | The agent reads the `Row` type before it writes the query | `ibmi types sync` has run |
| Before the run | `ibmi run --check` runs `tsc` on the script | TypeScript on the machine. It is not a dependency of the CLI |
| During the run | Strict rows throw and name the real columns | Nothing. This works with no types at all |

The third guard is why types can stay optional. A script with no type annotations still runs, and still fails loudly on a bad column.

### Limits of the generator

- **Mapepire's column metadata is thin.** It carries `name`, `type`, `display_size` and `label`. It has no nullability, precision or scale. Until that is added upstream, a prepared column is typed as nullable unless the catalog says otherwise.
- **mapepire-js has no prepare-only call.** Its `Query` sends `sql` or `prepare_sql_execute`. The generator needs a small `prepare()` method, or it sends the request through `SQLJob.send`.
- **Named arguments of table functions are unverified.** I expect `QSYS2.SYSPARMS` to list them. I did not check that on a system.
- **Services differ by release.** Each generated file names the system and its IBM i level in its header. Strict rows catch what drifted.

## The result envelope

Every run prints one JSON document on stdout: the answer, and one evidence entry per statement that produced it. It extends the envelope the CLI already prints.

This is the prototype's output for the worked example below, with three of the six evidence entries. The rows behind it are canned.

```jsonc
{
  "ok": true,
  "script": { "name": "slow-system", "sha256": "3ebb4eaa…", "path": "runs/run_eaa3d464/script.ts" },
  "run": { "id": "run_eaa3d464", "elapsed_ms": 273, "resumedFrom": null },
  "result": { /* what the function returned: see the worked example */ },
  "evidence": [
    { "ref": "q1", "phase": "Snapshot", "label": "system_status", "kind": "tool", "system": "dev", "tool": "system_status",
      "statement": "SELECT * FROM TABLE(QSYS2.SYSTEM_STATUS(RESET_STATISTICS=>'YES',DETAILED_INFO=>'ALL')) X",
      "params": {}, "rows": 1, "truncated": false, "elapsed_ms": 121, "cached": false },
    { "ref": "q3", "phase": "Snapshot", "label": "active_job_info", "kind": "tool", "system": "dev", "tool": "active_job_info",
      "statement": "SELECT CPU_TIME, A.* FROM TABLE(QSYS2.ACTIVE_JOB_INFO(SUBSYSTEM_LIST_FILTER => 'QUSRWRK,QSYSWRK')) A ORDER BY CPU_TIME DESC FETCH FIRST ? ROWS ONLY",
      "params": { "limit": 3 }, "rows": 3, "truncated": false, "elapsed_ms": 123, "cached": false },
    { "ref": "q6", "phase": "Drill down", "label": "joblog 482200/QUSER/QZDASOINIT", "kind": "sql", "system": "dev",
      "statement": "SELECT MESSAGE_ID, SEVERITY, MESSAGE_TEXT FROM TABLE(QSYS2.JOBLOG_INFO(?)) WHERE SEVERITY >= 30 ORDER BY ORDINAL_POSITION DESC FETCH FIRST 3 ROWS ONLY",
      "params": ["482200/QUSER/QZDASOINIT"], "elapsed_ms": 122,
      "error": { "code": "SQL0443", "message": "[SQL0443] Job 482200/QUSER/QZDASOINIT not found." } }
  ],
  "artifacts": [],
  "warnings": ["q6 (joblog 482200/QUSER/QZDASOINIT) failed: SQL0443"],
  "budget": {
    "statements": { "total": 200, "spent": 6 },
    "rows": { "total": 100000, "spent": 8 },
    "seconds": { "total": 120, "spent": 0.273 }
  }
}
```

| Field | Holds |
| --- | --- |
| `ok` | `true` when the function returned |
| `script` | The name, the SHA-256 of the source, and the path of the stored copy |
| `run` | The run id, the elapsed time, and the run it resumed from |
| `result` | What the function returned, checked against `meta.returns` |
| `evidence` | One entry per call, in the order sent: the SQL as sent, its parameters, the row count, the time, and the error if it failed |
| `artifacts` | The files written by `save()` |
| `warnings` | What the reader must not miss: a call that failed and became `null`, a result cut by the row limit |
| `budget` | The total and the amount spent, for statements, rows and seconds |

### Why evidence is a separate list

- **The answer can cite it.** A script puts `rows.ref` next to a finding. The reader looks up `q5` and sees the exact statement.
- **It holds no rows.** Evidence carries statements, parameters and counts. Rows live in the journal and in artifacts, on disk.
- **A failed run still has it.** The envelope of a failed run lists every statement that ran before the failure.

### Failure and exit codes

A failed run keeps the CLI's error shape, `{ ok: false, error: { code, message } }`, and adds where it failed. Exit codes 0 to 5 keep their meaning. Code 6 is new.

| Exit | When | Example `error.code` |
| --- | --- | --- |
| 0 | The function returned |  |
| 1 | The script failed: a bug, an unknown column, the CPU or memory limit | `SCRIPT_UNKNOWN_COLUMN`, `SCRIPT_CPU_LIMIT` |
| 2 | Usage: bad arguments, invalid `meta`, a syntax error | `SCRIPT_SYNTAX` |
| 3 | A statement failed outside `parallel` and `pipeline` | `QUERY_FAILED` |
| 4 | A statement was refused as not read-only | `SECURITY_VIOLATION` |
| 5 | Sign-on failed |  |
| 6 | A budget was spent | `BUDGET_EXCEEDED` |

### Streams

- **stdout carries the envelope and nothing else.** Progress goes to stderr, one line per phase and per call.
- **`--stream` prints events as JSON lines**: each phase, call and log line as it happens, then the envelope as the last line.

The JSON Schema of the envelope and of `meta` are in the tab "SDK and schemas". The prototype's success and failure output both validate against the first.

## How a script runs

The script never touches the system. It runs in a sandbox whose only door is one function. The host on the other side of that door decides what reaches the IBM i.

*(The diagram did not export. It showed one run:)*

1. The agent writes a script and calls `ibmi run script.ts`.
2. The CLI strips the types, reads `meta`, and starts the script in the sandbox (QuickJS in WebAssembly).
3. Each call the script awaits (`sql`, `tool`, `db`) crosses to the host bridge as JSON.
4. The host bridge checks the budget and the read-only rule, sends the statement to the IBM i through the query router, and returns rows and columns.
5. The host bridge appends every call and its answer to the journal in the run folder. `save()` writes artifacts there.
6. When the script returns, the CLI prints one JSON document: the result, the evidence list, artifacts, warnings and the budget.

A run has five steps:

1. **Load.** The CLI strips the types with Node's `module.stripTypeScriptTypes`, loads the file in the sandbox and reads `meta`. Stripping keeps line numbers, so an error points at the right line.
2. **Check.** It validates the arguments against `meta.args` and connects to each targeted system.
3. **Run.** It calls the default function. Each `sql`, `tools` or `db` call crosses the bridge as JSON.
4. **Bridge.** The host checks that the statement is read-only, checks the budget, sends the statement, and writes the answer to the journal.
5. **Return.** The host checks the return value against `meta.returns` and prints the envelope.

Statements run side by side up to the pool's size. An SSH-key system keeps one SQL job in the session host, so there the calls run one at a time. The script does not change.

### The safety rules

| Risk | Guard | Enforced by |
| --- | --- | --- |
| The script changes data | Every statement passes the read-only check. No flag and no config turns it off for a script | Host bridge, `SqlSecurityValidator` |
| The check misses a statement | No validator is complete. The profile's authority is the real limit, as it is for `ibmi sql` today | IBM i |
| The script reads files, opens a socket or starts a process | The sandbox has no such globals. The prototype saw `process`, `require` and `fetch` as `undefined` | Sandbox |
| The script loops or eats memory | 2 seconds of CPU between awaits, 64 MB of memory, a stack limit | Sandbox |
| The script floods the system | Budgets for statements, rows and seconds. The run ends with exit 6 when one is spent | Host bridge |
| A large result floods the model | The system's `maxRows` caps every call and sets `truncated`. `save()` keeps bulk rows on disk | Host bridge |
| Rows are left on disk | The run folder is readable by the user only. `ibmi runs prune` clears it. `--no-journal` writes nothing | CLI |
| A value breaks out of the SQL | Every `${value}` is a parameter marker. `sql.id` accepts plain names only | SDK |

### Why QuickJS in WebAssembly

The sandbox has to hold for code nobody reviewed, because the MCP server will accept scripts from remote clients. Three options fail that test or cost too much:

| Option | Problem |
| --- | --- |
| `node:vm` | Node's own docs say it is not a security mechanism |
| Node's permission model | It restricts a whole process, and Node says it does not protect against malicious code |
| A container per run | It holds, but it is slow to start and is one more thing to install |

QuickJS compiled to WebAssembly has no host access unless the host adds a function. It is a 492 KB `.wasm` file with no native addon. In the prototype it loaded in 12 ms and a context with the SDK took another 12 ms. It is slower than V8, which does not matter here: a script arranges statements, and the system does the work.

## A worked example

The task is "the system is slow, why?". Today that takes a status command, a pool command, a job command, and then one job log query per suspect job. The agent reads every row in between.

As a script it is one file. This one passes `tsc --strict` against the SDK and the sample types, and it is the file the prototype ran.

```ts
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
```

### The run

The command and the progress lines on stderr. The output is the prototype's. Its executor returns canned rows after 120 ms per statement.

```console
$ ibmi run slow-system.ts --args '{"top":3}'
▸ Snapshot
  q1 · system_status · 1 rows · 121 ms
  q2 · memory_pools · 2 rows · 122 ms
  q3 · active_job_info · 3 rows · 123 ms
▸ Drill down
  q4 · joblog 482113/QUSER/QZDASOINIT · 0 rows · 121 ms
  q5 · joblog 481907/BATCH/NIGHTLY · 2 rows · 121 ms
  q6 · joblog 482200/QUSER/QZDASOINIT · failed SQL0443 · 122 ms
```

The `result` field of the envelope on stdout:

```json
{
  "cpu_percent": 87.4,
  "active_jobs": 412,
  "pools_at_thread_limit": ["*BASE"],
  "top_jobs": [
    { "job": "482113/QUSER/QZDASOINIT", "user": "APPSRV", "status": "RUN", "cpu_percent": 41.3,
      "doing": "PGM QZDASOINIT", "errors": [], "source": "q4" },
    { "job": "481907/BATCH/NIGHTLY", "user": "BATCH", "status": "MSGW", "cpu_percent": 0,
      "doing": "PGM ORD500R",
      "errors": ["RNQ1218: Unable to allocate a record in file ORDHDR (R C G D F).",
                 "CPF5027: Record 1042 in use by job 482113/QUSER/QZDASOINIT."],
      "source": "q5" },
    { "job": "482200/QUSER/QZDASOINIT", "user": "REPORTS", "status": "RUN", "cpu_percent": 22.8,
      "doing": "", "errors": [], "source": null }
  ],
  "sources": { "status": "q1", "pools": "q2", "jobs": "q3" }
}
```

### What the run shows

- **Six statements took the time of two.** Three ran together, then three more. The run took 273 ms; one after another they would take about 730 ms.
- **A failed statement did not sink the run.** The third job had ended by the second phase. Its entry has `source: null`, and `warnings` names `q6` and `SQL0443`.
- **Each finding points at its statement.** `"source": "q5"` leads to the exact SQL and parameter in `evidence`.
- **The envelope does not grow with the rows.** It was 3.4 KB here. Its size follows the number of statements and what the script chose to return.

### Change the script, keep the answers

`--resume` reuses every call whose system, statement and parameters did not change. I ran both cases in the prototype:

| Second run | Statements sent | From the journal |
| --- | --- | --- |
| Same script, `--resume run_eaa3d464` | 1: the call that had failed | 5, marked `cached: true` |
| Job log query edited from 3 rows to 5, same `--resume` | 3: the edited query, once per job | 3: the snapshot |

So an agent that is still shaping its analysis pays for the new question only. `--replay` is the strict form: it sends nothing and fails on any call the journal lacks, which makes a recorded run a test fixture.

### The same shape across systems

With `systems: "many"` in `meta`, `--system dev,prod` gives the script a `systems` list. This script also passes the typecheck and ran in the prototype.

```ts
export const meta = {
  name: "compare-ptf-groups",
  description: "PTF group levels that differ between the targeted systems",
  phases: [{ title: "Read", detail: "PTF groups on every system" }],
  systems: "many",
} satisfies ScriptMeta;

interface Group {
  PTF_GROUP_NAME: string;
  PTF_GROUP_LEVEL: number;
  PTF_GROUP_STATUS: string;
}

export default async function () {
  phase("Read");
  const perSystem = await pipeline(systems, (s) =>
    s.sql<Group>`
      SELECT PTF_GROUP_NAME, PTF_GROUP_LEVEL, PTF_GROUP_STATUS
      FROM QSYS2.GROUP_PTF_INFO`.opts({ label: `groups ${s.name}` }),
  );

  const levels = new Map<string, Record<string, number>>();
  perSystem.forEach((rows, i) => {
    for (const g of rows ?? []) {
      const entry = levels.get(g.PTF_GROUP_NAME) ?? {};
      entry[systems[i].name] = Math.max(entry[systems[i].name] ?? 0, g.PTF_GROUP_LEVEL);
      levels.set(g.PTF_GROUP_NAME, entry);
    }
  });

  return [...levels]
    .filter(([, bySystem]) => new Set(systems.map((s) => bySystem[s.name] ?? null)).size > 1)
    .map(([group, bySystem]) => ({ group, ...bySystem }));
}
```

With canned rows for two systems it returned `[{"group":"SF99960","dev":25100,"prod":24163}]`. `ibmi sql --system dev,prod` can already send one statement to both. It cannot compare the answers.

## Where it plugs in

Code mode is one runtime with four surfaces: the CLI, saved scripts, the MCP server, and a skill.

### CLI commands

| Command | What it does |
| --- | --- |
| `ibmi run <file>`, `ibmi run <name>`, `ibmi run -` | Runs a script from a file, a saved name, or stdin |
| `ibmi scripts list`, `ibmi scripts show <name>` | Lists saved scripts with `description` and `whenToUse`; prints one |
| `ibmi types sync` | Writes `.ibmi/types/` for the default system |
| `ibmi types sql <statement>`, `ibmi types table <schema.table>` | Prints the `Row` type of a statement or a table |
| `ibmi types search <words>` | Finds services, tools and tables by name or description |
| `ibmi runs list`, `ibmi runs show <id>`, `ibmi runs prune` | Lists past runs, prints a stored envelope, clears old run folders |

Flags of `ibmi run`:

| Flag | Effect |
| --- | --- |
| `--args <json>` | The argument, checked against `meta.args` |
| `--system a,b` | The systems the run targets. More than one needs `systems: "many"` |
| `--resume <runId>` | Reuse unchanged calls from that run's journal |
| `--replay <runId>` | Send nothing; fail on a call the journal lacks |
| `--check` | Typecheck and validate `meta`, then stop |
| `--budget statements=50,rows=20000,seconds=60` | Lower the limits. `meta.budget` can lower them too. Neither can raise them above the config |
| `--no-journal` | Keep no run folder |
| `--stream` | Print events as JSON lines, as the flag does today |

### Saved scripts

A script that works is worth keeping. Saved scripts live in `.ibmi/scripts/` for a project and `~/.ibmi/scripts/` for a user, beside the config files the CLI reads today. `ibmi run slow-system` runs one by its `meta.name`.

That gives the project a second kind of reusable tool:

|  | YAML tool | Script |
| --- | --- | --- |
| Holds | One statement with parameters | Several statements with control flow |
| Input | YAML `parameters` | `meta.args`, a JSON Schema |
| Output | Rows | What the function returns, checked by `meta.returns` |
| Can call the other | No | Yes, with `tools.<name>()` |
| Written | By a person, ahead of time | By an agent during a task, and kept if it works |

### The MCP server

The runtime belongs in the server package, exported as `@ibm/ibmi-mcp-server/script`. The CLI already imports the server's `/tools`, `/services`, `/context` and `/formatting` exports the same way. Statements go through `executeQuery` in `services/queryRouter.ts` with the read-only `securityConfig` always set. So a script works in every sign-on mode the server has, built-in OAuth included.

The server then gains two things:

- **A `run_script` tool.** Its input is the script text and the arguments. Its output is the envelope. An agent that only speaks MCP gets code mode from one tool schema, instead of one schema per YAML tool. A `search_types` tool returns the matching type text.
- **Saved scripts as MCP tools.** A `--scripts <dir>` option registers each saved script as a tool. `meta.name` is the tool name, `meta.args` the `inputSchema`, `meta.returns` the `outputSchema`. A client that has never heard of code mode calls `slow_system` like any other tool.

### A skill

The repository already ships `skills/ibmi-mcp-tool-builder`. A sibling skill, `ibmi-scripts`, would teach the contract in about a page: the two exports, the 13 globals, and where the types are. `ibmi run --help` prints the same contract and the path of the types, so an agent without the skill still finds it. fx does the same with a "For coding agents" section and an `llms.txt`.

### Inside a Claude workflow

The two kinds of script stack. A workflow script fans out agents, and each agent runs an ibmi script. The shape is the same at both levels: `meta`, phases, `pipeline`, a returned value.

```js
// A Claude workflow script: one agent per system, each runs the saved ibmi script.
const causes = await pipeline(args.systems, (name) =>
  agent(
    `Run \`ibmi run slow-system --system ${name}\`. Read the result and its evidence. Name the most likely cause.`,
    { label: `triage ${name}`, schema: CAUSE },
  ),
);
```

## Build plan, checks and open questions

### Build order

Each step ships something an agent can use on its own.

| Step | Ships | Depends on |
| --- | --- | --- |
| 1. Runtime and `ibmi run` | The sandbox, the bridge, `sql`, `tool`, `tools`, `db`, `parallel`, `pipeline`, `phase`, `log`, budgets, strict rows, the envelope, exit 6 | `quickjs-emscripten` as a new dependency. Nothing upstream |
| 2. Types | `script.d.ts`, `ibmi types`, `ibmi run --check` | A prepare-only call in mapepire-js |
| 3. Journal | Run folders, `--resume`, `--replay`, `save()`, `ibmi runs` | Step 1 |
| 4. Reuse | Saved scripts, `script()`, `run_script` and scripts as tools on the MCP server, the skill, the docs | Steps 1 to 3 |

Step 1 alone replaces the bash chain in the docs. It is small: the prototype's runtime is about 240 lines, 95 inside the sandbox and 142 on the host.

### What I checked, and what I did not

| Claim | Status |
| --- | --- |
| The SDK types are sound, and a wrong column fails the typecheck | Checked with `tsc --strict` 5.9.3 on three scripts, and on one with a column renamed |
| Node strips the types of these scripts, `satisfies` included, and keeps line numbers | Checked on Node 22.23.5 |
| A script runs in QuickJS and awaits calls to the host | Checked with `quickjs-emscripten` 0.32.0 |
| `parallel`, `pipeline`, `systems`, strict rows, `sql.id`, `save`, the budget meters, the banned clock | Checked in the prototype |
| CPU, memory and budget limits stop a run with the right code | Checked with a busy loop, an allocation loop, and 10 statements on a budget of 3 |
| A refused statement ends the run with exit 4, inside `parallel` too | Checked, against the prototype's stand-in for the validator |
| `--resume` reuses unchanged calls and reruns failed ones | Checked, with and without an edit to the script |
| The envelope matches its JSON Schema | Checked with Ajv on one success and one failure |
| Any of this against an IBM i | **Not checked.** No system was reachable from this session |
| `prepare_sql` returns columns without running the statement | Read in the Mapepire server source. Not run |
| `QSYS2.SYSPARMS` lists the named arguments of table functions | Not checked |
| `script()`, `db.*`, `--replay`, the session-host path, OAuth mode, the type generator | Designed, not prototyped |

### Open questions for the owner

1. **Is `run_script` on by default in the MCP server?** The sandbox is built for scripts nobody reviewed, and the bridge is read-only. It still lets a remote client send many statements in one call. I would ship it behind a flag.
2. **Does the journal keep rows by default?** Resume needs them on disk. I would keep them for the CLI with a short retention, and not at all for the MCP server.
3. **How many statements run at once?** The pool's default maximum is 10. I would start at 4 per system and make it a config value.
4. **Which type stripper?** `module.stripTypeScriptTypes` is a release candidate in Node 22, and Node says its output can change between versions. The alternative is to pin `amaro`, the package Node builds it on.
5. **Two changes in Mapepire.** Add nullability, precision and scale to the column metadata, and a prepare-only call to mapepire-js. The first changes the wire format, so it needs the Mapepire maintainers.
6. **Large numbers.** I did not check how Mapepire encodes BIGINT and DECIMAL values. A script must not lose digits to a JSON number.
7. **The command name.** `ibmi run` is short. `ibmi script run` sits better beside `ibmi scripts`.
8. **Writes.** They are out of scope. A write path needs a plan and an approval before anything runs, and that is its own design.

## Sources

### What each source contributed

| Source | What this design takes from it |
| --- | --- |
| Claude Code workflow scripts | The script contract: `meta`, `phase`, `parallel`, `pipeline`, budgets, resume from a journal |
| [pi 1.0](https://earendil.com/posts/pi-1-0/) and ["You said no MCP"](https://earendil.com/posts/you-said-no-mcp/) | Code mode itself: the model writes code that composes tools, and tools are found through their documentation |
| [Anthropic, "Code execution with MCP"](https://www.anthropic.com/engineering/code-execution-with-mcp) | Tools as files read on demand, and intermediate results kept out of the context |
| [Cloudflare, "Code Mode"](https://blog.cloudflare.com/code-mode/) | Two tools, search and execute, in place of a long tool list |
| [acpx vision](https://github.com/openclaw/acpx/blob/main/VISION.md) and [permissions](https://github.com/openclaw/acpx/blob/main/docs/permissions.md) | "The primary user is another agent": typed exit codes and a stated policy |
| [fx](https://github.com/vercel-labs/fx) | A "For coding agents" section and `llms.txt` as the way an agent learns a CLI |

### Code read

- **[IBM/ibmi-mcp-server](https://github.com/IBM/ibmi-mcp-server)** at commit `a718603`:
  - `packages/cli`: `README.md`, `package.json`, `src/program.ts`, `src/commands/sql.ts`, `src/commands/tool.ts`, `src/utils/command-helpers.ts`, `src/utils/connection.ts`, `src/utils/multi-connection.ts`, `src/utils/exit-codes.ts`, `src/session/protocol.ts`, `src/session/host.ts`, `src/config/schema.ts`
  - `packages/server`: `package.json`, `src/public/*.ts`, `src/ibmi-mcp-server/services/queryRouter.ts`
  - `tools/performance/performance.yaml`, `docs/cli/agent-integration.mdx`, `CLAUDE.md`
- **Mapepire server**: `requests/PrepareSql.java`, `BlockRetrievableRequest.java`
- **mapepire-js**: `src/types.ts`, `src/query.ts`, `src/sqlJob.ts`

### Runtime documentation

- Node.js: [`module.stripTypeScriptTypes`](https://nodejs.org/api/module.html#modulestriptypescripttypescode-options), [`node:vm`](https://nodejs.org/api/vm.html), [permissions](https://nodejs.org/api/permissions.html)
- [quickjs-emscripten](https://github.com/justjake/quickjs-emscripten): module evaluation, host functions that return promises, the interrupt handler and memory limit

### Related

This report expands the first proposal of [Ixora CLI: three ambitious improvements for agents and integrations](https://claude.ai/artifact/93H6CgXrVW1JmzU5eihcxF) and moves it to the `ibmi` CLI.
