process.removeAllListeners("warning");
import { DatabaseSync } from "node:sqlite";
import { DuckDBInstance } from "@duckdb/node-api";
import { PGlite, types } from "@electric-sql/pglite";
import { rmSync } from "node:fs";
const t = async (label, fn) => { try { const r = await fn(); console.log("OK  ", label, "=>", JSON.stringify(r, (k, v) => typeof v === "bigint" ? v.toString() + "n" : v)?.slice(0, 400)); } catch (e) { console.log("ERR ", label, "=>", JSON.stringify({ name: e.name, code: e.code, errcode: e.errcode, errstr: e.errstr, position: e.position, hint: e.hint, message: String(e.message).slice(0, 300) })); } };
const DDL = "CREATE TABLE t (id INTEGER PRIMARY KEY, d DATE, amt DECIMAL(12,2), big BIGINT, name TEXT)";
const INS = "INSERT INTO t VALUES (1, '2025-03-04', 10.10, 9007199254740993, 'a'), (2, '2025-04-05', 20.20, 2, 'b'), (3, '2025-04-06', 0.30, 3, 'c')";
// ---------- sqlite
rmSync("p.sqlite", { force: true });
{ const w = new DatabaseSync("p.sqlite"); w.exec(DDL); w.exec(INS); w.close(); }
const ro = new DatabaseSync("p.sqlite", { readOnly: true });
await t("sqlite columns()", () => ro.prepare("SELECT id, d, amt, SUM(amt) AS s, big FROM t").columns());
await t("sqlite rows", () => ro.prepare("SELECT d, amt, big, (SELECT SUM(amt) FROM t) AS s, printf('%.2f', (SELECT SUM(amt) FROM t)) AS p FROM t WHERE id = ?").all(1));
await t("sqlite bad col", () => ro.prepare("SELECT nme FROM t"));
await t("sqlite bad table", () => ro.prepare("SELECT 1 FROM tt"));
await t("sqlite syntax", () => ro.prepare("SELEC 1"));
await t("sqlite ro write", () => ro.prepare("/* x */ WITH k AS (SELECT 1 AS id) UPDATE t SET name = 'z' WHERE id IN (SELECT id FROM k)").run());
await t("sqlite returning", () => { const w = new DatabaseSync("p.sqlite"); w.exec("BEGIN"); const r = w.prepare("UPDATE t SET name = name || ? WHERE id < ? RETURNING *").all("!", 3); w.exec("ROLLBACK"); w.close(); return r; });
await t("sqlite iterate", () => { const it = ro.prepare("SELECT id FROM t").iterate(); const a = []; for (const r of it) { a.push(r); if (a.length === 2) break; } return a; });
await t("sqlite eqp", () => ro.prepare("EXPLAIN QUERY PLAN SELECT * FROM t WHERE id > 1").all());
// ---------- duckdb
rmSync("p.duckdb", { force: true }); rmSync("p.duckdb.wal", { force: true });
{ const i = await DuckDBInstance.create("p.duckdb"); const c = await i.connect(); await c.run(DDL); await c.run(INS);
  await t("duck begin read only", async () => { await c.run("BEGIN TRANSACTION READ ONLY"); try { await c.run("UPDATE t SET name='q' WHERE id=1"); return "WRITE ALLOWED"; } finally { await c.run("ROLLBACK"); } });
  await t("duck returning", async () => { await c.run("BEGIN"); const r = await c.runAndReadAll("UPDATE t SET name = name || $1 WHERE id < $2 RETURNING *", ["!", 3]); await c.run("ROLLBACK"); return r.getRowObjectsJson(); });
  await t("duck second RO instance while RW open", async () => { const j = await DuckDBInstance.create("p.duckdb", { access_mode: "READ_ONLY" }); const d = await j.connect(); return (await d.runAndReadAll("select count(*) c from t")).getRowObjectsJson(); });
  c.closeSync(); i.closeSync?.(); }
const di = await DuckDBInstance.create("p.duckdb", { access_mode: "READ_ONLY" }); const dc = await di.connect();
await t("duck rows json", async () => (await dc.runAndReadAll("SELECT d, amt, big, SUM(amt) OVER () AS s, CAST(amt AS DECIMAL(38,2)) AS p, strftime(d, '%Y-%m') AS m FROM t WHERE id = ?", [1])).getRowObjectsJson());
await t("duck describe", async () => { const p = await dc.prepare("SELECT id, d, amt, SUM(amt) AS s, big, name FROM t GROUP BY ALL"); const o = []; for (let i = 0; i < p.columnCount; i++) o.push([p.columnName(i), String(p.columnType(i))]); return o; });
await t("duck bad col", () => dc.prepare("SELECT nme FROM t"));
await t("duck bad table", () => dc.prepare("SELECT 1 FROM tt"));
await t("duck syntax", () => dc.prepare("SELEC 1"));
await t("duck ro write", () => dc.run("/* x */ WITH k AS (SELECT 1 AS id) UPDATE t SET name = 'z' WHERE id IN (SELECT id FROM k)"));
await t("duck ro copy to file", async () => { await dc.run("COPY (SELECT 1 AS a) TO 'leak.csv'"); return "FILE WRITTEN IN READ-ONLY MODE"; });
await t("duck explain", async () => (await dc.runAndReadAll("EXPLAIN SELECT * FROM t WHERE id > 1")).getRows());
await t("duck explain json", async () => (await dc.runAndReadAll("EXPLAIN (FORMAT JSON) SELECT * FROM t WHERE id > 1")).getRows());
await t("duck limit read", async () => { const r = await dc.runAndReadUntil("SELECT id FROM t ORDER BY id", 2); return [r.currentRowCount, r.done]; });
// ---------- pglite
const pg = await PGlite.create();
await pg.exec(DDL); await pg.exec(INS);
const P = { [types.DATE]: (v) => v, [types.NUMERIC]: (v) => v, [types.INT8]: (v) => v, [types.TIMESTAMP]: (v) => v, [types.TIMESTAMPTZ]: (v) => v };
await t("pg rows default", async () => (await pg.query("SELECT d, amt, big, (SELECT SUM(amt) FROM t) AS s, to_char(d, 'YYYY-MM') AS m FROM t WHERE id = $1", [1])).rows);
await t("pg rows parsers + fields", async () => { const r = await pg.query("SELECT d, amt, big, id FROM t WHERE id = $1", [1], { parsers: P }); return [r.rows, r.fields]; });
await t("pg describe", () => pg.describeQuery("SELECT id, d, amt, SUM(amt) AS s, big, name FROM t WHERE id > $1 GROUP BY 1,2,3,5,6"));
await t("pg bad col", () => pg.describeQuery("SELECT nme FROM t"));
await t("pg bad table", () => pg.describeQuery("SELECT 1 FROM tt"));
await t("pg syntax", () => pg.describeQuery("SELEC 1"));
await t("pg ro cte write", () => pg.transaction(async (tx) => { await tx.query("SET TRANSACTION READ ONLY"); return (await tx.query("WITH d AS (DELETE FROM t WHERE id = $1 RETURNING id) SELECT count(*) FROM d", [1])).rows; }));
await t("pg ro escape attempt", () => pg.transaction(async (tx) => { await tx.query("SET TRANSACTION READ ONLY"); await tx.query("SET TRANSACTION READ WRITE"); return (await tx.query("UPDATE t SET name = 'esc' WHERE id = 1 RETURNING name")).rows; }));
await t("pg after escape", async () => (await pg.query("SELECT name FROM t WHERE id = 1")).rows);
await t("pg multi statement in query()", () => pg.query("SELECT 1; SELECT 2"));
await t("pg returning + rollback", () => pg.transaction(async (tx) => { const r = await tx.query("UPDATE t SET name = name || $1 WHERE id < $2 RETURNING *", ["!", 3], { parsers: P }); await tx.rollback(); return [r.rows, r.affectedRows]; }));
await t("pg explain json", async () => (await pg.query("EXPLAIN (FORMAT JSON) SELECT * FROM t WHERE id > 1")).rows);
await pg.close();
