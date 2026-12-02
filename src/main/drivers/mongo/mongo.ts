import { MongoClient } from 'mongodb'
import type { Document, Filter, Sort, UpdateFilter } from 'mongodb'
import { EJSON } from 'bson'
import type { DatabaseDriver, ConnectParams, RunOptions, QueryRequest, QueryResult, DbObject, ObjectRef, ColumnInfo, TableEdits, AppliedEdits, Relationship, TableInfo, ColumnDetail, IndexInfo, TableSize } from '../types'
import type { MongoCommand } from './command'
import { isMongoCommandWrite } from './command'
import { normalizeFind, normalizeScalar, normalizeValues, normalizeWriteResult } from './normalize'
import { inferFieldTypes } from './infer'

/** Cap a user-supplied find limit at maxRows+1 — the +1 lets normalizeFind detect
 *  truncation. Mongo treats limit 0 as "no limit", so 0/undefined fall to the cap. */
export function boundedFindLimit(userLimit: number | undefined, maxRows: number): number {
  return userLimit ? Math.min(userLimit, maxRows + 1) : maxRows + 1
}

/** Bound an aggregate's fetch with a terminal $limit, like find — except $out/$merge
 *  pipelines: those stages must stay terminal, and they emit no row output anyway. */
export function boundedPipeline(cmd: MongoCommand, maxRows: number): Record<string, unknown>[] {
  const pipeline = cmd.pipeline ?? []
  return isMongoCommandWrite(cmd) ? pipeline : [...pipeline, { $limit: maxRows + 1 }]
}

/** Build a mongodb:// connection string. Exported for unit tests. */
export function buildMongoUri(p: ConnectParams): string {
  const auth = p.username ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password ?? '')}@` : ''
  const opts = new URLSearchParams()
  if (p.ssl) opts.set('tls', 'true')
  if (p.authSource) opts.set('authSource', p.authSource)
  // Through an SSH tunnel only the forwarded server is reachable. A replica-set member would
  // otherwise hand the driver its other members' addresses, none of which answer from here,
  // and server selection would time out: talk to this one server and nothing else.
  if (p.tunneled) opts.set('directConnection', 'true')
  else if (p.replicaSet) opts.set('replicaSet', p.replicaSet)
  const qs = opts.toString()
  // The connection-string grammar requires the `/` before `?options` even without a db.
  const path = p.database ? `/${encodeURIComponent(p.database)}` : qs ? '/' : ''
  return `mongodb://${auth}${p.host}:${p.port}${path}${qs ? `?${qs}` : ''}`
}

/** Mongo's bare "Authentication failed." usually means the user is defined in a
 *  different database — when no Auth source is set, auth runs against the URI's
 *  database, so surface the remedy instead of the riddle. */
export function withAuthSourceHint(e: unknown, p: ConnectParams): Error {
  const msg = e instanceof Error ? e.message : String(e)
  if (/authentication failed/i.test(msg) && !p.authSource && p.database) {
    return new Error(
      `${msg} Without an Auth source, authentication runs against '${p.database}' — ` +
      `if the user is defined elsewhere, set Auth source (commonly 'admin').`,
      { cause: e }
    )
  }
  return e instanceof Error ? e : new Error(msg, { cause: e })
}

/** True for mongo authorization failures (code 13 Unauthorized / auth-required messages). */
export function isAuthError(e: unknown): boolean {
  if ((e as { code?: unknown })?.code === 13) return true
  const msg = e instanceof Error ? e.message : String(e)
  return /not authorized|unauthorized|requires authentication/i.test(msg)
}

/** Databases every mongod carries; hidden in browse-all like SQL system schemas.
 *  Reach them by setting the connection's Database or via db.getSiblingDB("admin"). */
const MONGO_SYSTEM_DBS = new Set(['admin', 'config', 'local'])

// Server-selection + initial-connect timeout. Restores MongoDB's own 30s default
// (the app previously overrode it down to 10s) so connections across the globe —
// high latency, slow replica-set discovery — don't give up before the round-trips
// complete. A higher ceiling costs nothing on fast links; it only delays the error
// when a server genuinely can't be reached.
const MONGO_CONNECT_TIMEOUT_MS = 30_000

interface OpenConnection {
  client: MongoClient
  /** The connection's configured database ('' = none → browse all databases). */
  database: string
}

/** MongoDB driver. Read-only is enforced upstream by the command guard (no SQL-style RO txn). */
export class MongoDriver implements DatabaseDriver {
  readonly type = 'mongodb' as const
  private conns = new Map<string, OpenConnection>()

  private newClient(p: ConnectParams): MongoClient {
    return new MongoClient(buildMongoUri(p), {
      serverSelectionTimeoutMS: MONGO_CONNECT_TIMEOUT_MS,
      connectTimeoutMS: MONGO_CONNECT_TIMEOUT_MS
    })
  }

  async testConnection(p: ConnectParams): Promise<void> {
    const client = this.newClient(p)
    try {
      await client.connect()
      await client.db().command({ ping: 1 })
    } catch (e) {
      throw withAuthSourceHint(e, p)
    } finally {
      await client.close()
    }
  }

  async connect(p: ConnectParams): Promise<void> {
    if (this.conns.has(p.id)) return
    const client = this.newClient(p)
    try {
      await client.connect()
    } catch (e) {
      await client.close().catch(() => {})
      throw withAuthSourceHint(e, p)
    }
    this.conns.set(p.id, { client, database: p.database })
  }

  async disconnect(id: string): Promise<void> {
    const conn = this.conns.get(id)
    if (conn) {
      this.conns.delete(id)
      await conn.client.close()
    }
  }

  async applyEdits(id: string, edits: TableEdits, opts: { readOnly: boolean }): Promise<AppliedEdits> {
    if (opts.readOnly) throw new Error('Connection is read-only: edits are blocked')
    if (!edits.table.schema) throw new Error('No database for the edit target')
    const { client } = this.require(id)
    const coll = client.db(edits.table.schema).collection(edits.table.name)
    // No multi-document transaction (standalone mongod doesn't support them): apply each
    // operation in turn. $set is idempotent, so re-committing cell edits after a partial
    // failure is safe — but a delete or insert that already went through is not, so those
    // run last and a failure then says how much was written.
    let updated = 0
    for (const row of edits.rows) {
      // EJSON round-trip: the _id comes back from the result as { $oid: … } / a scalar,
      // and an edited value may be an EJSON wrapper too — deserialize both to real BSON.
      const filter = EJSON.deserialize(row.key) as Filter<Document>
      const update = { $set: EJSON.deserialize(row.set) as Document }
      const res = await coll.updateOne(filter, update)
      if (res.matchedCount !== 1) {
        throw new Error(`Edit matched ${res.matchedCount} documents (expected exactly one) — the document may have changed; refresh and retry`)
      }
      updated += res.matchedCount
    }
    let deleted = 0
    let inserted = 0
    try {
      for (const key of edits.deletes ?? []) {
        const res = await coll.deleteOne(EJSON.deserialize(key) as Filter<Document>)
        if (res.deletedCount !== 1) {
          throw new Error(`Delete matched ${res.deletedCount} documents (expected exactly one) — the document may have changed`)
        }
        deleted += res.deletedCount
      }
      for (const values of edits.inserts ?? []) {
        await coll.insertOne(EJSON.deserialize(values) as Document)
        inserted++
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (deleted + inserted === 0) throw new Error(`${msg}; refresh and retry`)
      throw new Error(`${msg}. ${deleted} deleted and ${inserted} inserted before this failed — refresh before retrying, or those would be applied twice`)
    }
    return { updated, inserted, deleted }
  }

  async runQuery(id: string, request: QueryRequest, opts: RunOptions): Promise<QueryResult> {
    if (request.kind !== 'mongo') throw new Error('MongoDriver handles only Mongo requests')
    const { client, database } = this.require(id)
    const cmd = request.command
    // cmd.database (shell: db.getSiblingDB) overrides the connection default. With
    // neither, the driver would silently target a db literally named 'test' — refuse.
    if (!database && !cmd.database) {
      throw new Error(
        `This connection has no default database — target one explicitly, ` +
        `e.g. db.getSiblingDB("mydb").${cmd.collection}.${cmd.op}(...) ` +
        `(or add "database": "mydb" in raw JSON mode)`
      )
    }
    const coll = client.db(cmd.database).collection(cmd.collection)
    // Editable target for a real single-collection read (find/findOne). The effective db
    // is cmd.database (getSiblingDB) else the connection default — always set here, since
    // the no-default-db case was refused above.
    const editTable = { schema: cmd.database ?? database ?? null, name: cmd.collection }
    const start = Date.now()
    const ms = (): number => Date.now() - start
    // Tag every server op with the queryId so cancel() can find it via $currentOp.
    // Comments propagate to getMore, so long cursor reads stay killable too.
    const comment = opts.queryId

    switch (cmd.op) {
      case 'find': {
        const cursor = coll.find(cmd.filter as Filter<Document> ?? {}, {
          projection: cmd.projection,
          sort: cmd.sort as Sort | undefined,
          skip: cmd.skip,
          // A user limit above maxRows would fetch it all before normalize caps the
          // display — bound the cursor itself.
          limit: boundedFindLimit(cmd.limit, opts.maxRows),
          maxTimeMS: 30_000,
          comment
        })
        return normalizeFind(await cursor.toArray(), opts.maxRows, ms(), editTable)
      }
      case 'findOne': {
        const doc = await coll.findOne(cmd.filter as Filter<Document> ?? {}, { projection: cmd.projection, comment })
        return normalizeFind(doc ? [doc] : [], opts.maxRows, ms(), editTable)
      }
      case 'aggregate':
        return normalizeFind(await coll.aggregate(boundedPipeline(cmd, opts.maxRows), { maxTimeMS: 30_000, comment }).toArray(), opts.maxRows, ms())
      case 'count':
      case 'countDocuments':
        return normalizeScalar('count', await coll.countDocuments(cmd.filter as Filter<Document> ?? {}, { maxTimeMS: 30_000, comment }), ms())
      case 'distinct':
        return normalizeValues('value', await coll.distinct(cmd.field ?? '_id', cmd.filter as Filter<Document> ?? {}, { comment }), opts.maxRows, ms())
      case 'insertOne':
        return normalizeWriteResult(await coll.insertOne(cmd.document as Document ?? {}, { comment }), ms())
      case 'insertMany':
        return normalizeWriteResult(await coll.insertMany((cmd.documents ?? []) as Document[], { comment }), ms())
      case 'updateOne':
        return normalizeWriteResult(await coll.updateOne(cmd.filter as Filter<Document> ?? {}, cmd.update as UpdateFilter<Document> ?? {}, { comment }), ms())
      case 'updateMany':
        return normalizeWriteResult(await coll.updateMany(cmd.filter as Filter<Document> ?? {}, cmd.update as UpdateFilter<Document> ?? {}, { comment }), ms())
      case 'replaceOne':
        return normalizeWriteResult(await coll.replaceOne(cmd.filter as Filter<Document> ?? {}, cmd.replacement as Document ?? {}, { comment }), ms())
      case 'deleteOne':
        return normalizeWriteResult(await coll.deleteOne(cmd.filter as Filter<Document> ?? {}, { comment }), ms())
      case 'deleteMany':
        return normalizeWriteResult(await coll.deleteMany(cmd.filter as Filter<Document> ?? {}, { comment }), ms())
    }
  }

  async cancel(id: string, queryId: string): Promise<void> {
    // Defense-in-depth: queryId goes into a $match value — never let a non-string
    // (e.g. an operator object) widen the match beyond the one tagged op.
    if (typeof queryId !== 'string' || queryId === '') return
    const conn = this.conns.get(id)
    if (!conn) return
    const admin = conn.client.db('admin')
    // runQuery comment-tags ops with their queryId (4.4+ servers; getMore inherits
    // the comment). On mongod, users can view/kill their OWN ops without the
    // inprog/killop privileges — but managed tiers (e.g. Atlas free) refuse
    // $currentOp outright, and mongos needs real privileges and cannot kill
    // writes spanning shards. Best-effort like pg/mysql, with one caveat: an op
    // idle between getMore batches is invisible to $currentOp, so a cancel in
    // that window finds nothing (the next click retries).
    try {
      const ops = await admin
        .aggregate([{ $currentOp: {} }, { $match: { 'command.comment': queryId } }])
        .toArray()
      await Promise.all(ops.map((op) => admin.command({ killOp: 1, op: op.opid })))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new Error(
        `Could not cancel: ${msg}. The server refused $currentOp/killOp (or the request failed) — reads still stop at their 30s time limit.`,
        { cause: e }
      )
    }
  }

  private require(id: string): OpenConnection {
    const conn = this.conns.get(id)
    if (!conn) throw new Error(`Connection '${id}' is not open`)
    return conn
  }

  async listDatabases(id: string): Promise<string[]> {
    const { client } = this.require(id)
    try {
      const { databases } = await client.db('admin').admin().listDatabases({ nameOnly: true })
      return databases.map((d) => d.name).filter((n) => !MONGO_SYSTEM_DBS.has(n))
    } catch {
      // A single-db connection may lack the admin privilege — not fatal for a hint.
      return []
    }
  }

  async listObjects(id: string): Promise<DbObject[]> {
    const { client, database } = this.require(id)
    if (database) {
      const cols = await client.db().listCollections({}, { nameOnly: true }).toArray()
      return cols
        .map((c) => ({ schema: null, name: c.name, kind: 'collection' as const }))
        .sort((a, b) => a.name.localeCompare(b.name))
    }
    // No database configured — browse every database (the driver would otherwise
    // silently default to 'test'). Databases group in the tree like SQL schemas.
    let names: string[]
    try {
      const { databases } = await client.db('admin').admin().listDatabases({ nameOnly: true })
      names = databases.map((d) => d.name).filter((n) => !MONGO_SYSTEM_DBS.has(n))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      // Only a privilege problem is fixed by picking a database — other failures
      // (network, timeout) would hit single-db mode just the same.
      const hint = isAuthError(e) ? ' Set a Database on the connection to browse one directly.' : ''
      throw new Error(`Could not list databases (${msg}).${hint}`, { cause: e })
    }
    const perDb = await Promise.all(
      names.map(async (name) => {
        const cols = await client.db(name).listCollections({}, { nameOnly: true }).toArray()
        return cols.map((c) => ({ schema: name, name: c.name, kind: 'collection' as const }))
      })
    )
    return perDb.flat().sort((a, b) =>
      a.schema === b.schema ? a.name.localeCompare(b.name) : (a.schema ?? '').localeCompare(b.schema ?? '')
    )
  }

  async describeObject(id: string, ref: ObjectRef): Promise<ColumnInfo[]> {
    const { client } = this.require(id)
    const sample = await client.db(ref.schema ?? undefined).collection(ref.name).findOne({})
    return inferFieldTypes(sample as Record<string, unknown> | null)
  }

  // MongoDB has no foreign keys; relationships are implicit. The schema diagram falls back to
  // naming-inference (renderer-side) for Mongo.
  async listRelationships(_id: string): Promise<Relationship[]> {
    return []
  }

  async describeTableInfo(id: string, ref: ObjectRef): Promise<TableInfo> {
    const { client } = this.require(id)
    const db = client.db(ref.schema ?? undefined)
    const coll = db.collection(ref.name)

    // "Columns" = the fields inferred from one sampled document; `_id` is the implicit key.
    const sample = await coll.findOne({})
    const columns: ColumnDetail[] = inferFieldTypes(sample as Record<string, unknown> | null).map((c) => ({
      ...c, default: null, primaryKey: c.name === '_id'
    }))

    // Indexes: key field names in declaration order; `_id_` is the primary. A string key value
    // (e.g. 'text', '2dsphere') is the index method; a numeric direction (1/-1) leaves it null.
    const raw = (await coll.indexes()) as { name?: string; key?: Record<string, unknown>; unique?: boolean }[]
    const indexes: IndexInfo[] = raw.map((ix) => {
      const entries = Object.entries(ix.key ?? {})
      const special = entries.map(([, v]) => v).find((v) => typeof v === 'string')
      return {
        name: String(ix.name ?? ''),
        columns: entries.map(([k]) => k),
        unique: !!ix.unique,
        primary: ix.name === '_id_',
        method: special != null ? String(special) : null
      }
    })

    const rowEstimate = await coll.estimatedDocumentCount().catch(() => null)
    let bytes: number | null = null
    try {
      const stats = (await db.command({ collStats: ref.name })) as { size?: number; storageSize?: number }
      bytes = typeof stats.size === 'number' ? stats.size : typeof stats.storageSize === 'number' ? stats.storageSize : null
    } catch {
      bytes = null
    }
    const size: TableSize = { rowEstimate: typeof rowEstimate === 'number' ? rowEstimate : null, bytes }

    // No foreign keys / constraints in MongoDB.
    return { ref, columns, indexes, foreignKeys: [], referencedBy: [], constraints: [], size }
  }
}
