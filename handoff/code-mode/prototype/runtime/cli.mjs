// node runtime/cli.mjs <file> [--args json] [--system a,b] [--resume id]
import { run } from "./run.mjs"; import { fakeExecutor, calls } from "./fake-ibmi.mjs";
const a = process.argv.slice(2), opt = (n) => { const i = a.indexOf(n); return i < 0 ? undefined : a[i + 1]; };
const r = await run({ file: a[0], args: JSON.parse(opt("--args") ?? "{}"), systems: (opt("--system") ?? "dev").split(","), resume: opt("--resume"), executor: fakeExecutor(), runsDir: "runs" });
process.stderr.write(`[fake executor: ${calls.length} statements sent]\n`);
console.log(JSON.stringify(r.envelope)); process.exit(r.exit);
