export const meta = { name: "naive", description: "the same question in one dialect" };
export default async function (args: { from: string; to: string }) {
  return await sql`SELECT date_trunc('month', o.order_date) AS month, SUM(l.amount) AS revenue FROM order_lines l JOIN orders o ON o.id = l.order_id
    WHERE o.order_date >= ${args.from} AND o.order_date < ${args.to} GROUP BY 1 ORDER BY 1 LIMIT 1`;
}
