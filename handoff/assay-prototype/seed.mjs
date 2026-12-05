// The same data in three engines, from a deterministic generator (an LCG; no Math.random).
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite } from "@electric-sql/pglite";
import { rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const DDL = [
  "CREATE TABLE regions (id INTEGER PRIMARY KEY, name VARCHAR(40) NOT NULL)",
  "CREATE TABLE customers (id INTEGER PRIMARY KEY, name VARCHAR(80) NOT NULL, region_id INTEGER NOT NULL REFERENCES regions(id), signup_date DATE NOT NULL)",
  "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id), order_date DATE NOT NULL, status VARCHAR(12) NOT NULL)",
  "CREATE TABLE order_lines (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), sku VARCHAR(12) NOT NULL, quantity INTEGER NOT NULL, amount DECIMAL(12,2) NOT NULL)",
];

export function generate() {
  let s = 20261205;
  const rnd = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296;
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const day = (base, offset) => new Date(Date.UTC(base, 0, 1 + offset)).toISOString().slice(0, 10);
  const regions = ["North", "South", "East", "West", "Central"].map((name, i) => [i + 1, name]);
  const customers = Array.from({ length: 2000 }, (_, i) => [i + 1, `Customer ${String(i + 1).padStart(4, "0")}`, int(1, 5), day(2022, int(0, 729))]);
  const statuses = ["open", "shipped", "shipped", "shipped", "returned"];
  const orders = Array.from({ length: 20000 }, (_, i) => [i + 1, int(1, 2000), day(2024, int(0, 730)), statuses[int(0, 4)]]);
  const order_lines = Array.from({ length: 60000 }, (_, i) => [i + 1, int(1, 20000), `SKU-${String(int(1, 400)).padStart(4, "0")}`, int(1, 9), (int(100, 49999) / 100).toFixed(2)]);
  return { regions, customers, orders, order_lines };
}

const lit = (v) => typeof v === "number" ? String(v) : "'" + String(v).replaceAll("'", "''") + "'";
function* inserts(data) {
  for (const [table, rows] of Object.entries(data))
    for (let i = 0; i < rows.length; i += 2000)
      yield `INSERT INTO ${table} VALUES ${rows.slice(i, i + 2000).map((r) => "(" + r.map((v, j) => table === "order_lines" && j === 4 ? v : lit(v)).join(", ") + ")").join(", ")}`;
}

/** Creates data/shop.sqlite, data/shop.duckdb and an in-memory PostgreSQL. Returns their handles. */
export async function seed(dir) {
  mkdirSync(dir, { recursive: true });
  const data = generate();
  const sqliteFile = join(dir, "shop.sqlite"), duckFile = join(dir, "shop.duckdb");
  for (const f of [sqliteFile, duckFile, duckFile + ".wal"]) rmSync(f, { force: true });

  const lite = new DatabaseSync(sqliteFile);
  lite.exec("BEGIN"); for (const d of DDL) lite.exec(d); for (const i of inserts(data)) lite.exec(i); lite.exec("COMMIT"); lite.close();

  const inst = await DuckDBInstance.create(duckFile); const conn = await inst.connect();
  for (const d of DDL) await conn.run(d); for (const i of inserts(data)) await conn.run(i);
  conn.closeSync(); inst.closeSync();

  const pg = await PGlite.create();
  for (const d of DDL) await pg.exec(d); for (const i of inserts(data)) await pg.exec(i);
  await pg.exec("ANALYZE");
  return { sqliteFile, duckFile, pg, counts: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v.length])) };
}
