// script.d.ts: the ambient API of an Assay script. No imports, no exports: every declaration is a global.

type JsonSchema = { readonly [key: string]: unknown };
type Bindable = string | number | boolean | null | readonly (string | number)[];
type Row = Record<string, unknown>;

interface ScriptMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: readonly { title: string; detail?: string }[];
  args?: JsonSchema;
  returns?: JsonSchema;
  /** "many" lets the run configure several sources. Default "one". */
  sources?: "one" | "many";
  budget?: { statements?: number; rows?: number; seconds?: number };
}

type PortableType = "integer" | "decimal" | "float" | "text" | "boolean" | "date" | "timestamp" | "json" | "bytes" | "unknown";
interface Column { name: string; type: PortableType; nativeType: string | null; scale?: number; inferred?: boolean; }

interface Provenance {
  readonly ref: string;
  readonly columns: readonly Column[];
  readonly truncated: boolean;
  readonly source: string;
  readonly elapsedMs: number;
  readonly cached: boolean;
}
type Rows<R = Row> = R[] & Provenance;

interface CallOptions { label?: string; phase?: string; limit?: number; }
interface Estimate { estimatedRows: number | null; plan: string; }

/** A piece of SQL the adapter writes in its own dialect. */
interface Fragment { readonly __frag: unknown; }

/** A statement that has not been sent. Await it to run it. Put it inside another sql`...` to splice it. */
interface Query<R = Row> extends PromiseLike<Rows<R>> {
  opts(options: CallOptions): Query<R>;
  /** Column names and types, from a prepare. Nothing runs. */
  describe(): Promise<Column[]>;
  /** The optimizer's estimate. Nothing runs. */
  explain(): Promise<Estimate>;
}

interface SqlTag {
  <R = Row>(strings: TemplateStringsArray, ...values: readonly (Bindable | Fragment | Query<any>)[]): Query<R>;
  /** A name. Plain names are written bare, so the engine's own case rule applies; other names are quoted. */
  id(...names: string[]): Fragment;
  /** The engine's row-limit clause. */
  limit(n: number): Fragment;
  /** A date as text: 'YYYY', 'YYYY-MM' or 'YYYY-MM-DD'. */
  bucket(unit: "year" | "month" | "day", expr: Fragment | Query<any>): Fragment;
  /** An exact decimal that arrives as a fixed-scale string on every engine. */
  decimal(expr: Fragment | Query<any>, scale: number): Fragment;
}

interface CatalogSchema { schema: string; default: boolean; }
interface CatalogTable { schema: string; name: string; kind: "table" | "view"; rows: number | null; }
interface CatalogColumn { schema: string; table: string; name: string; position: number; type: PortableType; nativeType: string; scale?: number; nullable: boolean; default: string | null; primaryKey: boolean; }
interface CatalogKey { schema: string; table: string; kind: "primary" | "foreign" | "unique"; name: string | null; columns: string[]; references: { schema: string; table: string; columns: string[] } | null; }
interface Catalog {
  schemas(): Query<CatalogSchema>;
  tables(schema?: string): Query<CatalogTable>;
  columns(table: string): Query<CatalogColumn>;
  keys(table: string): Query<CatalogKey>;
}

interface DialectCard {
  engine: string;
  version: string;
  parameters: { style: "question" | "numbered" };
  identifiers: { quote: string; unquotedFold: "lower" | "upper" | "none" };
  limit: "limit" | "fetch-first" | "top";
  catalog: string;
  features: { describe: boolean; describeExpressionTypes: boolean; exactDecimal: boolean; rowEstimate: boolean; returning: boolean; readOnly: "connection" | "transaction"; concurrentStatements: boolean };
  notes: string[];
}

interface Source {
  readonly name: string;
  readonly card: DialectCard;
  readonly sql: SqlTag;
  readonly catalog: Catalog;
}

interface Loaded { table: string; rows: number; columns: string[]; }
/** A DuckDB that lives as long as the run. Nothing in it reaches a source. */
interface Local {
  readonly sql: SqlTag;
  /** Rows the script holds, or a query that was not awaited: then the rows go from the source to the workspace directly. */
  table(name: string, rows: readonly object[] | Query<any>): Promise<Loaded>;
}

interface Change {
  token: string;
  source: string;
  verb: "INSERT" | "UPDATE" | "DELETE";
  table: string;
  statement: string;
  params: unknown[];
  affected: number;
  sample: { before: Row[]; after: Row[] };
  approved: boolean;
}
interface Applied { token: string; affected: number; committed: true; }

interface Meter { readonly total: number; spent(): number; remaining(): number; }
interface Artifact { artifact: string; path: string; rows: number; columns: string[]; }
type Stage<Prev, Item, Out> = (prev: Prev, item: Item, index: number) => PromiseLike<Out> | Out;

// The default source
declare const sql: SqlTag;
declare const catalog: Catalog;
// Other sources, and the run's own workspace
declare function source(name: string): Source;
declare const sources: readonly Source[];
declare const local: Local;
// Writes: a change is proposed, reported, and applied only with approval
declare function propose(statement: Query<any>): Promise<Change>;
declare function apply(change: Change): Promise<Applied>;
// Control flow
declare function parallel<T extends readonly (() => unknown)[] | []>(
  thunks: T,
): Promise<{ -readonly [K in keyof T]: T[K] extends () => infer R ? Awaited<R> | null : never }>;
declare function pipeline<I, A>(items: readonly I[], s1: Stage<I, I, A>): Promise<(A | null)[]>;
declare function pipeline<I, A, B>(items: readonly I[], s1: Stage<I, I, A>, s2: Stage<A, I, B>): Promise<(B | null)[]>;
declare function phase(title: string): void;
declare function log(message: string): void;
// Limits and outputs
declare const budget: { readonly statements: Meter; readonly rows: Meter; readonly seconds: Meter };
declare function save(name: string, rows: readonly object[]): Promise<Artifact>;
