import Ajv2020 from "ajv/dist/2020.js";
import { readFileSync, writeFileSync } from "node:fs";
import { run } from "./run.mjs"; import { fakeExecutor } from "./fake-ibmi.mjs";
const ajv = new Ajv2020({ strict: false, allErrors: true });
const env = ajv.compile(JSON.parse(readFileSync("schema/run-envelope.schema.json", "utf8")));
const meta = ajv.compile(JSON.parse(readFileSync("schema/script-meta.schema.json", "utf8")));
const ok = await run({ file: "scripts/slow-system.ts", args: { top: 3 }, executor: fakeExecutor(), runsDir: "runs", quiet: true });
writeFileSync("out-slow-system.json", JSON.stringify(ok.envelope, null, 2));
writeFileSync("scripts/_b.ts", `export const meta = { name: "b", description: "b" };\nexport default async function () { for (let i = 0; i < 9; i++) await sql\`VALUES \${i}\`; }\n`);
const bad = await run({ file: "scripts/_b.ts", executor: fakeExecutor({ delay: 5 }), runsDir: "runs", quiet: true, budget: { statements: 2 } });
console.log("ok envelope valid:", env(ok.envelope), env.errors ?? "");
console.log("error envelope valid:", env(bad.envelope), env.errors ?? "", "exit", bad.exit);
for (const f of ["slow-system", "compare-ptf"]) {
  const src = readFileSync(`scripts/${f}.ts`, "utf8");
  const lit = /export const meta = (\{[\s\S]*?\n\}) satisfies ScriptMeta;/.exec(src)[1];
  console.log(f, "meta valid:", meta(new Function(`return (${lit})`)()), meta.errors ?? "");
}
console.log("bad meta rejected:", !meta({ name: "Slow System", description: "x" }));
