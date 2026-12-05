// Runs inside the sandbox before the script. The only door to the host is __host(op, json).
(() => {
  const host = globalThis.__host, hostSync = globalThis.__hostSync;
  delete globalThis.__host; delete globalThis.__hostSync;

  class CallError extends Error { constructor(e) { super(e.message); this.name = "CallError"; this.code = e.code; this.ref = e.ref; } }
  class BudgetError extends Error { constructor(e) { super(e.message); this.name = "BudgetError"; this.code = "BUDGET_EXCEEDED"; } }
  class ColumnError extends Error { constructor(m) { super(m); this.name = "ColumnError"; } }
  const PASS = new Set(["toJSON", "then", "constructor", "valueOf", "toString"]);

  const strictRow = (row, meta) => new Proxy(row, {
    get(t, k) {
      if (typeof k !== "string" || k in t || PASS.has(k)) return t[k];
      throw new ColumnError(`no column ${k} in ${meta.ref} (${meta.label}). Columns: ${meta.columns.map((c) => c.name).join(", ")}`);
    },
  });
  const toRows = (r) => {
    const rows = r.rows.map((row) => strictRow(row, r));
    for (const k of ["ref", "columns", "truncated", "system", "elapsedMs", "cached"])
      Object.defineProperty(rows, k, { value: r[k], enumerable: false });
    return rows;
  };

  let phaseNow = null;
  const query = (call, options = {}) => {
    let sent;
    return {
      opts: (o) => query(call, { ...options, ...o }),
      then(ok, fail) {
        sent ??= host("call", JSON.stringify({ ...call, options: { phase: phaseNow, ...options } })).then((json) => {
          const r = JSON.parse(json);
          if (r.error) throw r.error.code === "BUDGET_EXCEEDED" ? new BudgetError(r.error) : new CallError(r.error);
          return call.kind === "ddl" ? r.rows[0].DDL : toRows(r);
        });
        return sent.then(ok, fail);
      },
    };
  };

  const IDENT = /^[A-Za-z_#@$][A-Za-z0-9_#@$]*$/;
  const api = (system) => {
    const sql = (strings, ...values) => {
      let text = strings[0]; const params = [];
      values.forEach((v, i) => {
        if (v && v.__identifier) text += v.text;
        else if (Array.isArray(v)) { if (!v.length) throw new TypeError("sql: empty list"); text += `(${v.map(() => "?").join(", ")})`; params.push(...v); }
        else { text += "?"; params.push(v); }
        text += strings[i + 1];
      });
      return query({ kind: "sql", system, statement: text.replace(/\s+/g, " ").trim(), params });
    };
    sql.id = (...parts) => {
      for (const p of parts) if (!IDENT.test(p)) throw new TypeError(`sql.id: ${JSON.stringify(p)} is not a plain SQL name`);
      return { __identifier: true, text: parts.join(".") };
    };
    const tool = (name, params = {}, options) => query({ kind: "tool", system, name, params }, options);
    const cmd = (name) => (...a) => query({ kind: "db", system, name, params: a });
    return {
      name: system, sql, tool,
      tools: new Proxy({}, { get: (_, name) => (params, options) => tool(name, params, options) }),
      db: { schemas: cmd("schemas"), tables: cmd("tables"), columns: cmd("columns"), related: cmd("related"),
            ddl: (...a) => query({ kind: "ddl", system, name: "ddl", params: a }), validate: cmd("validate") },
    };
  };

  const info = JSON.parse(hostSync("info", ""));
  const all = info.systems.map(api);
  const settle = async (run) => {
    try { return await run(); }
    catch (e) { if (e instanceof CallError && e.code !== "SECURITY_VIOLATION") return null; throw e; }  // a failed call is data; a refusal or a bug is not
  };
  Object.assign(globalThis, all[0], {
    system: (name) => { const s = all.find((x) => x.name === name); if (!s) throw new RangeError(`system ${name} is not targeted by this run`); return s; },
    systems: all,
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
  delete globalThis.name;

  // Determinism: a resumed or replayed run must make the same calls.
  const banned = (what) => () => { throw new Error(`${what} is not available in a script: use the system's clock in SQL (CURRENT TIMESTAMP), or pass a value in args`); };
  Date.now = banned("Date.now()"); Math.random = banned("Math.random()");
  const RealDate = Date;
  globalThis.Date = new Proxy(RealDate, { construct(t, a) { if (!a.length) banned("new Date()")(); return new t(...a); }, apply: banned("Date()") });
})();
