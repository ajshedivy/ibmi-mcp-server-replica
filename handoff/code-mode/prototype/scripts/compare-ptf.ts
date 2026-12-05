export const meta = {
  name: "compare-ptf-groups",
  description: "PTF group levels that differ between the targeted systems",
  phases: [{ title: "Read", detail: "PTF groups on every system" }],
  systems: "many",
} satisfies ScriptMeta;

interface Group {
  PTF_GROUP_NAME: string;
  PTF_GROUP_LEVEL: number;
  PTF_GROUP_STATUS: string;
}

export default async function () {
  phase("Read");
  const perSystem = await pipeline(systems, (s) =>
    s.sql<Group>`
      SELECT PTF_GROUP_NAME, PTF_GROUP_LEVEL, PTF_GROUP_STATUS
      FROM QSYS2.GROUP_PTF_INFO`.opts({ label: `groups ${s.name}` }),
  );

  const levels = new Map<string, Record<string, number>>();
  perSystem.forEach((rows, i) => {
    for (const g of rows ?? []) {
      const entry = levels.get(g.PTF_GROUP_NAME) ?? {};
      entry[systems[i].name] = Math.max(entry[systems[i].name] ?? 0, g.PTF_GROUP_LEVEL);
      levels.set(g.PTF_GROUP_NAME, entry);
    }
  });

  return [...levels]
    .filter(([, bySystem]) => new Set(systems.map((s) => bySystem[s.name] ?? null)).size > 1)
    .map(([group, bySystem]) => ({ group, ...bySystem }));
}
