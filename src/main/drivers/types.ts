import type { ConnectionType } from '../../shared/domain'
import type { MongoCommand } from './mongo/command'
import type { ColumnMeta, QueryResult, EditableResult, RowEdit, TableChanges } from '../../shared/query'
import type {
  DbObject, ObjectRef, ColumnInfo, Relationship,
  TableInfo, ColumnDetail, IndexInfo, ForeignKeyInfo, ConstraintInfo, TableSize
} from '../../shared/schema'
export type { ColumnMeta, QueryResult, EditableResult, RowEdit }
export type { DbObject, ObjectRef, ColumnInfo, Relationship }
export type { TableInfo, ColumnDetail, IndexInfo, ForeignKeyInfo, ConstraintInfo, TableSize }

/** A batch of changes against one table, sent from the renderer to a driver. */
export interface TableEdits extends TableChanges {
  table: { schema: string | null; name: string }
}

/** How many rows a committed batch changed, added and removed. */
export interface AppliedEdits {
  updated: number
  inserted: number
  deleted: number
}

/** Everything a driver needs to open a connection. Password is resolved by main from the secret store. */
export interface ConnectParams {
  id: string
  type: ConnectionType
  host: string
  port: number
  username: string
  password: string | null
  database: string
  ssl: boolean
  /** Mongo only: authentication database ('' / absent = driver default). */
  authSource?: string
  /** Mongo only: replica set name ('' / absent = direct connection). */
  replicaSet?: string
  /** True when host/port are the local end of an SSH tunnel rather than the server itself. */
  tunneled?: boolean
}

export interface RunOptions {
  /** Hard cap on returned rows; the driver applies it and sets `truncated`. */
  maxRows: number
  /** Caller-supplied id so an in-flight query can be cancelled. */
  queryId: string
  /** When true, the driver ALSO enforces read-only at the server (defense-in-depth). */
  readOnly: boolean
}

/** A query to run: SQL text for relational drivers, a structured command for Mongo. */
export type QueryRequest =
  | { kind: 'sql'; sql: string }
  | { kind: 'mongo'; command: MongoCommand }

/** The contract every concrete driver (Plan 3b) implements. */
export interface DatabaseDriver {
  readonly type: ConnectionType
  /** Open a throwaway connection, verify it works, close it. Throws on failure. */
  testConnection(params: ConnectParams): Promise<void>
  /** Open and pool a connection keyed by params.id. Idempotent. */
  connect(params: ConnectParams): Promise<void>
  /** Close the pooled connection for this id (no-op if absent). */
  disconnect(id: string): Promise<void>
  /** Execute a request against the pooled connection, returning a normalized result. */
  runQuery(id: string, request: QueryRequest, opts: RunOptions): Promise<QueryResult>
  /** Best-effort cancellation of an in-flight query by its RunOptions.queryId. */
  cancel(id: string, queryId: string): Promise<void>
  /** Apply staged changes to one table in a single transaction: row deletes, then cell
   *  edits, then new rows. Each DELETE/UPDATE must affect exactly one row or the whole
   *  batch rolls back (Mongo has no transaction — see its driver). Refuses when readOnly. */
  applyEdits(id: string, edits: TableEdits, opts: { readOnly: boolean }): Promise<AppliedEdits>
  /** List the databases (MySQL) / schemas (Postgres) / databases (Mongo) the
   *  connection can see — names only, for autocomplete. System ones are excluded. */
  listDatabases(id: string): Promise<string[]>
  /** List user tables/views/collections visible on this connection. */
  listObjects(id: string): Promise<DbObject[]>
  /** Describe an object's columns/fields. */
  describeObject(id: string, ref: ObjectRef): Promise<ColumnInfo[]>
  /** Declared foreign-key relationships between user tables (origin always 'declared'). Empty for
   *  engines without foreign keys (Mongo). For the schema diagram. */
  listRelationships(id: string): Promise<Relationship[]>
  /** Full structure of one table/collection for the "Table info" tab: detailed columns, indexes,
   *  foreign keys (both directions), constraints, and approximate size. Sections an engine lacks
   *  (e.g. Mongo foreign keys/constraints) come back empty. */
  describeTableInfo(id: string, ref: ObjectRef): Promise<TableInfo>
  /** Run a parameterized, READ-ONLY SELECT and return object-mode rows (named columns).
   *  Optional — only the SQL drivers implement it; used by the Telescope inspector, which
   *  needs safe bind parameters and named fields (not runQuery's positional arrays). */
  queryRaw?(id: string, sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>
}
