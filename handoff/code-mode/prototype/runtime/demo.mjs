import { run } from "./run.mjs";
import { fakeExecutor, calls } from "./fake-ibmi.mjs";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const runsDir = join(root, "runs"); rmSync(runsDir, { recursive: true, force: true }); mkdirSync(runsDir, { recursive: true });
const tmp = join(root, "scripts", "_t.ts");
const quick = (body, opts = {}) => { writeFileSync(tmp, `export const meta = { name: "t", description: "t" };\nexport default async function (args) {\n${body}\n}\n`); return run({ file: tmp, executor: fakeExecutor({ delay: 20 }), runsDir, quiet: true, ...opts }); };
const show = (title, r, pick = (e) => e) => console.log(`\n=== ${title} (exit ${r.exit})\n` + JSON.stringify(pick(r.envelope), null, 1));

// 1. The example script, first run
const first = await run({ file: join(root, "scripts/slow-system.ts"), args: { top: 3 }, executor: fakeExecutor(), runsDir });
writeFileSync(join(root, "out-slow-system.json"), JSON.stringify(first.envelope, null, 2));
show("slow-system", first, (e) => ({ ok: e.ok, run: e.run, result: e.result, evidence: e.evidence.map((x) => `${x.ref} ${x.phase} ${x.label} rows=${x.rows ?? "-"} ${x.elapsed_ms}ms${x.error ? " ERROR " + x.error.code : ""}`), budget: e.budget }));

// 2. Resume: no statement reaches the executor
const before = calls.length;
const again = await run({ file: join(root, "scripts/slow-system.ts"), args: { top: 3 }, executor: fakeExecutor(), runsDir, resume: first.envelope.run.id, quiet: true });
console.log(`\n=== resume: live calls ${calls.length - before}, cached ${again.envelope.evidence.filter((e) => e.cached).length}/${again.envelope.evidence.length}, same result ${JSON.stringify(again.envelope.result).replace(/q\d+/g, "") === JSON.stringify(first.envelope.result).replace(/q\d+/g, "")}, elapsed ${again.envelope.run.elapsed_ms} ms`);

// 3. Many systems
const ptf = await run({ file: join(root, "scripts/compare-ptf.ts"), systems: ["dev", "prod"], executor: fakeExecutor(), runsDir, quiet: true });
show("compare-ptf-groups", ptf, (e) => ({ result: e.result, evidence: e.evidence.map((x) => `${x.ref} ${x.system} ${x.label}`) }));

// 4. Guards
const err = (e) => ({ error: e.error, evidence: e.evidence.length });
show("unknown column", await quick(`const [r] = await tools.system_status(); return r.CPU_PERCENT;`), err);
show("Date.now", await quick(`return Date.now();`), err);
show("busy loop", await quick(`while (true) {}`), err);
show("write statement", await quick(`const r = await parallel([() => sql\`DELETE FROM ORDLIB.ORDHDR WHERE ORDNO = \${args.n}\`]); return r;`, { args: { n: 7 } }), (e) => ({ result: e.result, evidence: e.evidence }));
show("write statement, not caught", await quick(`return await sql\`DROP TABLE ORDLIB.ORDHDR\`;`), err);
show("budget", await quick(`const out = []; for (let i = 0; i < 10; i++) out.push((await sql\`VALUES \${i}\`).length); return out;`, { budget: { statements: 3 } }), (e) => ({ error: e.error, budget: e.budget, evidence: e.evidence.length }));
show("params and identifiers", await quick(`const t = sql.id("QSYS2", "SYSTABLES"); const r = await sql\`SELECT TABLE_NAME FROM \${t} WHERE TABLE_SCHEMA = \${args.lib} AND TABLE_TYPE IN \${["T", "P"]}\`; return r.ref;`, { args: { lib: "ORDLIB" } }), (e) => e.evidence[0]);
show("bad identifier", await quick(`return await sql\`SELECT * FROM \${sql.id("X; DROP TABLE Y")}\`;`), err);
show("memory", await quick(`const a = []; while (true) a.push(new Array(1e5).fill("x".repeat(100)));`), err);
show("no host access", await quick(`return [typeof process, typeof require, typeof fetch, typeof __host, typeof globalThis.__hostSync];`), (e) => e.result);
rmSync(tmp);
