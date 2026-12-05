// Shared by the adapters and the runtime: rendering of portable SQL, wire values, errors.
export const PLAIN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX = BigInt(Number.MAX_SAFE_INTEGER);

export class AssayError extends Error {
  constructor(o) { super(o.message); this.name = "AssayError"; Object.assign(this, o); }
}

/** parts: (string | {p: value} | {f: name, args: [...]})[] -> { text, canonical, params } */
export function render(adapter, parts) {
  const params = []; let n = 0; const card = adapter.card;
  const q = card.identifiers.quote, qEnd = q === "[" ? "]" : q;
  const ident = (names) => names.map((x) => PLAIN.test(x) ? x : q + String(x).replaceAll(qEnd, qEnd + qEnd) + qEnd).join(".");
  const walk = (ps) => {
    let nat = "", can = "";
    for (const part of ps) {
      if (typeof part === "string") { nat += part; can += part; }
      else if ("p" in part) { params.push(part.p); nat += card.parameters.style === "numbered" ? `$${++n}` : "?"; can += "?"; }
      else {
        const { f, args } = part;
        if (f === "id") { nat += ident(args); can += `{id ${args.join(".")}}`; }
        else if (f === "limit") {
          const k = Number(args[0]);
          if (!Number.isInteger(k) || k < 0) throw new AssayError({ code: "OTHER", message: "sql.limit: not a whole number" });
          nat += card.limit === "fetch-first" ? `FETCH FIRST ${k} ROWS ONLY` : `LIMIT ${k}`; can += `{limit ${k}}`;
        }
        else if (f === "bucket") { const [a, b] = walk(args[1]); nat += adapter.fragments.bucket(args[0], a); can += `{bucket ${args[0]} ${b}}`; }
        else if (f === "decimal") { const [a, b] = walk(args[0]); nat += adapter.fragments.decimal(a, Number(args[1])); can += `{decimal ${b} ${args[1]}}`; }
        else throw new AssayError({ code: "OTHER", message: `unknown fragment ${f}` });
      }
    }
    return [nat, can];
  };
  const [nat, can] = walk(parts);
  const squash = (s) => s.replace(/\s+/g, " ").trim();
  return { text: squash(nat), canonical: squash(can), params };
}

/** The wire value of a portable type (see adapter.d.ts). */
export function wire(v, col) {
  if (v === null || v === undefined) return null;
  const int = (x) => { let b; try { b = typeof x === "bigint" ? x : BigInt(x); } catch { return x; } return b <= MAX && b >= -MAX ? Number(b) : b.toString(); };
  switch (col.type) {
    case "integer": return typeof v === "number" ? v : int(v);
    case "decimal": return typeof v === "number" ? (col.scale !== undefined ? v.toFixed(col.scale) : String(v)) : String(v);
    case "float": return Number(v);
    case "date": return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
    case "timestamp": return v instanceof Date ? v.toISOString() : String(v);
    case "boolean": return v === true || v === 1 || v === 1n || v === "t" || v === "true";
    default: return typeof v === "bigint" ? int(v) : v;
  }
}
export const wireRows = (rows, columns) => rows.map((r) => Object.fromEntries(columns.map((c) => [c.name, wire(r[c.name], c)])));

/** Fill in types the engine did not give, from the first non-null value of each column. */
export function inferUnknown(columns, rows) {
  for (const c of columns) if (c.type === "unknown") {
    const v = rows.find((r) => r[c.name] !== null && r[c.name] !== undefined)?.[c.name];
    c.type = typeof v === "bigint" ? "integer" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "float") : typeof v === "string" ? "text" : typeof v === "boolean" ? "boolean" : "unknown";
    c.inferred = true;
  }
  return columns;
}

export const splitName = (table, defaultSchema) => { const p = String(table).split("."); return p.length > 1 ? { schema: p[0], table: p[1] } : { schema: defaultSchema, table: p[0] }; };
