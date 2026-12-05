// DuckDB through @duckdb/node-api.
// mode "source": the read path is an instance opened with access_mode READ_ONLY and no file access;
//                the write path is a second, writable instance on the same file.
// mode "workspace": one in-memory, writable instance that belongs to a run (the script's `local`).
import { DuckDBInstance } from "@duckdb/node-api";
import { AssayError, wireRows, splitName, PLAIN } from "./common.mjs";

const portable = (t) => {
  const d = String(t).toUpperCase();
  if (/^(U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?|INTEGER)$/.test(d)) return { type: "integer" };
  const m = /^DECIMAL\((\d+),\s*(\d+)\)$/.exec(d); if (m) return { type: "decimal", scale: Number(m[2]) };
  if (/^(DOUBLE|FLOAT|REAL)$/.test(d)) return { type: "float" };
  if (/^(VARCHAR|TEXT|CHAR)/.test(d)) return { type: "text" };
  if (d === "BOOLEAN") return { type: "boolean" };
  if (d === "DATE") return { type: "date" };
  if (/^TIMESTAMP/.test(d)) return { type: "timestamp" };
  if (d === "JSON") return { type: "json" };
  if (d === "BLOB") return { type: "bytes" };
  return { type: "unknown" };
};

function fail(e) {
  if (e instanceof AssayError) throw e;
  const message = String(e.message);
  const quoted = (s) => [...s.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  let code = "OTHER", candidates;
  if (/Referenced column .* not found|Binder Error: .*does not have a column/.test(message)) { code = "UNKNOWN_COLUMN"; const c = /Candidate bindings: (.*)/.exec(message); if (c) candidates = quoted(c[1]); }
  else if (/Table with name .* does not exist/.test(message)) { code = "UNKNOWN_TABLE"; const c = /Did you mean (.*)\?/.exec(message); if (c) candidates = quoted(c[1]); }
  else if (/^Parser Error/.test(message)) code = "SYNTAX";
  else if (/read-only mode/.test(message)) code = "READ_ONLY";
  else if (/^Conversion Error|Could not convert|No function matches/.test(message)) code = "TYPE";
  let position; const line = /\nLINE 1: (.*)\n(\s*)\^/.exec(message);
  if (line && !line[1].startsWith("...")) position = line[2].length - "LINE 1: ".length + 1;
  throw new AssayError({ code, message: message.split("\n")[0], ...(position ? { position } : {}), ...(candidates?.length ? { candidates } : {}) });   // DuckDB gives no SQLSTATE
}

const DUCK_TYPE = { integer: "BIGINT", float: "DOUBLE", text: "VARCHAR", boolean: "BOOLEAN", date: "DATE", timestamp: "TIMESTAMP", json: "VARCHAR", bytes: "VARCHAR", unknown: "VARCHAR" };

export async function duckdbAdapter({ name, file, mode = "source" }) {
  const open = () => mode === "workspace"
    ? DuckDBInstance.create(":memory:", { enable_external_access: "false" })
    : DuckDBInstance.create(file, { access_mode: "READ_ONLY", enable_external_access: "false" });
  let inst = await open();
  const bindable = (params) => params.map((p) => typeof p === "number" && Number.isSafeInteger(p) ? BigInt(p) : p);
  const columnsOf = (names, types) => names.map((n, i) => ({ name: n, nativeType: String(types[i]), ...portable(types[i]) }));
  const exec = async (conn, text, params, maxRows) => {
    let prepared;
    try {
      prepared = await conn.prepare(text);
      if (params.length) prepared.bind(bindable(params));
      const reader = Number.isFinite(maxRows) ? await prepared.runAndReadUntil(maxRows + 1) : await prepared.runAndReadAll();
      const columns = columnsOf(reader.columnNames(), reader.columnTypes());
      let rows = reader.getRowObjectsJson();
      const truncated = rows.length > maxRows; if (truncated) rows = rows.slice(0, maxRows);
      return { rows: wireRows(rows, columns), columns, truncated, affectedRows: Number(reader.rowsChanged) };
    } catch (e) { fail(e); } finally { prepared?.destroySync(); }
  };
  const withConn = async (fn) => { const conn = await inst.connect(); try { return await fn(conn); } finally { conn.closeSync(); } };
  const all = (text, params = []) => withConn(async (conn) => (await exec(conn, text, params, Infinity)).rows);
  const version = (await all("SELECT version() AS v"))[0].v;

  return {
    name,
    card: {
      engine: "duckdb", version, parameters: { style: "question" }, identifiers: { quote: '"', unquotedFold: "none" }, limit: "limit",
      catalog: "duckdb_tables(), duckdb_columns(), duckdb_constraints(), and information_schema",
      features: { describe: true, describeExpressionTypes: true, exactDecimal: true, rowEstimate: true, returning: true, readOnly: "connection", concurrentStatements: true },
      notes: ["strftime takes the value first: strftime(d, '%Y-%m'). Use sql.bucket.",
              "Identifiers are case-insensitive but keep their case."],
    },
    fragments: {
      bucket: (unit, expr) => `strftime(${expr}, '${{ year: "%Y", month: "%Y-%m", day: "%Y-%m-%d" }[unit]}')`,
      decimal: (expr, scale) => `CAST(${expr} AS DECIMAL(38, ${scale}))`,
    },
    describe(text) {
      return withConn(async (conn) => {
        let p; try { p = await conn.prepare(text); const out = []; for (let i = 0; i < p.columnCount; i++) out.push({ name: p.columnName(i), nativeType: String(p.columnType(i)), ...portable(p.columnType(i)) }); return out; }
        catch (e) { fail(e); } finally { p?.destroySync(); }
      });
    },
    execute(text, params, { maxRows }) { return withConn((conn) => exec(conn, text, params, maxRows)); },
    explain(text, params) {
      return withConn(async (conn) => {
        const { rows } = await exec(conn, "EXPLAIN (FORMAT JSON) " + text, params, Infinity);
        const plan = rows[0]?.explain_value ?? Object.values(rows[0] ?? {})[1] ?? "";
        let est = null; const walk = (n) => { if (est !== null || !n) return; const c = n.extra_info?.["Estimated Cardinality"]; if (c !== undefined) { est = Number(c); return; } (n.children ?? []).forEach(walk); };
        try { JSON.parse(plan).forEach(walk); } catch { /* keep null */ }
        return { estimatedRows: est, plan };
      });
    },
    catalog: {
      async schemas() { return (await all("SELECT schema_name FROM information_schema.schemata WHERE catalog_name = current_database() AND schema_name NOT IN ('information_schema', 'pg_catalog') ORDER BY 1")).map((r) => ({ schema: r.schema_name, default: r.schema_name === "main" })); },
      async tables(schema = "main") {
        const t = await all("SELECT table_name, estimated_size FROM duckdb_tables() WHERE NOT internal AND database_name = current_database() AND schema_name = ? ORDER BY 1", [schema]);
        const v = await all("SELECT view_name FROM duckdb_views() WHERE NOT internal AND database_name = current_database() AND schema_name = ? ORDER BY 1", [schema]);
        return [...t.map((r) => ({ schema, name: r.table_name, kind: "table", rows: r.estimated_size === null ? null : Number(r.estimated_size) })), ...v.map((r) => ({ schema, name: r.view_name, kind: "view", rows: null }))];
      },
      async columns(table) {
        const t = splitName(table, "main");
        const pk = new Set((await this.keys(table)).find((k) => k.kind === "primary")?.columns ?? []);
        return (await all("SELECT column_name, column_index, data_type, is_nullable, column_default FROM duckdb_columns() WHERE database_name = current_database() AND schema_name = ? AND table_name = ? ORDER BY column_index", [t.schema, t.table]))
          .map((r) => { const p = portable(r.data_type); return { schema: t.schema, table: t.table, name: r.column_name, position: Number(r.column_index), type: p.type, nativeType: r.data_type, ...(p.scale !== undefined ? { scale: p.scale } : {}), nullable: !!r.is_nullable, default: r.column_default, primaryKey: pk.has(r.column_name) }; });
      },
      async keys(table) {
        const t = splitName(table, "main");
        const rows = await all("SELECT * FROM duckdb_constraints() WHERE database_name = current_database() AND schema_name = ? AND table_name = ? AND constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')", [t.schema, t.table]);
        return rows.map((r) => ({ schema: t.schema, table: t.table, kind: { "PRIMARY KEY": "primary", "FOREIGN KEY": "foreign", UNIQUE: "unique" }[r.constraint_type], name: r.constraint_name ?? null, columns: r.constraint_column_names,
          references: r.constraint_type === "FOREIGN KEY" ? { schema: t.schema, table: r.referenced_table, columns: r.referenced_column_names } : null }));
      },
    },
    async transaction(fn, { commit }) {
      const w = mode === "workspace" ? inst : await DuckDBInstance.create(file);
      const conn = await w.connect();
      await conn.run("BEGIN");
      try { const r = await fn({ execute: (text, params) => exec(conn, text, params, Infinity) }); await conn.run(commit ? "COMMIT" : "ROLLBACK"); return r; }
      catch (e) { try { await conn.run("ROLLBACK"); } catch { /* aborted */ } throw e; }
      finally {
        conn.closeSync();
        if (w !== inst) { w.closeSync(); if (commit) { inst.closeSync(); inst = await open(); } }   // the read-only handle does not see the commit until it is reopened
      }
    },
    /** Workspace only: create a table from rows that are already in wire format. */
    async loadTable(table, rows, columns) {
      if (!PLAIN.test(table)) throw new AssayError({ code: "OTHER", message: `local.table: ${JSON.stringify(table)} is not a plain name` });
      const q = (n) => '"' + String(n).replaceAll('"', '""') + '"';
      const typeOf = (c) => c.type === "decimal" ? `DECIMAL(38, ${c.scale ?? Math.min(18, Math.max(0, ...rows.map((r) => (String(r[c.name] ?? "").split(".")[1] ?? "").length)))})` : DUCK_TYPE[c.type] ?? "VARCHAR";
      const lit = (v) => v === null || v === undefined ? "NULL" : typeof v === "number" || typeof v === "boolean" ? String(v) : "'" + String(typeof v === "object" ? JSON.stringify(v) : v).replaceAll("'", "''") + "'";
      await withConn(async (conn) => {
        await conn.run(`CREATE OR REPLACE TABLE ${table} (${columns.map((c) => `${q(c.name)} ${typeOf(c)}`).join(", ")})`);
        for (let i = 0; i < rows.length; i += 2000)
          await conn.run(`INSERT INTO ${table} VALUES ${rows.slice(i, i + 2000).map((r) => "(" + columns.map((c) => lit(r[c.name])).join(", ") + ")").join(", ")}`);
      });
      return { table, rows: rows.length, columns: columns.map((c) => c.name) };
    },
    async close() { inst.closeSync(); },
  };
}
