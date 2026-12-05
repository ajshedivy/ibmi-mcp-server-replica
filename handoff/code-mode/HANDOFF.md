# Handoff: implement code mode (`ibmi run`) in the ibmi CLI

## The task

Implement code mode in this repository (`ajshedivy/ibmi-mcp-server-replica`), verify it against a real IBM i through the `DB2i_*` environment variables, and open **one pull request against `main` of this repository**.

Code mode is one command, `ibmi run <script.ts>`. It runs a TypeScript script in a sandbox. The script has the shape of a Claude workflow script, and its only way out of the sandbox is read-only SQL on an IBM i. The command prints one JSON document: the script's answer and the list of statements behind it.

- The owner asked for exactly this: "implement code mode in the replica then open a pr in replica, use the db2_* env vars to test against real ibm i".
- Open no issue. Open no pull request anywhere else: not in `IBM/ibmi-mcp-server`, not in the Mapepire repositories. The root `CLAUDE.md` says to pass `--repo IBM/ibmi-mcp-server` to `gh`; for this task the owner's instruction replaces that rule.
- Change nothing in Mapepire. What needs a Mapepire change is out of scope (see [Tier B](#tier-b-same-pull-request-only-if-tier-a-is-finished)).

This file was written on 2026-12-05 by the session that designed and prototyped code mode. Nothing of it exists under `packages/` yet. The repository facts below were read at commit `5bf6741` (the same tree as `IBM/ibmi-mcp-server` `a718603`, version `0.7.0-alpha.0`). If `main` has moved, check a fact before you rely on it.

## Where to run this

The live test needs a machine that can open a WebSocket to Mapepire at `$DB2i_HOST` on port `${DB2i_PORT:-8076}`. A Claude cloud container cannot: its outbound proxy carries HTTPS on port 443 only. On 2026-12-05 the host was on the environment's allowed list and the connection to 8076 was still reset. Run this where the system is reachable: Claude Code on the owner's computer, or a cloud session with that computer attached.

Probe before anything else:

```bash
node -e '
const tls = require("node:tls");
const s = tls.connect({ host: process.env.DB2i_HOST, port: +(process.env.DB2i_PORT || 8076),
  rejectUnauthorized: false, timeout: 10000 }, () => { console.log("reachable"); s.end(); });
s.on("timeout", () => { console.log("timeout"); s.destroy(); })
 .on("error", (e) => console.log("unreachable:", e.code || e.message));'
```

- `reachable`: do everything in this file.
- Anything else: tell the owner at once, then do everything except [the live verification](#live-verification-against-the-ibm-i). Say in the pull request and in your final report that the live test did not run, and why. A run against a fake is not a live test, and must not be reported as one.

Credentials:

- Never print `DB2i_PASS`. Never write it to a file, a fixture, a log, a journal or the pull request.
- Keep the host name and the user profile out of committed files and out of the pull request. Write "the dev system".
- The journal of a run holds the statements, their bind values and their rows. It must never hold a credential.

## What you are given

Everything is in `handoff/code-mode/`. If your branch does not have it:

```bash
git fetch origin claude/ibm-i-cli-improvements-gn1ffu
git checkout FETCH_HEAD -- handoff/code-mode
```

| Path | What it is |
|---|---|
| `HANDOFF.md` | This file. Where it disagrees with `design.md`, this file wins |
| `design.md` | The design report. It defines the behavior: read all of it before you write code |
| `prototype/` | A spike that proves the runtime against a fake executor. No IBM i was involved |
| `prototype/types/script.d.ts` | The SDK a script sees: 13 globals, as ambient declarations. Typechecks under `tsc --strict` |
| `prototype/types/tools.d.ts`, `services.d.ts` | Hand-written samples of what the type generator would emit |
| `prototype/runtime/prelude.js` | The SDK inside the sandbox (95 lines) |
| `prototype/runtime/run.mjs` | The host: type stripping, QuickJS, the bridge, budgets, journal, resume, the envelope (142 lines) |
| `prototype/runtime/fake-ibmi.mjs` | Canned rows. Stands in for the query router |
| `prototype/runtime/demo.mjs`, `validate.mjs` | Every behavior the spike proves, as runnable cases |
| `prototype/scripts/*.ts` | Three example scripts |
| `prototype/schema/*.json` | JSON Schemas of `meta` and of the result envelope |

Run the spike first. These three commands passed on Node 22.23.5 on 2026-12-05:

```bash
cd handoff/code-mode/prototype && npm install
npm run typecheck    # the three scripts against script.d.ts
npm run validate     # envelopes and meta against the schemas
npm run demo         # first run, resume, two systems, and ten guard cases with their exit codes
```

**Delete `handoff/` from the branch before you open the pull request.**

Read these before you design anything. They are the patterns to copy:

- CLI: `packages/cli/src/program.ts`, `utils/command-helpers.ts`, `utils/exit-codes.ts`, `utils/connection.ts`, `utils/multi-connection.ts`, `commands/sql.ts`, `commands/tool.ts`, `formatters/output.ts`, `config/resolver.ts`.
- Server: `packages/server/src/public/*.ts`, `src/ibmi-mcp-server/services/queryRouter.ts`, `services/sourceManager.ts`, `utils/security/sqlSecurityValidator.ts`, and one built-in tool such as `tools/listSchemas.tool.ts`.

## The contract

These points are decided. `design.md` has the reasons. Do not reopen them; if one turns out to be wrong against the real system, say so in the pull request.

**The script**

- One file: `export const meta = {...} satisfies ScriptMeta`, then `export default async function (args) { ... return result }`.
- `meta` is JSON data: `name` (kebab-case), `description`, and optionally `whenToUse`, `phases`, `args`, `returns`, `systems`, `budget`. The CLI reads it with every call refused, so listing scripts touches no system.
- TypeScript is stripped, not compiled. Only erasable syntax is allowed (no `enum`, no `namespace` with values, no parameter properties). Line numbers survive, so an error names the script's own line.

**The SDK** (`prototype/types/script.d.ts` is the reference)

- Calls on the default system: `sql`, `tools`, `tool`, `db`. Other systems: `system(name)`, `systems`. Control flow: `parallel`, `pipeline`, `phase`, `log`. Limits and outputs: `budget`, `save`. Tier B adds `script`.
- `sql` is a tagged template. Each `${value}` becomes a parameter marker. An array becomes `(?, ?, …)`; an empty array throws. `sql.id("LIB", "TABLE")` is the only way to put a name into the text, and it accepts plain SQL names only.
- A call is lazy: nothing is sent until it is awaited. `.opts({ label, phase, limit, timeoutSeconds })` returns a new call.
- A result is `Rows<R>`: an array of rows with non-enumerable `ref`, `columns`, `truncated`, `system`, `elapsedMs`, `cached`. `JSON.stringify` drops those.
- Rows are strict. Reading a column that is not in the result throws an error that names the real columns.

**Failure**

- Inside `parallel` and `pipeline`, a call that fails on the system becomes `null` and adds a warning. Nothing else becomes `null`: a bug in the script, a refused statement and a spent budget each stop the run.
- Outside them, a failed call stops the run.

**Determinism**

- `Date.now()`, `Math.random()` and `new Date()` without arguments throw. The script takes the time from SQL or from `args`. This is what makes resume and replay sound.

**Read-only**

- Every statement a script writes passes `SqlSecurityValidator` with `readOnly: true`. No flag and no config value turns that off. A YAML tool that declares `security.readOnly: false` is refused.
- A refused statement never reaches a connection. The run ends with exit 4.

**Limits**

- Sandbox: 64 MB of memory, a 512 KB stack, 2 seconds of CPU between two awaits. No `process`, `require`, `fetch`, file or socket.
- Budgets: statements (200), rows (100000), seconds (120). `--budget` and `meta.budget` can lower them, never raise them above the configured ceiling.
- At most 4 statements at once per system.

**The result**

- stdout carries the envelope and nothing else. Progress goes to stderr (`▸ Phase`, then `  q1 · label · 12 rows · 84 ms`). `--stream` prints events as JSON lines, the envelope last.
- The envelope: `ok`, `script {name, sha256, path}`, `run {id, elapsed_ms, resumed_from}`, then `result` or `error {code, message, ref?, at?: {line}}`, then `evidence[]`, `artifacts[]`, `warnings[]`, `budget`. `prototype/schema/run-envelope.schema.json` is the reference, with one correction: the prototype and the schema say `resumedFrom`. The CLI's JSON output uses snake_case keys (`elapsed_ms`), so make it `resumed_from`.
- An evidence entry: `ref` (`q1`, `q2`, …), `phase`, `label`, `kind` (`sql`, `tool`, `db`, `ddl`), `system`, `tool?`, `statement` as sent, `params`, `rows`, `truncated`, `elapsed_ms`, `cached`, `ran_at`, `error?`.

| Exit | Code in the envelope | When |
|---|---|---|
| 0 | | The script returned |
| 1 | `SCRIPT_ERROR`, `SCRIPT_UNKNOWN_COLUMN`, `SCRIPT_CPU_LIMIT` | The script failed |
| 2 | `SCRIPT_SYNTAX`, a usage error | Bad script, bad `meta`, bad `--args` |
| 3 | `QUERY_FAILED` | A call failed outside `parallel` and `pipeline` |
| 4 | `SECURITY_VIOLATION` | A statement was refused |
| 5 | (as today) | Sign-on failed |
| 6 | `BUDGET_EXCEEDED` | A budget is spent. **New exit code** |

**Resume**

- A run folder is `~/.ibmi/runs/<id>/` with `script.ts`, `journal.jsonl`, `result.json` and `artifacts/`.
- `--resume <id>` matches calls by content, not by position: the hash of system, kind, name, statement, parameters and limit, plus how many times that hash has occurred in this run. An unchanged call is answered from the journal; an edited or failed call runs again. A cached call spends no budget.
- `--replay <id>` sends nothing. A call the journal lacks ends the run.

## Decisions left to you

Each has my recommendation and the reason. Decide after you have read the code named, and say what you chose in the pull request.

**1. Keep the runtime free of connections.** Put the runtime in the server package and export it as `@ibm/ibmi-mcp-server/script`. Give it an injected executor, as the prototype does: `(call) => Promise<{ statement, rows, columns, truncated, ran_at }>`. The CLI supplies one executor; the MCP tool in Tier B supplies another. The runtime needs one distinction from the executor's errors: refused, or failed.

**2. One connection path for a run.** I recommend that a run owns its connections: a `SourceManager` created for the run, with one source per targeted system, closed in a `finally`. `packages/cli/src/utils/multi-connection.ts` already does this for `ibmi sql --system a,b`: reuse its password and registration logic. Send script statements through `executeQuery`/`executeQueryWithPagination` of the query router with `{ source, sourceManager, securityConfig: { readOnly: true }, rowsToFetch }`, so the router validates before it routes.

- The catch is `db.*`. The built-in logic functions (`listSchemasLogic`, `validateQueryLogic`, …) call the router with no `source`, so they always take the default route. To run them on a named system, set a `ServiceQueryExecutor` for the run (`setServiceQueryExecutor`) that reads the current system from an `AsyncLocalStorage` and forwards to the run's `SourceManager`.
- `db.ddl` runs `CALL QSYS2.GENERATE_SQL`. The read-only validator refuses `CALL`, so the validator applies to what the script wrote (`sql`, `tool`) and not to the server's own fixed statements (`db`, `ddl`).
- The cost: a system with an SSH key no longer reuses the session host (`connectSystem` in `utils/connection.ts`), so each run opens its own connection. The alternative is the existing single-system path for the default system and a `SourceManager` for the others. That is two paths to test.

**3. A second read-only guard.** `JDBCOptions.access` in mapepire-js accepts `"read call"`. I recommend that the run's sources set it (`jdbc-options` of `registerSource`), so that the driver refuses data changes even where the validator misses one. `"read only"` would break `db.ddl`. Check that the option reaches the `connect` request: the fake Mapepire records every `connect` with its properties. Note that `registerSource` lets environment JDBC options override the source's.

**4. Ship the sandbox source and the declarations as text.** The server builds with `tsc && tsc-alias`, `allowJs` is off, and `tsc` copies neither `.js` nor hand-written `.d.ts` files into `dist`. `.gitignore` also ignores every `*.d.ts`. So `prelude.js` and `script.d.ts` cannot ship as files without a build change. I recommend two TypeScript modules that export the text as a constant, and tests that guard them: the prelude evaluates in QuickJS, and the example scripts typecheck against the declaration text (TypeScript is a devDependency, so the compiler API is available in tests).

**5. Type stripping.** Use `stripTypeScriptTypes` from `node:module`. `engines` is `node >=22.17` and CI runs 22.x and 24.x, so it is always present. It prints an `ExperimentalWarning` on first use. The prototype hides that with `process.removeAllListeners("warning")`, which is too blunt for a CLI: suppress that one warning only. Check the behavior on Node 24 too.

**6. Validating `meta`, `--args` and the return value.** Validate `meta` with a Zod schema, as the repository does for all input, and generate `script-meta.schema.json` from it if that is simple (`packages/server/scripts/generate-json-schemas.ts` shows the pattern). `meta.args` and `meta.returns` are JSON Schemas, so checking a value against them needs a JSON Schema validator at run time. `ajv` is only a root devDependency today. Check what the installed Zod (4.6.7) offers before you add a dependency.

**7. Row limits.** The default limit of a call is the system's `maxRows`. Fetch `limit + 1` rows to learn whether the result was cut, as `applyRowLimit` and `limitRows` in `packages/cli/src/commands/sql.ts` do, and set `truncated`. Column names and types come from the `metadata` of the query result.

**8. The dependency.** The prototype imports `quickjs-emscripten` 0.32.0, which installs four WebAssembly builds. The runtime needs one (release, sync, about 500 KB). The library documents a way to load a single variant with `quickjs-emscripten-core`: read its current documentation before you choose, and do not rely on my memory of the API. The dependency belongs to the server package.

**9. Open questions of the report, answered for this pull request.** The journal keeps rows by default, in a folder only the user can read (`0700`, files `0600`), and `--no-journal` writes nothing. Concurrency is 4 per system. The three budget defaults are also the ceiling; a config key that raises the ceiling is optional. The command is `ibmi run`. Writes stay out of scope.

## Repository facts that will bite

| Fact | Consequence |
|---|---|
| The CLI resolves `@ibm/ibmi-mcp-server/*` through the server's `exports` map, which points at `dist/public/*` | Add `./script` to `exports` and `src/public/script.ts`. Build the server before you typecheck or test the CLI |
| `packages/cli/src/commands/completion.ts` holds the list of commands | Add `run`, `scripts`, `runs`, `types` |
| `ExitCode` and `ErrorCode` are in `packages/cli/src/utils/exit-codes.ts` | Add `BUDGET: 6` and the new codes there. `classifyError` already maps a validator refusal to `SECURITY_VIOLATION` |
| `withConnection` and `withOutput` in `utils/command-helpers.ts` wrap every command | `ibmi run` prints its own envelope, so it cannot use `renderOutput`. It must still honor `--output` and `--stream` |
| The global `--tools <path>` flag and the system's `tools:` list decide which YAML tools exist | `tools.<name>()` uses the same lookup as `ibmi tool` (`loadYamlTools`, `ParameterProcessor.process` in `commands/tool.ts`) |
| `resolveSystem()` falls back to `DB2i_*` only when no config file names a system | With `DB2i_*` set and no config, the system is called `env`. If `~/.ibmi/config.yaml` exists on the machine, a system from it wins |
| `format:check` covers `packages/**/*.{ts,js,json,html,css}`; lint runs `eslint .` in each package | Example scripts under `packages/` are formatted and linted |
| CI order: build, typecheck, lint, format check, test, on Node 22.x and 24.x | Run the same five before you push |
| Every commit needs a DCO sign-off | `git commit -s` |
| There is no pull request template | Use the layout in [Commit, push, pull request](#commit-push-pull-request) |
| The repository has no live test tier | Do not add tests to `npm test` that need an IBM i |
| `packages/server/tests/ibmi-mcp-server/oauth/fakeMapepire.ts` is a fake Mapepire daemon over TLS and WebSocket, with scripted statement replies | Use it for an end-to-end test of the runtime through a real pool |
| Tests of CLI commands mock `@ibm/ibmi-mcp-server/services` and `config/resolver.js` (`tests/commands/tool.test.ts`) | Copy that shape for the command tests |

## What the prototype leaves undone

`run.mjs` is a spike. Port its behavior, not its code. It cuts these corners:

- It never disposes the QuickJS context, the runtime or most handles. A library that the MCP server may load must dispose all of them, on every path.
- It injects `args` with `evalCode("(" + JSON.stringify(args) + ")")`. A key named `__proto__` then sets a prototype. Pass the string and `JSON.parse` it inside the sandbox.
- `save()` joins `name` into a path unchecked and ignores `format`. Accept a plain file name only, and write `ndjson` or `csv`.
- When the time budget is spent it rejects a promise and nothing else. The run must stop taking calls, release the connections and exit.
- On an uncaught call error it reports the last failed evidence entry. Use the `ref` the error carries.
- It does not validate `meta`, `--args` or the return value, does not apply `meta.budget`, and does not refuse several systems when `meta.systems` is not `"many"`.
- It does not have `--replay`, `--check`, `script()`, the `--stream` events, or reading `meta` without running the script.
- Its read-only check is a regular expression in the fake. The real one is `SqlSecurityValidator`.

The three example scripts were checked against canned rows only. Their column names (`ELAPSED_CPU_PERCENTAGE`, `PTF_GROUP_LEVEL`, `ORDINAL_POSITION`, …) were never read from a real system. Strict rows will tell you which are wrong: fix the scripts, not the check.

## Build order

Start from the current `origin/main`. Record a baseline first: `npm ci && npm run build && npm run typecheck && npm run lint && npm run format:check && npm test` must be green before your first change.

Use one commit per step. Steps 2 to 4 are independent once the types of step 1 are fixed (the executor, the options of the run, the envelope), so they can go to parallel agents in worktrees, as the root `CLAUDE.md` prefers.

### Tier A: the pull request must contain

1. **The runtime**, in `packages/server/src/ibmi-mcp-server/script/`, exported as `@ibm/ibmi-mcp-server/script`: the sandbox, the SDK inside it, the bridge (refs, budgets, concurrency, evidence), the journal with resume and replay, `save()`, the envelope and the error mapping, and a way to read `meta` with every call refused.
   *Done when* every case of `prototype/runtime/demo.mjs` and `validate.mjs` is a passing Vitest test against a fake executor, with the same exit codes.
2. **`ibmi run <file | name | ->`** with `--args <json>`, `--resume <id>`, `--replay <id>`, `--check`, `--budget statements=..,rows=..,seconds=..`, `--no-journal`, and the global `--system`, `--tools`, `--stream`, `--output`. The CLI's executor implements `sql`, `tool` and every `db.*` call.
   *Done when* the command tests pass and the end-to-end test through the fake Mapepire passes.
   In Tier A, `--check` strips the types, reads and validates `meta` and `--args`, sends nothing, and stops. It does not typecheck.
3. **`ibmi runs list | show <id> | prune`** and **`ibmi scripts list | show <name>`**. Saved scripts live in `.ibmi/scripts/` beside the project config and in `~/.ibmi/scripts/`; the project wins on a name clash.
4. **`ibmi types sync`**, the offline part: write `script.d.ts`, a `tools.d.ts` generated from the YAML tools the CLI can see (parameters typed, rows as `Row`), and a `tsconfig.json` into `.ibmi/types/`.
   *Done when* a test typechecks the example scripts against the generated folder.
5. **Docs**: see [Docs](#docs).
6. **The live verification**, with its results in the pull request.

Declare in the shipped `script.d.ts` only what the runtime implements.

### Tier B: same pull request only if Tier A is finished

Finished means green and verified live. Otherwise list these under "Not in this pull request".

- `script(name, args)`: run a saved script as one step, one level deep.
- Types from the system: `ibmi types table`, `types search`, and `types sql`. `types sql` needs a prepare that does not execute. mapepire-js 1.1.0 exposes `SQLJob.send`, and the Mapepire server answers `prepare_sql` with column metadata: read both before you rely on it, and do not patch mapepire-js. Then `--check` can typecheck.
- An MCP tool `run_script`, off by default behind an environment flag in the style of `IBMI_ENABLE_EXECUTE_SQL`. Its executor calls the query router with no `source`, so it works in every auth mode, the built-in sign-on included. It keeps no journal.
- A skill under `skills/` that teaches an agent to write scripts.

## Tests

- **Runtime, with a fake executor** (server package): the SDK semantics; strict rows; `parallel` and `pipeline` failure rules; the banned clock; CPU, memory and stack limits; budgets and exit 6; resume with and without an edit; replay; `save()` including a hostile name; the envelope against its schema; no handle left undisposed after a run that succeeds and after one that fails.
- **End to end, through the fake Mapepire** (server package): a script with `parallel` runs its statements on a real pool; a refused statement produces no request at the fake (it records what reached it); the `connect` request carries the read-only access option if you adopt decision 3.
- **CLI commands**: flags, the usage errors, exit codes 0 to 6, stdout holding only the envelope, `--stream`, `--output`.
- Follow the repository: Vitest, tests under `packages/*/tests` mirroring `src`, integration tests preferred over mocks. A test never reads a real credential.

## Live verification against the IBM i

Build the CLI and drive the built binary (`node packages/cli/dist/index.js run …`). Report each check as passed, failed, or not run with the reason.

Everything here is read-only. One check holds a write statement (check 3), and the CLI must refuse it before it is sent. Run that check only after the test through the fake Mapepire has shown that a refused statement sends nothing, and keep its target a table that does not exist, so that a bug cannot change data. Send no other statement that could change the system.

| # | Check | Expect |
|---|---|---|
| 1 | Each example script, with `--tools tools/performance/performance.yaml` where it uses `tools.*` | Exit 0. Every column the script reads exists. Fix the scripts where one does not |
| 2 | Three independent statements in `parallel`, then the same three awaited one by one | The parallel run is clearly faster. Record both times |
| 3 | A script whose statement is `DELETE FROM QTEMP.NO_SUCH_TABLE`, once inside `parallel` and once outside | Exit 4 both times. The evidence entry has the error `SECURITY_VIOLATION` and no `ran_at`: the statement was not sent |
| 4 | A read that fails on the system, `SELECT * FROM QTEMP.NO_SUCH_TABLE`, inside `pipeline` and outside | Inside: `null` and a warning, exit 0. Outside: exit 3, and the error carries the SQLSTATE (`42704`) |
| 5 | Ten statements with `--budget statements=3` | Exit 6 after three statements |
| 6 | Run, then `--resume <id>`; edit one statement, then `--resume` again | First resume: every call is `cached` and nothing is sent. Second: the edited call runs, and every call whose content did not change stays `cached` |
| 7 | `--replay <id>` | The same result. Every call is `cached` and no connection is opened |
| 8 | A statement that returns more rows than `.opts({ limit: 5 })` | 5 rows and `truncated: true` |
| 9 | `VALUES (CAST(9007199254740993 AS BIGINT), CAST(1234567890123456789.123456789 AS DECIMAL(31, 9)))` | Report exactly what arrives. If digits are lost, that is the driver's behavior: report it, do not fix it here |
| 10 | `rows.columns` of a query over mixed column types | Names and types are filled in |
| 11 | `db.schemas`, `db.tables`, `db.columns`, `db.related`, `db.ddl`, `db.validate`, once each | Each returns what the matching CLI command prints |
| 12 | Eight statements in one `parallel` | No pool error; at most 4 in flight |
| 13 | `--system a,b` with a `systems: "many"` script | Run only if two systems are configured on the machine. Otherwise: not run |
| 14 | `ibmi run --check`, `ibmi scripts list`, `ibmi runs list`, `ibmi types sync` | Each works without a connection |

Then look at the result as its reader would: is the envelope of check 1 enough for an agent to answer the question and cite its statements, without the rows? If something is awkward, fix it or note it.

## Docs

- A new page `docs/cli/code-mode.mdx`, added to the CLI group in `docs/docs.json`: what a script is, the SDK, the envelope and exit codes, resume, limits, and one worked example taken from a live run.
- Update `docs/cli/commands.mdx`, `docs/cli/agent-integration.mdx` and `packages/cli/README.md` for the new commands and exit code 6.
- The root `CLAUDE.md` asks for the `user-docs` skill for user docs. Use it if your session has it. Design notes and test history do not go on the docs site.
- Update the root `CLAUDE.md` where it lists the CLI's commands and the server's `exports`.

## Commit, push, pull request

- Branch from the current `origin/main`, or continue on the branch your session assigns. Commit with `-s`. Follow the commit style in `git log` (`feat(cli): …`).
- Do not bump versions and do not edit `CHANGELOG.md`: `RELEASING.md` owns both.
- Remove `handoff/` in the last commit.
- Open the pull request in `ajshedivy/ibmi-mcp-server-replica`, base `main`. Body:
  1. **Summary**: what code mode is, in three lines, and one example script with its output.
  2. **What is in it**: by step.
  3. **How it was verified**: the five CI commands, then the live table above with a result per row. If the live test did not run, say so in the first line of this section.
  4. **Decisions**: what you chose for each point of [Decisions left to you](#decisions-left-to-you).
  5. **Not in this pull request**: the Tier B items you left out, and anything else.
  6. **For the reviewer**: where to start reading, and the riskiest part.

## Your final report

Tell the owner: the pull request link; which steps are done; the result of each CI command; the live table, or that the live test did not run and why; every decision you made that this file left open; and anything in this file or in `design.md` that turned out to be wrong.
