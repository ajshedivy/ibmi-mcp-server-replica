// adapter.d.ts: what one database implements so that an Assay script can run on it.
// The runtime (sandbox, bridge, budgets, evidence, journal, propose/apply logic) is shared;
// everything in this file is per engine.

/** The portable types a value has when it crosses from an adapter to the runtime. */
type PortableType = "integer" | "decimal" | "float" | "text" | "boolean" | "date" | "timestamp" | "json" | "bytes" | "unknown";

/**
 * The wire value of each portable type. Adapters must convert to exactly this:
 *   integer   -> JS number when |v| <= 2^53-1, else a decimal string
 *   decimal   -> string with the column's scale ("10.10"), never a float
 *   float     -> JS number
 *   date      -> "YYYY-MM-DD";  timestamp -> ISO 8601 string
 *   boolean   -> true | false;  text -> string;  NULL -> null
 */
interface Column {
  name: string;
  type: PortableType;
  /** The engine's own type name, or null when the engine has none (a SQLite expression). */
  nativeType: string | null;
  /** Digits after the point, for decimals. */
  scale?: number;
  /** True when the engine gave no type and the adapter read it off the first value. */
  inferred?: boolean;
}

/** A dialect card: what an agent and the runtime need to know about an engine, as data. */
interface DialectCard {
  engine: "sqlite" | "duckdb" | "postgresql" | string;
  version: string;
  parameters: { style: "question" | "numbered" };          // ?  or  $1
  identifiers: { quote: '"' | "`" | "["; unquotedFold: "lower" | "upper" | "none" };
  limit: "limit" | "fetch-first" | "top";
  /** Where the engine keeps its own catalog. */
  catalog: string;
  features: {
    /** Column names and types of a statement without running it. */
    describe: boolean;
    /** False: an expression column has no type until a row is read. */
    describeExpressionTypes: boolean;
    /** False: DECIMAL is stored as a float. */
    exactDecimal: boolean;
    /** explain() returns a number. */
    rowEstimate: boolean;
    /** INSERT/UPDATE/DELETE ... RETURNING. */
    returning: boolean;
    /** What refuses a write on the read path. */
    readOnly: "connection" | "transaction";
    /** False: the engine runs one statement at a time, so parallel() gains nothing. */
    concurrentStatements: boolean;
  };
  /** Free text for the agent: the traps of this dialect, a few lines. */
  notes: string[];
}

/** Text in the engine's own dialect, with its own parameter markers. Produced by `render`. */
interface Rendered { text: string; canonical: string; params: unknown[]; }

interface ExecuteResult { rows: Record<string, unknown>[]; columns: Column[]; truncated: boolean; affectedRows?: number; }

/** Every error an adapter throws. `code` is the same on every engine. */
interface AssayError {
  code: "UNKNOWN_COLUMN" | "UNKNOWN_TABLE" | "SYNTAX" | "READ_ONLY" | "TYPE" | "OTHER";
  sqlstate?: string;
  /** The engine's own message. */
  message: string;
  /** 1-based character position in the statement, when the engine gives one. */
  position?: number;
  /** The real column or table names, from the engine or from the catalog. */
  candidates?: string[];
}

/** The same rows on every engine. */
interface CatalogSchema { schema: string; default: boolean; }
interface CatalogTable { schema: string; name: string; kind: "table" | "view"; rows: number | null; }
interface CatalogColumn { schema: string; table: string; name: string; position: number; type: PortableType; nativeType: string; scale?: number; nullable: boolean; default: string | null; primaryKey: boolean; }
interface CatalogKey { schema: string; table: string; kind: "primary" | "foreign" | "unique"; name: string | null; columns: string[]; references: { schema: string; table: string; columns: string[] } | null; }

interface Transaction { execute(text: string, params: unknown[]): Promise<ExecuteResult>; }

interface Adapter {
  /** The source name the script uses. */
  readonly name: string;
  readonly card: DialectCard;
  /** Per-engine SQL for the portable fragments that are not plain text substitution. `expr` appears once. */
  readonly fragments: {
    /** -> text 'YYYY', 'YYYY-MM' or 'YYYY-MM-DD'. */
    bucket(unit: "year" | "month" | "day", expr: string): string;
    /** -> a value that arrives as a fixed-scale string. */
    decimal(expr: string, scale: number): string;
  };
  /** Prepare only. Nothing runs. Throws AssayError for a statement the engine does not accept. */
  describe(text: string): Promise<Column[]>;
  /** Run on the read path. The engine itself refuses a write. Fetches at most maxRows + 1 rows. */
  execute(text: string, params: unknown[], options: { maxRows: number }): Promise<ExecuteResult>;
  /** The optimizer's estimate, without running. `estimatedRows` is null when the engine has none. */
  explain(text: string, params: unknown[]): Promise<{ estimatedRows: number | null; plan: string }>;
  catalog: {
    schemas(): Promise<CatalogSchema[]>;
    tables(schema?: string): Promise<CatalogTable[]>;
    columns(table: string): Promise<CatalogColumn[]>;
    keys(table: string): Promise<CatalogKey[]>;
  };
  /** The write path: a separate, writable connection. Commits only when `commit` is true and `fn` resolves. */
  transaction<T>(fn: (tx: Transaction) => Promise<T>, options: { commit: boolean }): Promise<T>;
  /** Only the adapter that backs the run's workspace (`local`): create or replace a table from rows in the wire format. */
  loadTable?(table: string, rows: Record<string, unknown>[], columns: Column[]): Promise<{ table: string; rows: number; columns: string[] }>;
  close(): Promise<void>;
}
