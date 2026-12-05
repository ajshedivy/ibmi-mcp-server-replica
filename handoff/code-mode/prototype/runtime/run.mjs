// Spike of `ibmi run`: strip types, run the script in QuickJS-WASM, bridge calls to an executor,
// keep a journal, print the evidence envelope. The executor here is a fake; no IBM i is involved.
import { stripTypeScriptTypes } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getQuickJS } from "quickjs-emscripten";

process.removeAllListeners("warning");
const here = dirname(fileURLToPath(import.meta.url));
const EXIT = { ok: 0, general: 1, usage: 2, query: 3, security: 4, auth: 5, budget: 6 };

export async function run({ file, args = {}, systems = ["dev"], executor, runsDir, resume, budget = {}, concurrency = 4, quiet = false }) {
  const source = readFileSync(file, "utf8");
  const js = stripTypeScriptTypes(source);                       // erasable syntax only; line numbers survive
  const sha256 = createHash("sha256").update(source).digest("hex");
  const runId = "run_" + randomBytes(4).toString("hex");
  const runDir = join(runsDir, runId);
  mkdirSync(join(runDir, "artifacts"), { recursive: true });
  writeFileSync(join(runDir, "script.ts"), source);

  // Journal of the run we resume from: call key -> recorded answer.
  const cache = new Map();
  if (resume) for (const line of readFileSync(join(runsDir, resume, "journal.jsonl"), "utf8").split("\n").filter(Boolean)) {
    const e = JSON.parse(line); if (!e.error) cache.set(e.key, e);
  }

  const limits = { statements: budget.statements ?? 200, rows: budget.rows ?? 100000, seconds: budget.seconds ?? 120 };
  const spent = { statements: 0, rows: 0 };
  const t0 = performance.now();
  const meters = () => ({ statements: { total: limits.statements, spent: spent.statements }, rows: { total: limits.rows, spent: spent.rows },
                          seconds: { total: limits.seconds, spent: +((performance.now() - t0) / 1000).toFixed(3) } });
  const evidence = [], artifacts = [], warnings = [], seen = new Map();
  const progress = (m) => quiet || process.stderr.write(m + "\n");
  const shown = new Set();
  const group = (p) => { if (p && !shown.has(p)) { shown.add(p); progress(`▸ ${p}`); } };
  let active = 0; const waiting = [];
  const slot = async () => { if (active >= concurrency) await new Promise((r) => waiting.push(r)); active++; };
  const free = () => { active--; waiting.shift()?.(); };

  async function call(c) {
    const ref = "q" + (evidence.length + 1);
    const label = c.options.label ?? c.name ?? c.statement.slice(0, 40);
    const ev = { ref, phase: c.options.phase ?? null, label, kind: c.kind, system: c.system, tool: c.name, statement: c.statement, params: c.params };
    evidence.push(ev);
    const base = createHash("sha256").update(JSON.stringify([c.system, c.kind, c.name, c.statement, c.params, c.options.limit])).digest("hex").slice(0, 16);
    const n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
    const key = `${base}:${n}`;
    const hit = cache.get(key);
    if (hit) {
      Object.assign(ev, { statement: hit.statement, rows: hit.rows.length, truncated: hit.truncated, elapsed_ms: 0, cached: true, ran_at: hit.ran_at });
      appendFileSync(join(runDir, "journal.jsonl"), JSON.stringify({ ...hit, ref }) + "\n");
      return { ref, label, columns: hit.columns, rows: hit.rows, truncated: hit.truncated, system: c.system, elapsedMs: 0, cached: true };
    }
    if (spent.statements >= limits.statements) {
      Object.assign(ev, { error: { code: "BUDGET_EXCEEDED", message: `statement budget of ${limits.statements} is spent` } });
      return { error: { ...ev.error, ref } };
    }
    spent.statements++;
    await slot();
    const t = performance.now();
    try {
      const r = await executor(c);                               // read-only validation and the Mapepire call live behind this
      const elapsed = Math.round(performance.now() - t);
      spent.rows += r.rows.length;
      Object.assign(ev, { statement: r.statement, rows: r.rows.length, truncated: r.truncated, elapsed_ms: elapsed, cached: false });
      appendFileSync(join(runDir, "journal.jsonl"), JSON.stringify({ key, ref, ...c, statement: r.statement, columns: r.columns, rows: r.rows, truncated: r.truncated, ran_at: r.ran_at }) + "\n");
      group(ev.phase); progress(`  ${ref} · ${label} · ${r.rows.length} rows · ${elapsed} ms`);
      return { ref, label, columns: r.columns, rows: r.rows, truncated: r.truncated, system: c.system, elapsedMs: elapsed, cached: false };
    } catch (e) {
      Object.assign(ev, { elapsed_ms: Math.round(performance.now() - t), error: { code: e.code ?? "QUERY_FAILED", message: e.message } });
      appendFileSync(join(runDir, "journal.jsonl"), JSON.stringify({ key, ref, error: ev.error }) + "\n");
      warnings.push(`${ref} (${label}) failed: ${ev.error.code}`);
      group(ev.phase); progress(`  ${ref} · ${label} · failed ${ev.error.code} · ${ev.elapsed_ms} ms`);
      return { error: { ...ev.error, ref } };
    } finally { free(); }
  }

  const QuickJS = await getQuickJS();
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(64 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  let turnDeadline = Infinity;
  runtime.setInterruptHandler(() => Date.now() > turnDeadline);   // CPU guard for one synchronous stretch of script
  const vm = runtime.newContext();
  const enter = (fn) => { turnDeadline = Date.now() + 2000; try { return fn(); } finally { turnDeadline = Infinity; } };
  const pump = () => enter(() => { const r = runtime.executePendingJobs(); if (r.error) r.error.dispose(); });

  vm.newFunction("__host", (opH, jsonH) => {
    const op = vm.getString(opH), payload = JSON.parse(vm.getString(jsonH));
    const d = vm.newPromise();
    const work = op === "call" ? call(payload) : (async () => {
      const path = join(runDir, "artifacts", payload.name + ".ndjson");
      writeFileSync(path, payload.rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const a = { artifact: payload.name, path, rows: payload.rows.length, columns: Object.keys(payload.rows[0] ?? {}) };
      artifacts.push(a); return a;
    })();
    work.then((out) => { const h = vm.newString(JSON.stringify(out)); d.resolve(h); h.dispose(); pump(); });
    return d.handle;
  }).consume((h) => vm.setProp(vm.global, "__host", h));
  vm.newFunction("__hostSync", (opH, argH) => {
    const op = vm.getString(opH), arg = vm.getString(argH);
    if (op === "info") return vm.newString(JSON.stringify({ systems }));
    if (op === "budget") return vm.newString(JSON.stringify(meters()));
    if (op === "phase") group(arg); else if (op === "log") progress(`  ${arg}`);
    return vm.undefined;
  }).consume((h) => vm.setProp(vm.global, "__hostSync", h));

  const fail = (code, exit, err, extra = {}) => ({ exit, envelope: { ok: false, script: { name: meta?.name ?? null, sha256, path: join(runDir, "script.ts") },
    run: { id: runId, elapsed_ms: Math.round(performance.now() - t0), resumedFrom: resume ?? null },
    error: { code, message: err.message, ...extra }, evidence, artifacts, warnings, budget: meters() } });

  let meta;
  try {
    enter(() => vm.unwrapResult(vm.evalCode(readFileSync(join(here, "prelude.js"), "utf8"), "prelude.js")).dispose());
    const mod = enter(() => vm.unwrapResult(vm.evalCode(js, "script.ts", { type: "module" })));
    meta = vm.getProp(mod, "meta").consume((h) => vm.dump(h));
    const main = vm.getProp(mod, "default");
    const argH = vm.unwrapResult(vm.evalCode(`(${JSON.stringify(args)})`));
    const promise = enter(() => vm.unwrapResult(vm.callFunction(main, vm.undefined, argH)));
    const settled = vm.resolvePromise(promise);
    pump();
    const timer = new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(`time budget of ${limits.seconds} s is spent`), { budget: true })), limits.seconds * 1000).unref());
    const resultH = vm.unwrapResult(await Promise.race([settled, timer]));
    const result = vm.dump(resultH);
    return { exit: EXIT.ok, envelope: { ok: true, script: { name: meta.name, sha256, path: join(runDir, "script.ts") },
      run: { id: runId, elapsed_ms: Math.round(performance.now() - t0), resumedFrom: resume ?? null },
      result, evidence, artifacts, warnings, budget: meters() } };
  } catch (e) {
    const cause = e.cause ?? e;                                    // unwrapResult wraps the sandbox error
    const name = cause.name, message = cause.message ?? String(e);
    const line = /script\.ts:(\d+)/.exec(cause.stack ?? "")?.[1];
    const at = line ? { at: { line: Number(line) } } : {};
    if (e.budget || name === "BudgetError") return fail("BUDGET_EXCEEDED", EXIT.budget, { message }, at);
    if (name === "InternalError" && /interrupted/.test(message)) return fail("SCRIPT_CPU_LIMIT", EXIT.general, { message: "the script ran 2 s without awaiting a call" }, at);
    if (name === "CallError") { const last = [...evidence].reverse().find((x) => x.error); const sec = last?.error.code === "SECURITY_VIOLATION";
      return fail(sec ? "SECURITY_VIOLATION" : "QUERY_FAILED", sec ? EXIT.security : EXIT.query, { message }, { ...at, ref: last?.ref }); }
    if (name === "ColumnError") return fail("SCRIPT_UNKNOWN_COLUMN", EXIT.general, { message }, at);
    return fail(name === "SyntaxError" ? "SCRIPT_SYNTAX" : "SCRIPT_ERROR", name === "SyntaxError" ? EXIT.usage : EXIT.general, { message: `${name}: ${message}` }, at);
  }
}
