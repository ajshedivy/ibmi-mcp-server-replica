// SQLite through node:sqlite. Read path: a connection opened read-only. Write path: a second connection.
import { DatabaseSync } from "node:sqlite";
import { AssayError, wireRows, inferUnknown, splitName } from "./common.mjs";

const portable = (decl) => {
  if (!decl) return { type: "unknown" };
  const d = decl.toUpperCase();
  if (/INT/.test(d)) return { type: "integer" };
  if (/DEC|NUMERIC/.test(d)) { const m = /\(\s*\d+\s*,\s*(\d+)\s*\)/.exec(d); return { type: "decimal", ...(m ? { scale: Number(m[1]) } : {}) }; }
  if (/CHAR|TEXT|CLOB/.test(d)) return { type: "text" };
  if (/REAL|FLOA|DOUB/.test(d)) return { type: "float" };
  if (/BOOL/.test(d)) return { type: "boolean" };
  if (/TIMESTAMP|DATETIME/.test(d)) return { type: "timestamp" };
  if (/DATE/.test(d)) return { type: "date" };
  return { type: "unknown" };
};

function fail(e) {
  if (e instanceof AssayError) throw e;
  const message = String(e.message);
  const code = /no such column/.test(message) ? "UNKNOWN_COLUMN" : /no such table/.test(message) ? "UNKNOWN_TABLE"
    : /syntax error|incomplete input/.test(message) ? "SYNTAX" : e.errcode === 8 || /readonly/.test(message) ? "READ_ONLY"
    : /datatype mismatch/.test(message) ? "TYPE" : "OTHER";
  throw new AssayError({ code, message });   // SQLite gives no SQLSTATE and no position
}

export async function sqliteAdapter({ name, file }) {
  const ro = new DatabaseSync(file, { readOnly: true });
  let rw;
  const version = ro.prepare("SELECT sqlite_version() AS v").get().v;
  const bindable = (params) => params.map((p) => typeof p === "boolean" ? (p ? 1 : 0) : p);
  const columnsOf = (stmt) => stmt.columns().map((c) => ({ name: c.name, nativeType: c.type ?? null, ...portable(c.type) }));
  const exec = (db, text, params, maxRows) => {
    try {
      const stmt = db.prepare(text); stmt.setReadBigInts(true);
      const columns = columnsOf(stmt);
      if (columns.length === 0) { const r = stmt.run(...bindable(params)); return { rows: [], columns, truncated: false, affectedRows: Number(r.changes) }; }
      const rows = []; let truncated = false;
      for (const r of stmt.iterate(...bindable(params))) { if (rows.length === maxRows) { truncated = true; break; } rows.push(r); }
      inferUnknown(columns, rows);
      return { rows: wireRows(rows, columns), columns, truncated };
    } catch (e) { fail(e); }
  };
  const all = (text, ...params) => ro.prepare(text).all(...params);

  return {
    name,
    card: {
      engine: "sqlite", version, parameters: { style: "question" }, identifiers: { quote: '"', unquotedFold: "none" }, limit: "limit",
      catalog: "sqlite_master and the pragma_* table functions",
      features: { describe: true, describeExpressionTypes: false, exactDecimal: false, rowEstimate: false, returning: true, readOnly: "connection", concurrentStatements: false },
      notes: ["No DATE and no DECIMAL type: dates are text 'YYYY-MM-DD', decimals are floats. Use sql.bucket and sql.decimal.",
              "An expression column has no declared type; its type is read off the first row."],
    },
    fragments: {
      bucket: (unit, expr) => `strftime('${{ year: "%Y", month: "%Y-%m", day: "%Y-%m-%d" }[unit]}', ${expr})`,
      decimal: (expr, scale) => `printf('%.${scale}f', ${expr})`,
    },
    async describe(text) { try { return columnsOf(ro.prepare(text)); } catch (e) { fail(e); } },
    async execute(text, params, { maxRows }) { return exec(ro, text, params, maxRows); },
    async explain(text, params) {
      try { return { estimatedRows: null, plan: ro.prepare("EXPLAIN QUERY PLAN " + text).all(...bindable(params)).map((r) => r.detail).join("\n") }; } catch (e) { fail(e); }
    },
    catalog: {
      async schemas() { return all("PRAGMA database_list").map((r) => ({ schema: r.name, default: r.name === "main" })); },
      async tables(schema = "main") {
        return all("SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name")
          .map((r) => ({ schema, name: r.name, kind: r.type, rows: null }));
      },
      async columns(table) {
        const t = splitName(table, "main");
        return all("SELECT * FROM pragma_table_info(?) ORDER BY cid", t.table).map((r) => {
          const p = portable(r.type);
          return { schema: t.schema, table: t.table, name: r.name, position: Number(r.cid) + 1, type: p.type, nativeType: r.type, ...(p.scale !== undefined ? { scale: p.scale } : {}),
                   nullable: !r.notnull && !r.pk, default: r.dflt_value, primaryKey: r.pk > 0 };
        });
      },
      async keys(table) {
        const t = splitName(table, "main"); const out = [];
        const pk = all("SELECT name, pk FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk", t.table).map((r) => r.name);
        if (pk.length) out.push({ schema: t.schema, table: t.table, kind: "primary", name: null, columns: pk, references: null });
        const fks = new Map();
        for (const r of all("SELECT * FROM pragma_foreign_key_list(?) ORDER BY id, seq", t.table)) {
          const k = fks.get(r.id) ?? { schema: t.schema, table: t.table, kind: "foreign", name: null, columns: [], references: { schema: t.schema, table: r.table, columns: [] } };
          k.columns.push(r.from); k.references.columns.push(r.to); fks.set(r.id, k);
        }
        return [...out, ...fks.values()];
      },
    },
    async transaction(fn, { commit }) {
      rw ??= new DatabaseSync(file);
      rw.exec("BEGIN IMMEDIATE");
      try { const r = await fn({ execute: async (text, params) => exec(rw, text, params, Infinity) }); rw.exec(commit ? "COMMIT" : "ROLLBACK"); return r; }
      catch (e) { try { rw.exec("ROLLBACK"); } catch { /* already closed */ } throw e; }
    },
    async close() { ro.close(); rw?.close(); },
  };
}
