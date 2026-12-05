// PostgreSQL through PGlite (PostgreSQL compiled to WebAssembly, one session, in process).
// Read path: every statement runs alone in a transaction that is set READ ONLY first.
// Write path: a transaction without that. PGlite has one session, so there is no second connection.
import { types } from "@electric-sql/pglite";
import { AssayError, wireRows, splitName } from "./common.mjs";

const raw = (v) => v;
const PARSERS = { [types.DATE]: raw, [types.NUMERIC]: raw, [types.INT8]: raw, [types.TIMESTAMP]: raw, [types.TIMESTAMPTZ]: raw };
const OID = {
  16: ["boolean", "boolean"], 20: ["integer", "bigint"], 21: ["integer", "smallint"], 23: ["integer", "integer"], 26: ["integer", "oid"],
  700: ["float", "real"], 701: ["float", "double precision"], 1700: ["decimal", "numeric"],
  25: ["text", "text"], 1043: ["text", "character varying"], 1042: ["text", "character"], 19: ["text", "name"], 18: ["text", "char"],
  1082: ["date", "date"], 1114: ["timestamp", "timestamp"], 1184: ["timestamp", "timestamp with time zone"],
  114: ["json", "json"], 3802: ["json", "jsonb"], 17: ["bytes", "bytea"],
};
const column = (f) => { const [type, nativeType] = OID[f.dataTypeID] ?? ["unknown", `oid ${f.dataTypeID}`]; return { name: f.name, type, nativeType }; };
const fromName = (dataType, scale) => {
  const d = dataType.toLowerCase();
  const type = /int/.test(d) ? "integer" : /numeric|decimal/.test(d) ? "decimal" : /double|real/.test(d) ? "float" : /char|text/.test(d) ? "text" : d === "boolean" ? "boolean" : d === "date" ? "date" : /timestamp/.test(d) ? "timestamp" : /json/.test(d) ? "json" : "unknown";
  return { type, ...(type === "decimal" && scale !== null ? { scale: Number(scale) } : {}) };
};

function fail(e) {
  if (e instanceof AssayError) throw e;
  const s = e.code;
  const code = s === "42703" ? "UNKNOWN_COLUMN" : s === "42P01" ? "UNKNOWN_TABLE" : s === "42601" ? "SYNTAX" : s === "25006" ? "READ_ONLY"
    : s === "42804" || s === "42883" || (s ?? "").startsWith("22") ? "TYPE" : "OTHER";
  const hint = /Perhaps you meant to reference the column "([^"]+)"/.exec(e.hint ?? "");
  throw new AssayError({ code, ...(s ? { sqlstate: s } : {}), message: String(e.message), ...(e.position ? { position: Number(e.position) } : {}), ...(hint ? { candidates: [hint[1]] } : {}) });
}

export async function postgresAdapter({ name, db }) {
  const result = (r, maxRows) => {
    const columns = r.fields.map(column);
    const truncated = r.rows.length > maxRows;
    return { rows: wireRows(truncated ? r.rows.slice(0, maxRows) : r.rows, columns), columns, truncated, affectedRows: r.affectedRows };
  };
  const read = async (text, params, maxRows) => {
    try {
      return await db.transaction(async (tx) => {
        await tx.query("SET TRANSACTION READ ONLY");
        return result(await tx.query(text, params, { parsers: PARSERS }), maxRows);   // PGlite has no cursor: it fetches every row, then we cut
      });
    } catch (e) { fail(e); }
  };
  const all = async (text, params = []) => (await read(text, params, Infinity)).rows;
  const version = (await all("SHOW server_version"))[0].server_version;

  return {
    name,
    card: {
      engine: "postgresql", version, parameters: { style: "numbered" }, identifiers: { quote: '"', unquotedFold: "lower" }, limit: "limit",
      catalog: "pg_catalog and information_schema",
      features: { describe: true, describeExpressionTypes: true, exactDecimal: true, rowEstimate: true, returning: true, readOnly: "transaction", concurrentStatements: false },
      notes: ["Unquoted names fold to lower case; a quoted name must match the stored case.",
              "A WITH clause can hold INSERT, UPDATE or DELETE. Only the read-only transaction refuses it."],
    },
    fragments: {
      bucket: (unit, expr) => `to_char(${expr}, '${{ year: "YYYY", month: "YYYY-MM", day: "YYYY-MM-DD" }[unit]}')`,
      decimal: (expr, scale) => `CAST(${expr} AS DECIMAL(38, ${scale}))`,
    },
    async describe(text) { try { return (await db.describeQuery(text)).resultFields.map(column); } catch (e) { fail(e); } },
    execute(text, params, { maxRows }) { return read(text, params, maxRows); },
    async explain(text, params) {
      const rows = await all("EXPLAIN (FORMAT JSON) " + text, params);
      const plan = rows[0]["QUERY PLAN"];
      return { estimatedRows: plan?.[0]?.Plan?.["Plan Rows"] ?? null, plan: JSON.stringify(plan) };
    },
    catalog: {
      async schemas() {
        return (await all("SELECT schema_name, schema_name = current_schema() AS is_default FROM information_schema.schemata WHERE schema_name <> 'information_schema' AND schema_name NOT LIKE 'pg\\_%' ORDER BY 1"))
          .map((r) => ({ schema: r.schema_name, default: r.is_default }));
      },
      async tables(schema = "public") {
        return (await all("SELECT c.relname, c.relkind, c.reltuples FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm') ORDER BY 1", [schema]))
          .map((r) => ({ schema, name: r.relname, kind: r.relkind === "v" || r.relkind === "m" ? "view" : "table", rows: r.reltuples < 0 ? null : Number(r.reltuples) }));
      },
      async columns(table) {
        const t = splitName(table, "public");
        const pk = new Set((await this.keys(table)).find((k) => k.kind === "primary")?.columns ?? []);
        return (await all("SELECT column_name, ordinal_position, data_type, numeric_scale, is_nullable, column_default FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position", [t.schema, t.table]))
          .map((r) => ({ schema: t.schema, table: t.table, name: r.column_name, position: r.ordinal_position, ...fromName(r.data_type, r.numeric_scale), nativeType: r.data_type, nullable: r.is_nullable === "YES", default: r.column_default, primaryKey: pk.has(r.column_name) }))
          .map(({ schema, table: tb, name: n, position, type, scale, nativeType, nullable, default: d, primaryKey }) => ({ schema, table: tb, name: n, position, type, nativeType, ...(scale !== undefined ? { scale } : {}), nullable, default: d, primaryKey }));
      },
      async keys(table) {
        const t = splitName(table, "public");
        const rows = await all(`
          SELECT con.contype, con.conname, fn.nspname AS ref_schema, fc.relname AS ref_table,
            (SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(con.conkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = u.attnum) AS cols,
            (SELECT array_agg(a.attname::text ORDER BY u.ord) FROM unnest(con.confkey) WITH ORDINALITY u(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = u.attnum) AS ref_cols
          FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          LEFT JOIN pg_class fc ON fc.oid = con.confrelid LEFT JOIN pg_namespace fn ON fn.oid = fc.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND con.contype IN ('p', 'f', 'u') ORDER BY con.contype DESC, con.conname`, [t.schema, t.table]);
        return rows.map((r) => ({ schema: t.schema, table: t.table, kind: { p: "primary", f: "foreign", u: "unique" }[r.contype], name: r.conname, columns: r.cols,
          references: r.contype === "f" ? { schema: r.ref_schema, table: r.ref_table, columns: r.ref_cols } : null }));
      },
    },
    async transaction(fn, { commit }) {
      try {
        return await db.transaction(async (tx) => {
          const r = await fn({ execute: async (text, params) => { try { return result(await tx.query(text, params, { parsers: PARSERS }), Infinity); } catch (e) { fail(e); } } });
          if (!commit) await tx.rollback();
          return r;
        });
      } catch (e) { fail(e); }
    },
    async close() { /* the PGlite instance belongs to whoever created it */ },
  };
}
