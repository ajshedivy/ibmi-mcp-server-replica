# Assay prototype

A spike that backs the guide "Assay: a universal agent language for SQL
databases". It is not part of the code mode handoff in `../code-mode/`, and it
is not product code. It shows that one script runtime with a small adapter per
engine can run the same script on three SQL engines.

## Run it

Node 22.17 or later. No database server and no network are needed after
`npm ci`.

```bash
npm ci
npm run demo        # prints 31 checks; writes demo-output.txt and sample-envelope.json
node probe.mjs      # the engine probes behind two of the findings below
node probe2.mjs     # run after probe.mjs: it reads the file that probe.mjs creates
```

The demo seeds the same rows (5 regions, 2,000 customers, 20,000 orders,
60,000 order lines) into SQLite (`node:sqlite`), DuckDB (`@duckdb/node-api`)
and PostgreSQL (`@electric-sql/pglite`, PostgreSQL in process).

## Files

| File | Holds |
| --- | --- |
| `adapter.d.ts` | What one database implements: the dialect card, `describe`, `execute`, `explain`, the catalog calls, the write path |
| `types/script.d.ts` | The globals a script sees |
| `adapters/` | The three adapters, and the shared rendering of portable SQL and wire values |
| `prelude.js` | The SDK inside the sandbox |
| `run.mjs` | The runtime: sandbox (QuickJS in WebAssembly), bridge, budgets, evidence, journal, propose and apply |
| `scripts/` | `revenue.ts` (one source), `cross.ts` (two sources joined in the workspace), `checks.ts` (the cases of the demo) |
| `demo.mjs` | The 31 checks |
| `demo-output.txt`, `sample-envelope.json` | Output of the last run |

## What the demo shows

- One script file runs unchanged on the three engines and returns the same
  result.
- `describe()` reports a misspelled column with the real names, and runs
  nothing.
- A write that a first-word check lets through is refused by each engine's
  read-only mode.
- A join across PostgreSQL and SQLite runs in the workspace: 9,876 rows go to
  the workspace and 65 rows enter the sandbox.
- `propose` reports a change and leaves the data alone. `apply` commits only
  with an approved token.
- A limit on the optimizer's estimate stops a statement before it runs.
- Types generated from the catalog make `tsc --strict` reject a wrong column.
- A resumed run sends no statement.

## What the probes found

- DuckDB opened with `access_mode=READ_ONLY` still wrote a file through
  `COPY ... TO`. It also needs `enable_external_access=false`.
- On PostgreSQL, `SET TRANSACTION READ WRITE` undoes `SET TRANSACTION READ
  ONLY` before the first query. The adapter runs each statement alone in its
  own transaction.

## What it does not show

- No database server over a network, no Db2 for i, no warehouse. PGlite has
  one session and no cursor.
- Not built: `cancel`, catalog search, samples and profiles, field notes,
  restricted columns, named tools, the MCP server, the Toolbox import.
- `propose` covers an `UPDATE` on a table with a single-column primary key. It
  needs `RETURNING` and finds the table by regular expression. `INSERT`,
  `DELETE` and the drift check were not exercised.
- No model is in the loop, so turns and tokens were not measured.
