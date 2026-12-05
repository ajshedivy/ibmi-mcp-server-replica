export const meta = { name: "parent", description: "a change to a referenced table" };
export default async function () { return await propose(sql`UPDATE orders SET status = ${"held"} WHERE id < ${4}`); }
