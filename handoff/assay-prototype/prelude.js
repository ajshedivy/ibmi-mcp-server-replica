// Runs inside the sandbox before the script. The only door to the host is __host(op, json).
(() => {
  const host = globalThis.__host, hostSync = globalThis.__hostSync;
  delete globalThis.__host; delete globalThis.__hostSync;

  class CallError extends Error { constructor(e) { super(e.message); this.name = "CallError"; Object.assign(this, e); } }
  class BudgetError extends Error { constructor(e) { super(e.message); this.name = "BudgetError"; this.code = e.code; } }
  class ColumnError extends Error { constructor(m) { super(m); this.name = "ColumnError"; } }
  const STOP = new Set(["READ_ONLY", "APPROVAL_REQUIRED", "CHANGE_DRIFTED"]);        // a refusal is never data
  const BUDGET = new Set(["BUDGET_EXCEEDED", "ESTIMATE_EXCEEDED"]);
  const PASS = new Set(["toJSON", "then", "constructor", "valueOf", "toString"]);

  const strictRow = (row, meta) => new Proxy(row, {
    get(t, k) {
      if (typeof k !== "string" || k in t || PASS.has(k)) return t[k];
      throw new ColumnError(`no column ${k} in ${meta.ref} (${meta.label}). Columns: ${meta.columns.map((c) => c.name).join(", ")}`);
    },
  });
  const toRows = (r) => {
    const rows = r.rows.map((row) => strictRow(row, r));
    for (const k of ["ref", "columns", "truncated", "source", "elapsedMs", "cached"])
      Object.defineProperty(rows, k, { value: r[k], enumerable: false });
    return rows;
  };

  let phaseNow = null;
  const send = (call, options = {}) => host("call", JSON.stringify({ ...call, options: { phase: phaseNow, ...options } })).then((json) => {
    const r = JSON.parse(json);
    if (r.error) throw BUDGET.has(r.error.code) ? new BudgetError(r.error) : new CallError(r.error);
    return r;
  });
  const isQuery = (v) => v !== null && typeof v === "object" && Array.isArray(v.__parts);
  const query = (call, options = {}) => {
    let sent;
    return {
      __parts: call.parts, __source: call.source,
      opts: (o) => query(call, { ...options, ...o }),
      /** Column names and types. Nothing runs. */
      describe: () => send({ ...call, kind: "describe" }, options).then((r) => r.columns),
      /** The optimizer's estimate. Nothing runs. */
      explain: () => send({ ...call, kind: "explain" }, options).then((r) => r.explain),
      then(ok, fail) { sent ??= send(call, options).then(toRows); return sent.then(ok, fail); },
    };
  };

  const frag = (f, ...args) => ({ __frag: { f, args } });
  const toParts = (expr, what) => {
    if (isQuery(expr)) return expr.__parts;
    if (expr && expr.__frag) return [expr.__frag];
    throw new TypeError(`${what}: pass sql\`...\` or sql.id(...), not ${typeof expr}`);
  };
  const makeSql = (source) => {
    const sql = (strings, ...values) => {
      const parts = [strings[0]];
      values.forEach((v, i) => {
        if (v && v.__frag) parts.push(v.__frag);
        else if (isQuery(v)) parts.push(...v.__parts);                       // a query inside a query is spliced, parameters included
        else if (Array.isArray(v)) {
          if (!v.length) throw new TypeError("sql: empty list");
          parts.push("("); v.forEach((x, j) => { if (j) parts.push(", "); parts.push({ p: x }); }); parts.push(")");
        }
        else parts.push({ p: v });
        parts.push(strings[i + 1]);
      });
      return query({ kind: "sql", source, parts });
    };
    sql.id = (...names) => {
      for (const n of names) if (typeof n !== "string" || !n || n.includes("\0")) throw new TypeError(`sql.id: ${JSON.stringify(n)} is not a name`);
      return frag("id", ...names);
    };
    sql.limit = (n) => frag("limit", n);
    sql.bucket = (unit, expr) => {
      if (!["year", "month", "day"].includes(unit)) throw new TypeError(`sql.bucket: unit ${JSON.stringify(unit)}`);
      return frag("bucket", unit, toParts(expr, "sql.bucket"));
    };
    sql.decimal = (expr, scale) => frag("decimal", toParts(expr, "sql.decimal"), scale);
    return sql;
  };

  const info = JSON.parse(hostSync("info", ""));
  const api = ({ name, card }) => {
    const cat = (fn) => (...a) => query({ kind: "catalog", source: name, name: fn, params: a });
    return { name, card, sql: makeSql(name), catalog: { schemas: cat("schemas"), tables: cat("tables"), columns: cat("columns"), keys: cat("keys") } };
  };
  const all = info.sources.map(api);
  const first = all.find((s) => s.name === info.defaultSource);

  const local = {
    sql: makeSql("local"),
    /** Rows a script fetched, or a query that has not been awaited: then the rows go from the source to the workspace and never enter the sandbox. */
    table: (name, rowsOrQuery) => isQuery(rowsOrQuery)
      ? send({ kind: "load", source: rowsOrQuery.__source, parts: rowsOrQuery.__parts, into: name }).then((r) => r.loaded)
      : rowsOrQuery.truncated === true
        ? Promise.reject(new Error(`local.table("${name}"): these ${rowsOrQuery.length} rows were cut at the row limit, so the table would be incomplete. Pass the query itself (not awaited), or raise its limit with .opts({ limit })`))
        : send({ kind: "load-rows", source: "local", into: name, rows: rowsOrQuery, columns: rowsOrQuery.columns ?? null }).then((r) => r.loaded),
  };

  const settle = async (run) => {
    try { return await run(); }
    catch (e) { if (e instanceof CallError && !STOP.has(e.code)) return null; throw e; }   // a failed call is data; a refusal or a bug is not
  };
  Object.assign(globalThis, {
    sql: first.sql, catalog: first.catalog, local,
    source: (name) => { const s = all.find((x) => x.name === name); if (!s) throw new RangeError(`source ${name} is not configured for this run`); return s; },
    sources: all,
    /** Run a write in a transaction, report what it would change, roll back. */
    propose: (q, options = {}) => { if (!isQuery(q)) throw new TypeError("propose: pass sql`...`"); return send({ kind: "propose", source: q.__source, parts: q.__parts }, options).then((r) => r.change); },
    /** Commit a proposed change. Needs the run to be started with approval of the change's token. */
    apply: (change) => send({ kind: "apply", source: change.source, token: change.token }).then((r) => r.applied),
    parallel: (thunks) => Promise.all(thunks.map((t) => settle(t))),
    pipeline: (items, ...stages) => Promise.all(Array.from(items, (item, i) => settle(async () => {
      let prev = item; for (const s of stages) prev = await s(prev, item, i); return prev;
    }))),
    phase: (title) => { phaseNow = title; hostSync("phase", title); },
    log: (m) => { hostSync("log", String(m)); },
    budget: Object.fromEntries(["statements", "rows", "seconds"].map((k) => [k, {
      get total() { return JSON.parse(hostSync("budget", ""))[k].total; },
      spent: () => JSON.parse(hostSync("budget", ""))[k].spent,
      remaining: () => { const b = JSON.parse(hostSync("budget", ""))[k]; return Math.max(0, b.total - b.spent); },
    }])),
    save: (name, rows, options = {}) => host("save", JSON.stringify({ name, rows, options })).then(JSON.parse),
  });

  // Determinism: a resumed or replayed run must make the same calls.
  const banned = (what) => () => { throw new Error(`${what} is not available in a script: take the time from the database (CURRENT_TIMESTAMP), or pass a value in args`); };
  Date.now = banned("Date.now()"); Math.random = banned("Math.random()");
  const RealDate = Date;
  globalThis.Date = new Proxy(RealDate, { construct(t, a) { if (!a.length) banned("new Date()")(); return new t(...a); }, apply: banned("Date()") });
})();
