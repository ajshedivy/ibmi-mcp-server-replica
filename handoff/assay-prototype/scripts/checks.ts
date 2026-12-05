export const meta = {
  name: "checks",
  description: "Small cases for the demo: a misspelled column, two hidden writes, a change, an estimate",
} satisfies ScriptMeta;

export default async function (args: { case: string; sku?: string; apply?: boolean }) {
  switch (args.case) {
    case "typo": {
      // describe() prepares the statement. Nothing runs.
      const q = sql`SELECT id, order_dat, status FROM orders WHERE customer_id = ${7}`;
      return await q.describe();
    }
    case "describe": {
      const q = sql`SELECT o.id, o.order_date, ${sql.decimal(sql`SUM(l.amount)`, 2)} AS total, COUNT(*) AS line_count
                    FROM orders o JOIN order_lines l ON l.order_id = o.id WHERE o.customer_id = ${7} GROUP BY o.id, o.order_date`;
      return await q.describe();
    }
    case "hidden-write-1": {
      // Starts with a comment and WITH. Inside parallel(), where a failed call would become null.
      const [r] = await parallel([() => sql`/* monthly report */ WITH k AS (SELECT 1 AS id) UPDATE order_lines SET quantity = 0 WHERE id IN (SELECT id FROM k)`]);
      return r;
    }
    case "hidden-write-2": {
      // Reads like a SELECT; the DELETE is inside the WITH clause. PostgreSQL accepts this syntax.
      return await sql`WITH gone AS (DELETE FROM order_lines WHERE id = 1 RETURNING id) SELECT COUNT(*) AS n FROM gone`;
    }
    case "change": {
      const change = await propose(sql`UPDATE order_lines SET quantity = quantity + ${1} WHERE sku = ${args.sku ?? "SKU-0042"}`);
      if (!args.apply) return { proposed: change };
      return { applied: await apply(change) };
    }
    case "estimate": {
      const q = sql`SELECT id, order_id, amount FROM order_lines WHERE quantity >= ${1}`;
      return (await q.explain()).estimatedRows;
    }
    case "big-read": {
      const rows = await sql`SELECT id, order_id, amount FROM order_lines WHERE quantity >= ${1}`.opts({ limit: 10 });
      return rows.length;
    }
    case "catalog": {
      const [schemas, tables, columns, keys] = await parallel([() => catalog.schemas(), () => catalog.tables(), () => catalog.columns("orders"), () => catalog.keys("orders")]);
      return { schemas, tables, columns, keys };
    }
    default: throw new Error(`unknown case ${args.case}`);
  }
}
