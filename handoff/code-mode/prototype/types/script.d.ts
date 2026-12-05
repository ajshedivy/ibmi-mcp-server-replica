// script.d.ts: the ambient API of an ibmi script. Ships with @ibm/ibmi-cli;
// `ibmi types sync` copies it to .ibmi/types/ beside the generated files.

type JsonSchema = { readonly [key: string]: unknown };
type Bindable = string | number | boolean | null | readonly (string | number)[];
type Row = Record<string, unknown>;

/** JSON data. The CLI reads it with every call refused, so listing scripts touches no system. */
interface ScriptMeta {
  /** kebab-case. The saved name, and the tool name when served over MCP. */
  name: string;
  /** One line: what the script finds out. */
  description: string;
  whenToUse?: string;
  /** One entry per phase() call, same titles. */
  phases?: readonly { title: string; detail?: string }[];
  /** JSON Schema of the argument; checked before the script starts. */
  args?: JsonSchema;
  /** JSON Schema of the return value; checked before it is printed. */
  returns?: JsonSchema;
  /** "many" lets --system name several systems. Default "one". */
  systems?: "one" | "many";
  /** Lower limits than the caller's; never higher. */
  budget?: { statements?: number; rows?: number; seconds?: number };
}

interface Column {
  name: string;
  type: string;
  label: string;
}

/** What every call adds to the rows it returns. JSON.stringify drops it. */
interface Provenance {
  /** The id of this call in the result's `evidence` list, such as "q3". */
  readonly ref: string;
  readonly columns: readonly Column[];
  /** True when the row limit cut the result. */
  readonly truncated: boolean;
  readonly system: string;
  readonly elapsedMs: number;
  /** True when --resume answered from the journal. */
  readonly cached: boolean;
}
type Rows<R = Row> = R[] & Provenance;

interface CallOptions {
  /** Names the call in progress output and in `evidence`. */
  label?: string;
  /** Progress group; use inside parallel() and pipeline(). */
  phase?: string;
  /** Row limit for this call. Default: the system's maxRows. */
  limit?: number;
  timeoutSeconds?: number;
}

/** A call that has not been sent yet. Await it to send it. */
interface Query<R = Row> extends PromiseLike<Rows<R>> {
  opts(options: CallOptions): Query<R>;
}

/** A checked plain name, for the places a parameter marker cannot go. */
interface Identifier {
  readonly __identifier: true;
}

interface SqlTag {
  /** Each ${value} becomes a parameter marker. An array becomes (?, ?, ...). */
  <R = Row>(strings: TemplateStringsArray, ...values: readonly (Bindable | Identifier)[]): Query<R>;
  id(...parts: string[]): Identifier;
}

/** Filled in by the generated tools.d.ts: one method per YAML tool. */
interface Tools {}

type ObjectType =
  | "ALIAS" | "CONSTRAINT" | "FUNCTION" | "INDEX" | "MASK" | "PERMISSION" | "PROCEDURE"
  | "SCHEMA" | "SEQUENCE" | "TABLE" | "TRIGGER" | "TYPE" | "VARIABLE" | "VIEW" | "XSR";

/** The CLI's built-in commands, as calls. Rows are what each command prints today. */
interface Db {
  schemas(filter?: string): Query;
  tables(schema: string, filter?: string): Query;
  columns(schema: string, table: string): Query;
  related(library: string, object: string, type?: string): Query;
  /** DDL from QSYS2.GENERATE_SQL. */
  ddl(object: string, type?: ObjectType): Promise<string>;
  /** Parses the statement and checks its tables, columns and routines. Runs nothing. */
  validate(statement: string): Promise<Row>;
}

interface SystemApi {
  readonly name: string;
  readonly host: string;
  readonly sql: SqlTag;
  readonly tools: Tools;
  tool<R = Row>(name: string, params?: Record<string, Bindable>, options?: CallOptions): Query<R>;
  readonly db: Db;
}

interface Meter {
  readonly total: number;
  spent(): number;
  remaining(): number;
}

interface Artifact {
  artifact: string;
  path: string;
  rows: number;
  columns: string[];
}

type Stage<Prev, Item, Out> = (prev: Prev, item: Item, index: number) => PromiseLike<Out> | Out;

// Calls: the default system
declare const sql: SqlTag;
declare const tools: Tools;
declare function tool<R = Row>(name: string, params?: Record<string, Bindable>, options?: CallOptions): Query<R>;
declare const db: Db;

// Other systems
declare function system(name: string): SystemApi;
/** Every system this run targets, in --system order. */
declare const systems: readonly SystemApi[];

// Control flow: same contract as the hooks of a Claude workflow script
/** Barrier: waits for all. A thunk whose call fails gives null. A bug, a refused statement or a spent budget stops the run. */
declare function parallel<T extends readonly (() => unknown)[] | []>(
  thunks: T,
): Promise<{ -readonly [K in keyof T]: T[K] extends () => infer R ? Awaited<R> | null : never }>;
/** No barrier: each item goes through every stage on its own. A stage whose call fails drops that item to null. */
declare function pipeline<I, A>(items: readonly I[], s1: Stage<I, I, A>): Promise<(A | null)[]>;
declare function pipeline<I, A, B>(items: readonly I[], s1: Stage<I, I, A>, s2: Stage<A, I, B>): Promise<(B | null)[]>;
declare function pipeline<I, A, B, C>(items: readonly I[], s1: Stage<I, I, A>, s2: Stage<A, I, B>, s3: Stage<B, I, C>): Promise<(C | null)[]>;
declare function phase(title: string): void;
declare function log(message: string): void;

// Limits and outputs
declare const budget: { readonly statements: Meter; readonly rows: Meter; readonly seconds: Meter };
/** Write rows to the run folder; the result carries only the handle. */
declare function save(name: string, rows: readonly object[], options?: { format?: "ndjson" | "csv" }): Promise<Artifact>;
/** Run a saved script as one step. One level deep. */
declare function script<T = unknown>(name: string, args?: unknown): Promise<T>;
