export const meta = {
  name: "revenue-by-region",
  description: "Revenue by region and month for one year, and the five largest customers",
  phases: [{ title: "Aggregate" }],
  args: { type: "object", required: ["year"], properties: { year: { type: "integer" } } },
} satisfies ScriptMeta;

type Month = { region: string; month: string; orders: number; revenue: string };
type Top = { id: number; name: string; revenue: string };

export default async function (args: { year: number }) {
  const from = `${args.year}-01-01`, to = `${args.year + 1}-01-01`;
  const month = sql.bucket("month", sql.id("o", "order_date"));
  const revenue = sql.decimal(sql`SUM(l.amount)`, 2);

  phase("Aggregate");
  const [byMonth, top] = await parallel([
    () => sql<Month>`
      SELECT r.name AS region, ${month} AS month, COUNT(DISTINCT o.id) AS orders, ${revenue} AS revenue
      FROM order_lines l
      JOIN orders o ON o.id = l.order_id
      JOIN customers c ON c.id = o.customer_id
      JOIN regions r ON r.id = c.region_id
      WHERE o.order_date >= ${from} AND o.order_date < ${to}
      GROUP BY 1, 2 ORDER BY 1, 2`.opts({ label: "revenue by region and month" }),
    () => sql<Top>`
      SELECT c.id, c.name, ${revenue} AS revenue
      FROM order_lines l
      JOIN orders o ON o.id = l.order_id
      JOIN customers c ON c.id = o.customer_id
      WHERE o.order_date >= ${from} AND o.order_date < ${to}
      GROUP BY c.id, c.name ORDER BY SUM(l.amount) DESC, c.id ${sql.limit(5)}`.opts({ label: "top 5 customers" }),
  ]);
  if (!byMonth || !top) throw new Error("a query failed");

  const cents: Record<string, number> = {};
  for (const r of byMonth) cents[r.region] = (cents[r.region] ?? 0) + Math.round(Number(r.revenue) * 100);
  return {
    year: args.year,
    byRegion: Object.fromEntries(Object.entries(cents).map(([k, v]) => [k, (v / 100).toFixed(2)])),
    byMonth: byMonth.map((r) => ({ region: r.region, month: r.month, orders: r.orders, revenue: r.revenue })),
    top5: top.map((r) => ({ id: r.id, name: r.name, revenue: r.revenue })),
    evidence: { byMonth: byMonth.ref, top5: top.ref },
  };
}
