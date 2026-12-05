export const meta = {
  name: "revenue-across-sources",
  description: "The same report when customers live in PostgreSQL and orders live in SQLite",
  phases: [{ title: "Load" }, { title: "Join" }],
  sources: "many",
} satisfies ScriptMeta;

type Month = { region: string; month: string; orders: number; revenue: string };
type Top = { id: number; name: string; revenue: string };

export default async function (args: { year: number; via?: "host" | "sandbox" | "sandbox-default-limit" }) {
  const pg = source("pg"), lite = source("lite");
  const from = `${args.year}-01-01`, to = `${args.year + 1}-01-01`;
  const customers = pg.sql`SELECT c.id, c.name, r.name AS region FROM customers c JOIN regions r ON r.id = c.region_id`.opts({ label: "customers with region" });
  const revenue = lite.sql`
    SELECT o.customer_id, ${lite.sql.bucket("month", lite.sql.id("o", "order_date"))} AS month,
           COUNT(DISTINCT o.id) AS orders, ${lite.sql.decimal(lite.sql`SUM(l.amount)`, 2)} AS revenue
    FROM order_lines l JOIN orders o ON o.id = l.order_id
    WHERE o.order_date >= ${from} AND o.order_date < ${to}
    GROUP BY 1, 2`.opts({ label: "revenue by customer and month" });

  phase("Load");
  if (args.via === "sandbox" || args.via === "sandbox-default-limit") {
    // The rows come into the script, then go back out to the workspace. An awaited query has a row limit; a load does not.
    const limit = args.via === "sandbox" ? 100000 : undefined;
    await local.table("customers", await customers);
    await local.table("revenue", await (limit ? revenue.opts({ limit }) : revenue));
  } else {
    // The queries are not awaited: the rows go from each source to the workspace and never enter the script.
    const loaded = await parallel([() => local.table("customers", customers), () => local.table("revenue", revenue)]);
    if (loaded.includes(null)) throw new Error("a load failed");
  }

  phase("Join");
  const money = local.sql`SUM(CAST(v.revenue AS DECIMAL(18, 2)))`;
  const byMonth = await local.sql<Month>`
    SELECT c.region, v.month, CAST(SUM(v.orders) AS BIGINT) AS orders, ${local.sql.decimal(money, 2)} AS revenue
    FROM revenue v JOIN customers c ON c.id = v.customer_id GROUP BY 1, 2 ORDER BY 1, 2`.opts({ label: "join: region and month" });
  const top = await local.sql<Top>`
    SELECT c.id, c.name, ${local.sql.decimal(money, 2)} AS revenue
    FROM revenue v JOIN customers c ON c.id = v.customer_id GROUP BY c.id, c.name ORDER BY ${money} DESC, c.id ${local.sql.limit(5)}`.opts({ label: "join: top 5" });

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
