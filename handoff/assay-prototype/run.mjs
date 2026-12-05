// Spike of the Assay runtime: strip types, run the script in QuickJS-WASM, bridge its calls to
// database adapters, keep a journal, print the evidence envelope. Engine-specific code is in adapters/.
import { stripTypeScriptTypes } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getQuickJS } from "quickjs-emscripten";
import { render, AssayError, inferUnknown } from "./adapters/common.mjs";
import { duckdbAdapter } from "./adapters/duckdb.mjs";

process.removeAllListeners("warning");
const here = dirname(fileURLToPath(import.meta.url));
export const EXIT = { ok: 0, general: 1, usage: 2, query: 3, refused: 4, auth: 5, budget: 6, approval: 7 };
const sha = (x) => createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");
const bytes = (x) => Buffer.byteLength(JSON.stringify(x));

export async function run({ file, args = {}, sources, defaultSource, runsDir, resume, budget = {}, approve = [], maxEstimatedRows, defaultLimit = 5000, concurrency = 4, quiet = false }) {
  const source = readFileSync(file, "utf8");
  const js = stripTypeScriptTypes(source);                       // erasable syntax only; line numbers survive
  const sha256 = sha(source);
  const runId = "run_" + randomBytes(4).toString("hex");
  const runDir = join(runsDir, runId);
  mkdirSync(join(runDir, "artifacts"), { recursive: true });
  writeFileSync(join(runDir, "script.ts"), source);
  defaultSource ??= Object.keys(sources)[0];

  const cache = new Map();
  if (resume) for (const line of readFileSync(join(runsDir, resume, "journal.jsonl"), "utf8").split("\n").filter(Boolean)) {
    const e = JSON.parse(line); if (!e.error) cache.set(e.key, e);
  }
  const journal = (e) => appendFileSync(join(runDir, "journal.jsonl"), JSON.stringify(e) + "\n");

  const limits = { statements: budget.statements ?? 200, rows: budget.rows ?? 200000, seconds: budget.seconds ?? 120 };
  const spent = { statements: 0, rows: 0 };
  const transfer = { rows_fetched: 0, bytes_fetched: 0, rows_into_sandbox: 0, bytes_into_sandbox: 0, rows_into_workspace: 0 };
  const t0 = performance.now();
  const meters = () => ({ statements: { total: limits.statements, spent: spent.statements }, rows: { total: limits.rows, spent: spent.rows },
                          seconds: { total: limits.seconds, spent: +((performance.now() - t0) / 1000).toFixed(3) } });
  const evidence = [], artifacts = [], warnings = [], changes = [], seen = new Map(), pending = new Map();
  const progress = (m) => quiet || process.stderr.write(m + "\n");
  const shown = new Set();
  const group = (p) => { if (p && !shown.has(p)) { shown.add(p); progress(`▸ ${p}`); } };
  let active = 0; const waiting = [];
  const slot = async () => { if (active >= concurrency) await new Promise((r) => waiting.push(r)); active++; };
  const free = () => { active--; waiting.shift()?.(); };

  // The workspace: an in-memory DuckDB that lives as long as the run.
  let workspace;
  const adapterOf = async (name) => {
    if (name === "local") return workspace ??= duckdbAdapter({ name: "local", mode: "workspace" });   // the promise is kept, so two calls in flight get the same workspace
    const a = sources[name]; if (!a) throw new AssayError({ code: "OTHER", message: `source ${name} is not configured` }); return a;
  };
  const catalogs = new Map();
  /** The real names, for an error the engine reported without them. */
  async function candidates(adapter, code, text) {
    try {
      let tables = catalogs.get(adapter.name); if (!tables) catalogs.set(adapter.name, tables = await adapter.catalog.tables());
      if (code === "UNKNOWN_TABLE") return tables.map((t) => t.name);
      const used = tables.filter((t) => new RegExp(`\\b${t.name}\\b`, "i").test(text));
      const cols = []; for (const t of used) for (const c of await adapter.catalog.columns(t.name)) cols.push(`${t.name}.${c.name}`);
      return cols;
    } catch { return undefined; }
  }

  async function proposeChange(adapter, r, sampleSize = 3) {
    const m = /^(UPDATE|DELETE\s+FROM|INSERT\s+INTO)\s+([A-Za-z_][\w.]*)/i.exec(r.text);
    if (!m) throw new AssayError({ code: "OTHER", message: "propose: only a single UPDATE, DELETE or INSERT statement" });
    const verb = m[1].split(/\s+/)[0].toUpperCase(), table = m[2];
    if (!adapter.card.features.returning) throw new AssayError({ code: "OTHER", message: `propose: ${adapter.card.engine} has no RETURNING` });
    const text = /\bRETURNING\b/i.test(r.text) ? r.text : r.text + " RETURNING *";
    const res = await adapter.transaction((tx) => tx.execute(text, r.params), { commit: false });   // rolled back
    const pk = (await adapter.catalog.keys(table)).find((k) => k.kind === "primary")?.columns ?? [];
    const sample = res.rows.slice(0, sampleSize);
    let before = [];
    if (verb === "DELETE") before = sample;
    else if (verb === "UPDATE" && pk.length === 1 && sample.length) {     // the transaction is rolled back, so the read path shows the rows as they are
      const parts = [`SELECT * FROM ${table} WHERE ${pk[0]} IN (`]; sample.forEach((row, i) => { if (i) parts.push(", "); parts.push({ p: row[pk[0]] }); }); parts.push(`) ORDER BY ${pk[0]}`);
      const q = render(adapter, parts);
      before = (await adapter.execute(q.text, q.params, { maxRows: sampleSize })).rows;
    }
    const after = verb === "DELETE" ? [] : [...sample].sort((a, b) => pk.length === 1 ? (a[pk[0]] > b[pk[0]] ? 1 : -1) : 0);
    const affected = res.rows.length;
    const token = "chg_" + sha([adapter.name, r.canonical, r.params, affected]).slice(0, 12);
    const change = { token, source: adapter.name, verb, table, statement: r.text, params: r.params, affected, sample: { before, after }, approved: approve.includes(token) };
    pending.set(token, { adapter, text, params: r.params, affected });
    changes.push({ token, source: adapter.name, verb, table, affected, applied: false });
    return change;
  }

  async function call(c) {
    const ref = "q" + (evidence.length + 1);
    let adapter, r;
    const ev = { ref, phase: c.options.phase ?? null, label: c.options.label ?? "", kind: c.kind, source: c.source };
    evidence.push(ev);
    const failed = async (e, t) => {
      const err = e instanceof AssayError ? { code: e.code, message: e.message, ...(e.sqlstate ? { sqlstate: e.sqlstate } : {}), ...(e.position ? { position: e.position } : {}), ...(e.candidates ? { candidates: e.candidates } : {}) }
        : { code: e.code ?? "OTHER", message: e.message };
      if ((err.code === "UNKNOWN_COLUMN" || err.code === "UNKNOWN_TABLE") && adapter && r) {
        const fromCatalog = await candidates(adapter, err.code, r.text);
        if (fromCatalog?.length) { err.candidates_from = err.candidates ? "engine+catalog" : "catalog"; err.candidates = [...new Set([...(err.candidates ?? []), ...fromCatalog])]; }
        else if (err.candidates) err.candidates_from = "engine";
      }
      Object.assign(ev, { ...(t !== undefined ? { elapsed_ms: Math.round(performance.now() - t) } : {}), error: err });
      journal({ ref, error: err });
      warnings.push(`${ref} (${ev.label}) failed: ${err.code}`);
      group(ev.phase); progress(`  ${ref} · ${ev.label} · failed ${err.code}`);
      return { error: { ...err, ref } };
    };
    try {
      adapter = await adapterOf(c.source);
      if (c.parts) { r = render(adapter, c.parts); Object.assign(ev, { statement: r.text, ...(r.canonical !== r.text ? { portable: r.canonical } : {}), params: r.params }); }
      if (c.kind === "catalog") ev.statement = `catalog.${c.name}(${c.params.map((p) => JSON.stringify(p)).join(", ")})`;
      ev.label ||= c.kind === "catalog" ? ev.statement : c.kind === "apply" ? `apply ${c.token}` : c.kind === "load-rows" ? `local.table ${c.into}` : (r?.text ?? "").slice(0, 48);
    } catch (e) { return failed(e); }

    // describe, explain: nothing runs, nothing is cached, no budget is spent
    if (c.kind === "describe" || c.kind === "explain") {
      const t = performance.now();
      try {
        const out = c.kind === "describe" ? { columns: await adapter.describe(r.text) } : { explain: await adapter.explain(r.text, r.params) };
        Object.assign(ev, { elapsed_ms: Math.round(performance.now() - t), ...(c.kind === "explain" ? { estimated_rows: out.explain.estimatedRows } : { columns: out.columns.length }) });
        return out;
      } catch (e) { return failed(e, t); }
    }
    if (c.kind === "propose" || c.kind === "apply") {
      const t = performance.now();
      try {
        if (c.kind === "propose") {
          const change = await proposeChange(adapter, r);
          Object.assign(ev, { elapsed_ms: Math.round(performance.now() - t), affected: change.affected, token: change.token, committed: false });
          group(ev.phase); progress(`  ${ref} · propose ${change.verb} ${change.table} · ${change.affected} rows · rolled back · ${change.token}`);
          return { change };
        }
        const p = pending.get(c.token);
        if (!p) throw new AssayError({ code: "OTHER", message: `apply: no change ${c.token} was proposed in this run` });
        if (!approve.includes(c.token)) throw Object.assign(new AssayError({ code: "APPROVAL_REQUIRED", message: `change ${c.token} is not approved: start the run with approval of this token` }));
        const res = await p.adapter.transaction(async (tx) => {
          const out = await tx.execute(p.text, p.params);
          if (out.rows.length !== p.affected) throw new AssayError({ code: "CHANGE_DRIFTED", message: `the change touched ${out.rows.length} rows, ${p.affected} were proposed; rolled back` });
          return out;
        }, { commit: true });
        changes.find((x) => x.token === c.token).applied = true;
        Object.assign(ev, { statement: p.text, params: p.params, elapsed_ms: Math.round(performance.now() - t), affected: res.rows.length, token: c.token, committed: true });
        group(ev.phase); progress(`  ${ref} · apply ${c.token} · ${res.rows.length} rows · committed`);
        return { applied: { token: c.token, affected: res.rows.length, committed: true } };
      } catch (e) { return failed(e, t); }
    }
    if (c.kind === "load-rows") {
      const t = performance.now();
      try {
        const columns = c.columns ?? inferUnknown(Object.keys(c.rows[0] ?? {}).map((name) => ({ name, type: "unknown", nativeType: null })), c.rows);
        const loaded = await adapter.loadTable(c.into, c.rows, columns);
        transfer.rows_into_workspace += c.rows.length;
        Object.assign(ev, { into: c.into, rows: c.rows.length, elapsed_ms: Math.round(performance.now() - t), via: "sandbox" });
        return { loaded };
      } catch (e) { return failed(e, t); }
    }

    // sql, catalog, load: these run on a source and are journaled
    const limit = c.kind === "load" ? Infinity : c.options.limit ?? defaultLimit;
    const base = sha([c.source, c.kind, c.name ?? null, r?.canonical ?? null, r?.params ?? c.params, c.options.limit ?? null, c.into ?? null]).slice(0, 16);
    const n = (seen.get(base) ?? 0) + 1; seen.set(base, n);
    const key = `${base}:${n}`;
    const hit = cache.get(key);
    const reply = (res, elapsed, cached) => {
      if (c.kind === "load") return { loaded: { table: c.into, rows: res.rows.length, columns: res.columns.map((x) => x.name) } };
      transfer.rows_into_sandbox += res.rows.length; transfer.bytes_into_sandbox += bytes(res.rows);
      return { ref, label: ev.label, columns: res.columns, rows: res.rows, truncated: res.truncated, source: c.source, elapsedMs: elapsed, cached };
    };
    if (hit && c.kind !== "load") {
      Object.assign(ev, { rows: hit.rows.length, truncated: hit.truncated, elapsed_ms: 0, cached: true, ran_at: hit.ran_at });
      journal({ ...hit, ref });
      return reply(hit, 0, true);
    }
    if (c.source !== "local") {
      if (spent.statements >= limits.statements) { Object.assign(ev, { error: { code: "BUDGET_EXCEEDED", message: `statement budget of ${limits.statements} is spent` } }); return { error: { ...ev.error, ref } }; }
      if (maxEstimatedRows !== undefined && c.kind !== "catalog" && adapter.card.features.rowEstimate) {
        try {
          const est = (await adapter.explain(r.text, r.params)).estimatedRows;
          ev.estimated_rows = est;
          if (est !== null && est > maxEstimatedRows) {
            Object.assign(ev, { error: { code: "ESTIMATE_EXCEEDED", message: `the optimizer expects ${est} rows; this run allows ${maxEstimatedRows}. The statement was not run` } });
            return { error: { ...ev.error, ref } };
          }
        } catch (e) { return failed(e); }
      }
      spent.statements++;
    }
    await slot();
    const t = performance.now();
    try {
      let res;
      if (c.kind === "catalog") {
        const rows = await adapter.catalog[c.name](...c.params);
        res = { rows, columns: inferUnknown(Object.keys(rows[0] ?? {}).map((name) => ({ name, type: "unknown", nativeType: null })), rows), truncated: false };
      } else res = await adapter.execute(r.text, r.params, { maxRows: limit });
      const elapsed = Math.round(performance.now() - t);
      if (c.source !== "local") { spent.rows += res.rows.length; transfer.rows_fetched += res.rows.length; transfer.bytes_fetched += bytes(res.rows); }
      if (spent.rows > limits.rows) { Object.assign(ev, { error: { code: "BUDGET_EXCEEDED", message: `row budget of ${limits.rows} is spent` } }); return { error: { ...ev.error, ref } }; }
      const ran_at = new Date().toISOString();
      Object.assign(ev, { rows: res.rows.length, truncated: res.truncated, elapsed_ms: elapsed, cached: false, ran_at });
      if (c.kind === "load") {
        await (await adapterOf("local")).loadTable(c.into, res.rows, res.columns);
        transfer.rows_into_workspace += res.rows.length;
        Object.assign(ev, { into: c.into, via: "host" });
      } else journal({ key, ref, kind: c.kind, source: c.source, statement: ev.statement, params: ev.params, columns: res.columns, rows: res.rows, truncated: res.truncated, ran_at });
      group(ev.phase); progress(`  ${ref} · ${c.source} · ${ev.label} · ${res.rows.length} rows${c.kind === "load" ? ` -> local.${c.into}` : ""} · ${elapsed} ms`);
      return reply(res, elapsed, false);
    } catch (e) { return failed(e, t); } finally { free(); }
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
      if (!/^[A-Za-z0-9_-]+$/.test(payload.name)) throw new Error("save: plain file names only");
      const path = join(runDir, "artifacts", payload.name + ".ndjson");
      writeFileSync(path, payload.rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
      const a = { artifact: payload.name, path, rows: payload.rows.length, columns: Object.keys(payload.rows[0] ?? {}) };
      artifacts.push(a); return a;
    })();
    work.catch((e) => ({ error: { code: "OTHER", message: e.message } })).then((out) => { const h = vm.newString(JSON.stringify(out)); d.resolve(h); h.dispose(); pump(); });
    return d.handle;
  }).consume((h) => vm.setProp(vm.global, "__host", h));
  vm.newFunction("__hostSync", (opH, argH) => {
    const op = vm.getString(opH), arg = vm.getString(argH);
    if (op === "info") return vm.newString(JSON.stringify({ defaultSource, sources: Object.values(sources).map((a) => ({ name: a.name, card: a.card })) }));
    if (op === "budget") return vm.newString(JSON.stringify(meters()));
    if (op === "phase") group(arg); else if (op === "log") progress(`  ${arg}`);
    return vm.undefined;
  }).consume((h) => vm.setProp(vm.global, "__hostSync", h));

  let meta;
  const finish = (body, exit) => {
    const envelope = { ok: exit === EXIT.ok, script: { name: meta?.name ?? null, sha256, path: join(runDir, "script.ts") },
      run: { id: runId, elapsed_ms: Math.round(performance.now() - t0), resumed_from: resume ?? null }, ...body,
      evidence, changes, artifacts, warnings, budget: meters() };
    writeFileSync(join(runDir, "result.json"), JSON.stringify(envelope));
    return { exit, envelope, transfer, close: async () => { await (await workspace)?.close(); } };
  };
  const fail = (code, exit, message, extra = {}) => finish({ error: { code, message, ...extra } }, exit);

  try {
    enter(() => vm.unwrapResult(vm.evalCode(readFileSync(join(here, "prelude.js"), "utf8"), "prelude.js")).dispose());
    const mod = enter(() => vm.unwrapResult(vm.evalCode(js, "script.ts", { type: "module" })));
    meta = vm.getProp(mod, "meta").consume((h) => vm.dump(h));
    const main = vm.getProp(mod, "default");
    const argH = vm.unwrapResult(vm.evalCode(`JSON.parse(${JSON.stringify(JSON.stringify(args))})`));
    const promise = enter(() => vm.unwrapResult(vm.callFunction(main, vm.undefined, argH)));
    const settled = vm.resolvePromise(promise);
    pump();
    const timer = new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error(`time budget of ${limits.seconds} s is spent`), { budget: true })), limits.seconds * 1000).unref());
    const resultH = vm.unwrapResult(await Promise.race([settled, timer]));
    return finish({ result: vm.dump(resultH) }, EXIT.ok);
  } catch (e) {
    const cause = e.cause ?? e;                                    // unwrapResult wraps the sandbox error
    const name = cause.name, message = cause.message ?? String(e);
    const line = /script\.ts:(\d+)/.exec(cause.stack ?? "")?.[1];
    const at = line ? { at: { line: Number(line) } } : {};
    const last = [...evidence].reverse().find((x) => x.error);
    if (e.budget || name === "BudgetError") return fail(last?.error.code === "ESTIMATE_EXCEEDED" ? "ESTIMATE_EXCEEDED" : "BUDGET_EXCEEDED", EXIT.budget, message, { ...at, ...(last ? { ref: last.ref } : {}) });
    if (name === "InternalError" && /interrupted/.test(message)) return fail("SCRIPT_CPU_LIMIT", EXIT.general, "the script ran 2 s without awaiting a call", at);
    if (name === "CallError") {
      const code = last?.error.code ?? "QUERY_FAILED";
      const exit = code === "READ_ONLY" ? EXIT.refused : code === "APPROVAL_REQUIRED" || code === "CHANGE_DRIFTED" ? EXIT.approval : EXIT.query;
      return fail(code, exit, message, { ...at, ref: last?.ref, ...(last?.error.sqlstate ? { sqlstate: last.error.sqlstate } : {}), ...(last?.error.candidates ? { candidates: last.error.candidates } : {}) });
    }
    if (name === "ColumnError") return fail("SCRIPT_UNKNOWN_COLUMN", EXIT.general, message, at);
    return fail(name === "SyntaxError" ? "SCRIPT_SYNTAX" : "SCRIPT_ERROR", name === "SyntaxError" ? EXIT.usage : EXIT.general, `${name}: ${message}`, at);
  }
}
