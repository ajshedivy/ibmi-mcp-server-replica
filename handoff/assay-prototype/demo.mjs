// One run of every claim. Prints PASS/FAIL lines with the numbers behind them.
import { run } from "./run.mjs";
import { seed } from "./seed.mjs";
import { sqliteAdapter } from "./adapters/sqlite.mjs";
import { duckdbAdapter } from "./adapters/duckdb.mjs";
import { postgresAdapter } from "./adapters/postgres.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const runsDir = join(root, "runs"); mkdirSync(runsDir, { recursive: true });
const S = (name) => join(root, "scripts", name);
const say = (s = "") => console.log(s);
const check = (id, label, ok, detail = "") => say(`${ok ? "PASS" : "FAIL"} (${id}) ${label}${detail ? " :: " + detail : ""}`);
const J = (x) => JSON.stringify(x);
const same = (a, b) => J(a) === J(b);

const t0 = performance.now();
const db = await seed(join(root, "data"));
const A = { lite: await sqliteAdapter({ name: "lite", file: db.sqliteFile }), duck: await duckdbAdapter({ name: "duck", file: db.duckFile }), pg: await postgresAdapter({ name: "pg", db: db.pg }) };
say(`seeded ${J(db.counts)} into ${Object.values(A).map((a) => `${a.card.engine} ${a.card.version}`).join(", ")} in ${Math.round(performance.now() - t0)} ms`);
const go = async (file, opts = {}) => { const r = await run({ file: S(file), runsDir, quiet: true, ...opts }); await r.close(); return r; };
const one = (name) => ({ sources: { [name]: A[name] } });
const direct = async (a, text) => (await a.execute(text, [], { maxRows: 100 })).rows;

// ---------------------------------------------------------------- (a) one script, three engines
say("\n== (a) one script file, unmodified, on three engines");
const a = {}; const h = [];
for (const name of Object.keys(A)) {
  const r = await go("revenue.ts", { ...one(name), args: { year: 2025 } });
  a[name] = r;
  if (r.exit !== 0) { say(`  ${name}: exit ${r.exit} ${J(r.envelope.error)}`); continue; }
  h.push({ engine: name, statements: r.envelope.budget.statements.spent, elapsed_ms: r.envelope.run.elapsed_ms, rows_fetched: r.transfer.rows_fetched, bytes_fetched: r.transfer.bytes_fetched,
           envelope_bytes: Buffer.byteLength(J(r.envelope)), result_bytes: Buffer.byteLength(J(r.envelope.result)) });
  say(`  ${name}: exit ${r.exit}, ${r.envelope.result.byMonth.length} region-months, first ${J(r.envelope.result.byMonth[0])}, top ${J(r.envelope.result.top5[0])}`);
  say(`    sent: ${r.envelope.evidence[0].statement.slice(0, 150)}...`);
}
const results = Object.values(a).map((r) => r.envelope.result);
check("a", "the three results are identical", results.every((x) => x && same(x, results[0])), `byRegion ${J(results[0]?.byRegion)}`);
say(`  portable text of q1: ${a.pg.envelope.evidence[0].portable.slice(0, 170)}...`);

// What happens without the portable fragments
writeFileSync(S("_naive.ts"), `export const meta = { name: "naive", description: "the same question in one dialect" };
export default async function (args: { from: string; to: string }) {
  return await sql\`SELECT date_trunc('month', o.order_date) AS month, SUM(l.amount) AS revenue FROM order_lines l JOIN orders o ON o.id = l.order_id
    WHERE o.order_date >= \${args.from} AND o.order_date < \${args.to} GROUP BY 1 ORDER BY 1 LIMIT 1\`;
}\n`);
say("  the same question written in one dialect (date_trunc, plain SUM):");
const naive = {};
for (const name of Object.keys(A)) {
  const r = await go("_naive.ts", { ...one(name), args: { from: "2025-01-01", to: "2025-02-01" } });
  naive[name] = r.exit === 0 ? J(r.envelope.result[0]) : `${r.envelope.error.code}: ${r.envelope.error.message}`;
  say(`    ${name}: ${naive[name]}`);
}
check("a2", "finding: without fragments the three engines disagree", new Set(Object.values(naive)).size > 1);

// ---------------------------------------------------------------- (b) describe
say("\n== (b) describe() catches a misspelled column before anything runs");
for (const name of Object.keys(A)) {
  const r = await go("checks.ts", { ...one(name), args: { case: "typo" } });
  const e = r.envelope.error, ev = r.envelope.evidence[0];
  check("b", `${name}: UNKNOWN_COLUMN with the real columns, nothing executed`,
    r.exit === 3 && e.code === "UNKNOWN_COLUMN" && (e.candidates ?? []).some((c) => /order_date$/.test(c)) && r.envelope.budget.statements.spent === 0 && ev.kind === "describe",
    `exit ${r.exit}, sqlstate ${e.sqlstate ?? "none"}, position ${ev.error?.position ?? "none"}, candidates from ${ev.error?.candidates_from}: ${J(e.candidates)}, engine said: ${e.message}`);
}
say("  describe() of a valid statement (types before any row is read):");
for (const name of Object.keys(A)) {
  const r = await go("checks.ts", { ...one(name), args: { case: "describe" } });
  say(`    ${name}: ${r.envelope.result.map((c) => `${c.name}:${c.type}${c.scale !== undefined ? `(${c.scale})` : ""}[${c.nativeType}]`).join(", ")}`);
}

// ---------------------------------------------------------------- (c) hidden writes
say("\n== (c) writes that a keyword or prefix check would miss");
const W1 = "/* monthly report */ WITH k AS (SELECT 1 AS id) UPDATE order_lines SET quantity = 0 WHERE id IN (SELECT id FROM k)";
const W2 = "WITH gone AS (DELETE FROM order_lines WHERE id = 1 RETURNING id) SELECT COUNT(*) AS n FROM gone";
const allowFirstWord = (s) => /^\s*(SELECT|WITH|VALUES)\b/i.test(s);                            // "reads start with SELECT or WITH"
const denyFirstWord = (s) => !/^\s*(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE)\b/i.test(s);  // "writes start with a write verb"
say(`  statement 1: ${W1}`);
say(`    allow-list on the first word lets it through: ${allowFirstWord(W1)}; deny-list on the first word lets it through: ${denyFirstWord(W1)}`);
say(`  statement 2: ${W2}`);
say(`    allow-list on the first word lets it through: ${allowFirstWord(W2)}; deny-list on the first word lets it through: ${denyFirstWord(W2)}`);
const before = {}; for (const [name, ad] of Object.entries(A)) before[name] = J(await direct(ad, "SELECT COUNT(*) AS n, SUM(quantity) AS q FROM order_lines"));
for (const name of Object.keys(A)) {
  const r1 = await go("checks.ts", { ...one(name), args: { case: "hidden-write-1" } });
  check("c", `${name}: statement 1 refused by the engine's read-only ${A[name].card.features.readOnly}, inside parallel()`, r1.exit === 4 && r1.envelope.error.code === "READ_ONLY",
    `exit ${r1.exit}, ${r1.envelope.error?.code}${r1.envelope.error?.sqlstate ? " " + r1.envelope.error.sqlstate : ""}: ${r1.envelope.error?.message}`);
  const r2 = await go("checks.ts", { ...one(name), args: { case: "hidden-write-2" } });
  const refused = r2.exit === 4 && r2.envelope.error.code === "READ_ONLY", notSql = r2.exit === 3 && r2.envelope.error.code === "SYNTAX";
  check("c", `${name}: statement 2 ${refused ? "refused by the read-only " + A[name].card.features.readOnly : notSql ? "is not valid syntax on this engine" : "NOT refused"}`, refused || notSql,
    `exit ${r2.exit}, ${r2.envelope.error?.code}${r2.envelope.error?.sqlstate ? " " + r2.envelope.error.sqlstate : ""}: ${r2.envelope.error?.message}`);
}
let untouched = true; for (const [name, ad] of Object.entries(A)) untouched &&= before[name] === J(await direct(ad, "SELECT COUNT(*) AS n, SUM(quantity) AS q FROM order_lines"));
check("c", "the data is unchanged on all three engines", untouched, before.pg);

// ---------------------------------------------------------------- (d) join across two sources
say("\n== (d) a join across two sources through the workspace");
for (const via of ["host", "sandbox"]) {
  const r = await go("cross.ts", { sources: { pg: A.pg, lite: A.lite }, defaultSource: "pg", args: { year: 2025, via } });
  if (r.exit !== 0) { check("d", `via ${via}`, false, J(r.envelope.error)); continue; }
  const x = r.envelope.result, y = a.pg.envelope.result;
  check("d", `rows loaded via the ${via}: the result equals the single-engine answer of (a)`, same(x.byRegion, y.byRegion) && same(x.byMonth, y.byMonth) && same(x.top5, y.top5),
    `rows into the workspace ${r.transfer.rows_into_workspace}, rows into the sandbox ${r.transfer.rows_into_sandbox} (${r.transfer.bytes_into_sandbox} bytes), ` +
    `rows fetched from the sources ${r.transfer.rows_fetched} (${r.transfer.bytes_fetched} bytes), envelope ${Buffer.byteLength(J(r.envelope))} bytes, result ${Buffer.byteLength(J(r.envelope.result))} bytes, ${r.envelope.run.elapsed_ms} ms`);
  if (via === "host") say(`    evidence: ${r.envelope.evidence.map((e) => `${e.ref} ${e.kind} ${e.source} "${e.label}" rows=${e.rows}${e.into ? " -> local." + e.into : ""}`).join(" | ")}`);
}

{
  const r = await go("cross.ts", { sources: { pg: A.pg, lite: A.lite }, defaultSource: "pg", args: { year: 2025, via: "sandbox-default-limit" } });
  check("d", "rows cut at the default limit of 5000 are refused by local.table instead of giving a wrong join", r.exit !== 0 && /cut at the row limit/.test(r.envelope.error?.message ?? ""), `exit ${r.exit}, ${r.envelope.error?.code}: ${r.envelope.error?.message}`);
}

// ---------------------------------------------------------------- (e) propose and apply
say("\n== (e) propose, then apply with and without approval");
const Q = "SELECT COUNT(*) AS n, SUM(quantity) AS q FROM order_lines WHERE sku = 'SKU-0042'";
for (const name of Object.keys(A)) {
  const b0 = (await direct(A[name], Q))[0];
  const p = await go("checks.ts", { ...one(name), args: { case: "change" } });
  if (p.exit !== 0) { check("e", `${name}: propose`, false, J(p.envelope.error)); continue; }
  const ch = p.envelope.result.proposed; const b1 = (await direct(A[name], Q))[0];
  check("e", `${name}: propose reports the change and leaves the data alone`, ch.affected === b0.n && same(b0, b1) && ch.sample.before.length > 0 && ch.sample.after[0].quantity === ch.sample.before[0].quantity + 1,
    `affected ${ch.affected}, token ${ch.token}, before ${J(ch.sample.before[0])}, after ${J(ch.sample.after[0])}, sum(quantity) ${b0.q} -> ${b1.q}`);
  const no = await go("checks.ts", { ...one(name), args: { case: "change", apply: true } });
  const b2 = (await direct(A[name], Q))[0];
  check("e", `${name}: apply without approval fails`, no.exit === 7 && no.envelope.error.code === "APPROVAL_REQUIRED" && same(b0, b2), `exit ${no.exit}, ${no.envelope.error?.code}: ${no.envelope.error?.message}`);
  const yes = await go("checks.ts", { ...one(name), args: { case: "change", apply: true }, approve: [ch.token] });
  const b3 = (await direct(A[name], Q))[0];
  check("e", `${name}: apply with the approved token commits`, yes.exit === 0 && yes.envelope.result?.applied?.committed === true && Number(b3.q) === Number(b0.q) + ch.affected,
    yes.exit === 0 ? `committed ${yes.envelope.result.applied.affected} rows, sum(quantity) ${b0.q} -> ${b3.q}, changes ${J(yes.envelope.changes)}` : J(yes.envelope.error));
}
// The same proposal on a table that other tables reference
for (const name of Object.keys(A)) {
  writeFileSync(S("_parent.ts"), `export const meta = { name: "parent", description: "a change to a referenced table" };
export default async function () { return await propose(sql\`UPDATE orders SET status = \${"held"} WHERE id < \${4}\`); }\n`);
  const r = await go("_parent.ts", one(name));
  say(`    ${name}: propose UPDATE on orders (referenced by order_lines): ${r.exit === 0 ? `ok, affected ${r.envelope.result.affected}` : `${r.envelope.error.code}: ${r.envelope.error.message}`}`);
}

// ---------------------------------------------------------------- (f) explain and the estimate gate
say("\n== (f) explain() and a limit on estimated rows");
for (const name of Object.keys(A)) {
  const e = await go("checks.ts", { ...one(name), args: { case: "estimate" } });
  const est = e.envelope.result;
  const g = await go("checks.ts", { ...one(name), args: { case: "big-read" }, maxEstimatedRows: 1000 });
  if (A[name].card.features.rowEstimate)
    check("f", `${name}: estimate ${est} rows (actual 60000); maxEstimatedRows 1000 refuses the statement before it runs`, typeof est === "number" && g.exit === 6 && g.envelope.error.code === "ESTIMATE_EXCEEDED" && g.envelope.budget.statements.spent === 0,
      `exit ${g.exit}, ${g.envelope.error?.code}: ${g.envelope.error?.message}`);
  else check("f", `${name}: the engine has no row estimate, explain() returns null and the gate does not apply`, est === null && g.exit === 0, `exit ${g.exit}, rows read ${g.envelope.result}`);
}

// ---------------------------------------------------------------- (g) types from the catalog
say("\n== (g) types generated from the catalog");
const cat = {};
for (const name of Object.keys(A)) { const r = await go("checks.ts", { ...one(name), args: { case: "catalog" } }); cat[name] = r.envelope.result; }
const shape = (c) => J({ tables: c.tables.map((t) => [t.name, t.kind]), columns: c.columns.map((x) => [x.name, x.position, x.type, x.nullable, x.primaryKey]), keys: c.keys.map((k) => [k.kind, k.columns, k.references && [k.references.table, k.references.columns]]) });
check("g", "catalog rows have the same shape and the same portable content on the three engines", shape(cat.lite) === shape(cat.duck) && shape(cat.duck) === shape(cat.pg), shape(cat.pg));
say(`    what differs: schema names ${J(Object.fromEntries(Object.entries(cat).map(([k, v]) => [k, v.schemas[0].schema])))}, row estimates ${J(Object.fromEntries(Object.entries(cat).map(([k, v]) => [k, v.tables.find((t) => t.name === "orders").rows])))}, native types of orders.order_date ${J(Object.fromEntries(Object.entries(cat).map(([k, v]) => [k, v.columns.find((c) => c.name === "order_date").nativeType])))}`);
const TS = { integer: "number", decimal: "string", float: "number", text: "string", boolean: "boolean", date: "string", timestamp: "string", json: "unknown", bytes: "string", unknown: "unknown" };
let dts = "// Generated from catalog.columns() of the source \"pg\". One interface per table.\n";
for (const t of await A.pg.catalog.tables()) {
  const cols = await A.pg.catalog.columns(t.name);
  dts += `interface ${t.name.split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join("")}Row {\n${cols.map((c) => `  /** ${c.nativeType}${c.primaryKey ? ", primary key" : ""} */\n  ${c.name}: ${TS[c.type]}${c.nullable ? " | null" : ""};`).join("\n")}\n}\n`;
}
writeFileSync(join(root, "types", "tables.d.ts"), dts);
mkdirSync(join(root, "scripts-bad"), { recursive: true });
writeFileSync(join(root, "scripts-bad", "bad.ts"), `export const meta = { name: "bad", description: "reads a column that does not exist" } satisfies ScriptMeta;
export default async function () {
  const rows = await sql<OrdersRow>\`SELECT * FROM orders \${sql.limit(3)}\`;
  return rows.map((r) => r.order_dat);
}\n`);
const base = { compilerOptions: { target: "ES2022", module: "ES2022", moduleResolution: "bundler", strict: true, noEmit: true, skipLibCheck: false, lib: ["ES2023"], types: [] } };
writeFileSync(join(root, "tsconfig.json"), J({ ...base, include: ["types/*.d.ts", "scripts/*.ts"] }));
writeFileSync(join(root, "tsconfig.bad.json"), J({ ...base, include: ["types/*.d.ts", "scripts-bad/*.ts"] }));
const tsc = (project) => { try { execFileSync(join(root, "node_modules", ".bin", "tsc"), ["-p", project], { cwd: root, encoding: "utf8" }); return { ok: true, out: "" }; } catch (e) { return { ok: false, out: String(e.stdout).trim() }; } };
const good = tsc("tsconfig.json"), bad = tsc("tsconfig.bad.json");
check("g", "tsc --strict accepts the demo scripts against script.d.ts and the generated tables.d.ts", good.ok, good.out.split("\n").slice(0, 3).join(" / "));
check("g", "tsc --strict rejects a script that reads a column that does not exist", !bad.ok && /order_dat/.test(bad.out), bad.out.split("\n")[0]);

// ---------------------------------------------------------------- (h) measurements
say("\n== (h) script (a), per engine");
for (const m of h) say(`    ${m.engine}: ${m.statements} statements in one run, ${m.elapsed_ms} ms, ${m.rows_fetched} rows fetched (${m.bytes_fetched} bytes), envelope ${m.envelope_bytes} bytes, of which result ${m.result_bytes} bytes; as single statements: ${m.statements} round trips`);

// ---------------------------------------------------------------- resume across engines
say("\n== resume by content");
const again = await go("revenue.ts", { ...one("pg"), args: { year: 2025 }, resume: a.pg.envelope.run.id });
check("r", "pg: a resumed run sends nothing and returns the same result", again.envelope.budget.statements.spent === 0 && again.envelope.evidence.every((e) => e.cached) && same(again.envelope.result, a.pg.envelope.result),
  `statements sent ${again.envelope.budget.statements.spent}, cached ${again.envelope.evidence.filter((e) => e.cached).length}/${again.envelope.evidence.length}`);

writeFileSync(join(root, "sample-envelope.json"), JSON.stringify(a.pg.envelope, null, 2));
for (const ad of Object.values(A)) await ad.close();
await db.pg.close();
