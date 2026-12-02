import { ipcMain, clipboard, dialog, BrowserWindow, app, shell, net } from 'electron'
import { checkForUpdate } from './update-check'
import type { ChannelName, Req, Res } from '../shared/ipc'
import type { ConnectionConfig } from '../shared/domain'
import { ok, err, type Result } from '../shared/result'
import { openDb } from './persistence/db'
import { safeStorageEncryptor, makeSecretStore, resolveTestPassword } from './persistence/secrets'
import * as conns from './persistence/connections'
import * as groups from './persistence/groups'
import * as hist from './persistence/history'
import * as saved from './persistence/saved-queries'
import * as sess from './persistence/session'
import * as settings from './persistence/settings'
import { DriverManager } from './drivers/registry'
import { PostgresDriver } from './drivers/sql/postgres'
import { MySqlDriver } from './drivers/sql/mysql'
import { MongoDriver } from './drivers/mongo/mongo'
import { runUserQuery, PAGE_SIZE } from './query-service'
import * as telescope from './telescope/telescope-service'
import { TelescopeTailManager } from './telescope/tail'
import { ResultCache } from './query-cache'
import { SshTunnelManager } from './ssh/tunnel-manager'
import { connectVia, disconnectVia, openTunnel } from './connection-runtime'
import { buildConnectParams } from './drivers/params'
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'fs'
import { basename, dirname, join } from 'path'
import { buildExport, applyPlan, type ImportPlan } from './persistence/connection-transfer'
import { parseImportFile } from './persistence/import-sources'
import { detectImports, type DetectedPlan } from './persistence/import-detect'
import type { ImportPreview } from '../shared/transfer'
import { TRANSFER_EXTENSION } from '../shared/transfer'
import { randomUUID } from 'crypto'
import { execFile } from 'child_process'
import { EngineHost } from './llm/engine-host'
import { MODEL_CATALOG } from './llm/catalog'
import { listLocalModels, deleteLocalModel, downloadModel } from './llm/models'
import { buildSchemaContext } from './llm/schema-context'
import { buildSystemPrompt } from './llm/system-prompt'
import { relevantTables, rankRepoFiles, buildRepoContext, expandWithJoinTables } from './llm/repo-context'
import { scanRepoFiles, readRepoFile } from './llm/repo-scan'
import * as llm from './persistence/llm'
import * as ssm from './persistence/ssm-tunnels'
import { SsmRunner } from './ssm/runner'
import { runAws, listAwsProfiles, parseArn, parseInstances, parseInstanceNames, nameInstances, INSTANCE_NAMES_QUERY } from './ssm/aws'
import { getModelsDir, getDataDir } from './persistence/paths'
import { engineRootFor, engineBinsDir, isEngineInstalledAt, downloadAndExtractEngine, engineTarballUrl, ENGINE_NLC_VERSION, type FetchLike } from './llm/engine-install'
import type { LlmTokenEvent, LlmDownloadEvent, LlmContextEvent, EngineDownloadEvent } from '../shared/ipc'
import type { TelescopeNewEntriesEvent } from '../shared/telescope'

const drivers = new DriverManager()
drivers.register(new PostgresDriver())
drivers.register(new MySqlDriver('mysql'))
drivers.register(new MySqlDriver('mariadb'))
drivers.register(new MongoDriver())

// When a tunnel drops, evict the connection's now-stale driver pool (still bound to
// the closed local forwarder port) so the next query re-dials the tunnel and re-pools.
const tunnels = new SshTunnelManager({ onDrop: (connId) => void drivers.disconnectAll(connId) })
const engine = new EngineHost()
const activeGenerations = new Map<string, AbortController>()
// Retains full result sets (LRU-bounded) so the grid can page more rows on scroll without re-querying.
const resultCache = new ResultCache()

// SSM tunnel processes. Output/status are broadcast to every window (they aren't tied to a request).
const broadcastSsm = (channel: 'ssm:output' | 'ssm:status', payload: unknown): void => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send(channel, payload)
}
const ssmRunner = new SsmRunner(
  (id, chunk) => broadcastSsm('ssm:output', { id, chunk }),
  (id, running, code) => broadcastSsm('ssm:status', { id, running, code }),
  // The forward is now accepting connections → tell the renderer (it refreshes a linked connection).
  (id) => broadcastSsm('ssm:status', { id, running: true, ready: true })
)

// Telescope live-tail: one poller per subscribed connection pushes new entries to every window.
const broadcastTelescope = (payload: TelescopeNewEntriesEvent): void => {
  for (const w of BrowserWindow.getAllWindows()) if (!w.webContents.isDestroyed()) w.webContents.send('telescope:new-entries', payload)
}
const telescopeTail = new TelescopeTailManager({
  emit: broadcastTelescope,
  fetchSince: async (connectionId, lastSequence) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) return []
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return telescope.tailSince(driver, c.id, lastSequence)
  }
})

/** Close every live SSH tunnel — called on app quit. */
export function closeAllTunnels(): Promise<void> {
  return tunnels.closeAll()
}

/** Stop every Telescope live-tail poller — called on app quit. */
export function stopTelescopeTails(): void {
  telescopeTail.stopAll()
}

/** Stop the LLM engine subprocess (frees native memory) — called on app quit. */
export function unloadLlm(): Promise<void> {
  engine.kill()
  return Promise.resolve()
}

/** Kill every running SSM tunnel process — called on app quit. */
export function stopAllSsmTunnels(): void {
  ssmRunner.stopAll()
}

/** Persist the SSH secrets the user typed this save, keyed `ssh:<hopId>`. Blank
 *  ones are absent from the map (the renderer only sends typed values) → keep existing. */
function writeSshSecrets(secrets: ReturnType<typeof makeSecretStore>, connId: string, sshSecrets?: Record<string, string>): void {
  if (!sshSecrets) return
  for (const [hopId, value] of Object.entries(sshSecrets)) {
    if (value !== '') secrets.setSecret(connId, `ssh:${hopId}`, value)
  }
}

/** Connect a connection's driver through its SSH tunnel (if enabled), resolving
 *  hop secrets from the store. */
function connectStored(driver: ReturnType<DriverManager['get']>, config: ConnectionConfig, secrets: ReturnType<typeof makeSecretStore>): Promise<void> {
  return connectVia(driver, config, {
    tunnels,
    readFile: (p) => readFileSync(p),
    getHopSecret: (hopId) => secrets.getSecret(config.id, `ssh:${hopId}`),
    dbPassword: secrets.getPassword(config.id)
  })
}

/** The file chosen via connections.importPick, held here (never sent to the renderer)
 *  until connections.import commits it. */
let pendingImport: ImportPlan | null = null

function importPreview(fileName: string, plan: ImportPlan): ImportPreview {
  return {
    fileName, connections: plan.connections.length, groups: plan.groups.length,
    hasSecrets: plan.secrets.kind === 'encrypted', source: plan.source, keychainSecrets: plan.secrets.kind === 'keychain',
    openSecrets: plan.secrets.kind === 'plain' ? Object.keys(plan.secrets.payload).length : 0,
    skipped: plan.skipped, notes: plan.notes
  }
}

/** Saved connections of other tools installed for this user, read fresh on every call. */
function detectedImports(): DetectedPlan[] {
  return detectImports(
    {
      platform: process.platform, home: app.getPath('home'), appData: process.env.APPDATA,
      xdgData: process.env.XDG_DATA_HOME, xdgConfig: process.env.XDG_CONFIG_HOME
    },
    {
      readdir: (dir) => { try { return readdirSync(dir) } catch { return [] } },
      readFile: (path) => { try { return readFileSync(path) } catch { return null } }
    }
  )
}

type Handler<K extends ChannelName> = (req: Req<K>) => Result<Res<K>> | Promise<Result<Res<K>>>

/** Register a single typed channel handler; any thrown error becomes err(message). */
export function handle<K extends ChannelName>(channel: K, fn: Handler<K>): void {
  ipcMain.handle(channel, async (_event, req: Req<K>) => {
    try {
      return await fn(req)
    } catch (e) {
      return err(e instanceof Error ? e.message : String(e))
    }
  })
}

function now(): number {
  return Date.now()
}

/**
 * Resolve the CURRENT db + a secret store on every call. openDb() returns the
 * live singleton (reopened after any data-dir relocation), so handlers never
 * hold a stale/closed connection.
 */
function store(): { db: ReturnType<typeof openDb>; secrets: ReturnType<typeof makeSecretStore> } {
  const db = openDb()
  return { db, secrets: makeSecretStore(db, safeStorageEncryptor()) }
}

/** Is the native LLM engine usable? In dev the binaries live in node_modules; a packaged app must
 *  have downloaded them into userData first (they're no longer bundled). */
function isEngineInstalled(): boolean {
  if (!app.isPackaged) return true
  return isEngineInstalledAt(engineBinsDir(getDataDir()))
}

/** Register every main-process IPC handler. Called once on app ready. */
export function registerIpcHandlers(): void {
  // Point the engine subprocess at the (downloaded) native binaries under userData. Harmless in dev
  // (that dir is empty, so node-llama-cpp falls back to the node_modules binaries).
  engine.setBinsDir(engineRootFor(getDataDir()))

  handle('ping', (message) => ok({ pong: message }))

  handle('connections.list', () => ok(conns.listConnections(store().db)))
  handle('connections.get', (id) => ok(conns.getConnection(store().db, id)))
  handle('connections.create', ({ input, password, sshSecrets }) => {
    const { db, secrets } = store()
    const c = conns.createConnection(db, input, now())
    if (password !== null) secrets.setPassword(c.id, password)
    writeSshSecrets(secrets, c.id, sshSecrets)
    return ok(c)
  })
  handle('connections.update', async ({ id, patch, password, sshSecrets }) => {
    const { db, secrets } = store()
    const before = conns.getConnection(db, id)
    const c = conns.updateConnection(db, id, patch, now())
    // If the type changed, the live pool is registered under the OLD type's driver.
    if (before && before.type !== c.type && drivers.has(before.type)) {
      await disconnectVia(drivers.get(before.type), before, tunnels)
    }
    if (password !== undefined) {
      if (password === null) secrets.deletePassword(id)
      else secrets.setPassword(id, password)
    }
    writeSshSecrets(secrets, id, sshSecrets)
    // Pools keep their original credentials (connect() is idempotent) — drop the live
    // pool AND its tunnel so the next access reconnects with the just-saved config.
    if (drivers.has(c.type)) await disconnectVia(drivers.get(c.type), c, tunnels)
    return ok(c)
  })
  handle('connections.delete', async (id) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, id)
    if (c && drivers.has(c.type)) await disconnectVia(drivers.get(c.type), c, tunnels)
    secrets.deleteAllSecrets(id)
    conns.deleteConnection(db, id)
    return ok(null)
  })
  // Copy a connection (config + its password + SSH hop secrets, so the duplicate connects without
  // re-entering credentials) as a new "… (copy)" connection. The renderer then opens it for editing.
  handle('connections.duplicate', (id) => {
    const { db, secrets } = store()
    const src = conns.getConnection(db, id)
    if (!src) throw new Error(`Connection not found: ${id}`)
    const { id: _id, createdAt: _ca, updatedAt: _ua, ...input } = src
    let copy = conns.createConnection(db, { ...input, name: `${src.name} (copy)` }, now())
    // createConnection doesn't write group_id (groups are set via setGroup, not the
    // create modal) — carry the source's group over so the copy lands beside it.
    if (src.groupId) copy = conns.setConnectionGroup(db, copy.id, src.groupId, now())
    const pw = secrets.getPassword(id)
    if (pw !== null) secrets.setPassword(copy.id, pw)
    if (src.ssh) {
      for (const hop of src.ssh.hops) {
        const s = secrets.getSecret(id, `ssh:${hop.id}`)
        if (s !== null) secrets.setSecret(copy.id, `ssh:${hop.id}`, s)
      }
    }
    return ok(copy)
  })

  handle('connections.setGroup', ({ connectionId, groupId }) => ok(conns.setConnectionGroup(store().db, connectionId, groupId, now())))

  // ── Export / import ──
  // Secrets are read, encrypted and written entirely in the main process: the renderer
  // supplies only ids and a passphrase, so stored passwords stay write-only to the UI.
  handle('connections.export', async ({ connectionIds, passphrase }) => {
    const { db, secrets } = store()
    // Build (and validate) before prompting, so a bad passphrase never opens a dialog.
    const file = buildExport(db, secrets, { connectionIds, passphrase }, now())
    const win = BrowserWindow.getFocusedWindow()
    const opts = {
      title: 'Export connections',
      defaultPath: `connections.${TRANSFER_EXTENSION}`,
      filters: [{ name: 'Ganesha connections', extensions: [TRANSFER_EXTENSION] }]
    }
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (r.canceled || !r.filePath) return ok(null)
    // Owner-only: even without secrets the file lists hosts and usernames.
    writeFileSync(r.filePath, JSON.stringify(file, null, 2), { mode: 0o600 })
    return ok({ path: r.filePath, connections: file.connections.length, withSecrets: file.secrets !== null })
  })
  handle('connections.importPick', async () => {
    const win = BrowserWindow.getFocusedWindow()
    const opts = {
      title: 'Import connections',
      // DBeaver keeps its file in a hidden .dbeaver folder.
      properties: ['openFile', 'showHiddenFiles'] as Array<'openFile' | 'showHiddenFiles'>,
      message: 'A Ganesha export, a MongoDB Compass export, or DBeaver\'s data-sources.json (in the project\'s .dbeaver folder)',
      filters: [{ name: 'Connections', extensions: [TRANSFER_EXTENSION, 'json'] }]
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled || r.filePaths.length === 0) return ok(null)
    const picked = r.filePaths[0]
    const plan = parseImportFile(readFileSync(picked, 'utf8'), () => {
      // DBeaver keeps user names and passwords in a second file next to the one picked.
      const creds = join(dirname(picked), 'credentials-config.json')
      return existsSync(creds) ? readFileSync(creds) : null
    })
    if (plan.connections.length === 0) {
      throw new Error(plan.skipped.length > 0
        ? `Nothing to import: ${plan.skipped.length} ${plan.skipped.length === 1 ? 'entry is' : 'entries are'} not supported (${plan.skipped[0].reason})`
        : 'This file has no connections')
    }
    pendingImport = plan
    return ok(importPreview(basename(picked), plan))
  })
  handle('connections.importSources', () =>
    ok(detectedImports().map((d) => ({ id: d.id, source: d.plan.source, label: d.label, connections: d.plan.connections.length })))
  )
  handle('connections.importDetected', (id) => {
    const found = detectedImports().find((d) => d.id === id)
    if (!found) throw new Error('Those connections are no longer there')
    pendingImport = found.plan
    return ok(importPreview(found.fileName, found.plan))
  })
  handle('connections.import', async ({ passphrase, includeSecrets }) => {
    if (!pendingImport) throw new Error('No file selected to import')
    const { db, secrets } = store()
    // Another app's passwords: ask the keychain for its key. macOS shows its own permission
    // prompt here; a refusal fails the import so the user can retry without passwords.
    let keychainPassword: string | null = null
    if (includeSecrets && pendingImport.secrets.kind === 'keychain') {
      const { service, account } = pendingImport.secrets
      keychainPassword = await new Promise<string>((resolve, reject) => {
        execFile('/usr/bin/security', ['find-generic-password', '-s', service, '-a', account, '-w'], (e, stdout) => {
          if (e) reject(new Error('macOS did not give access to those passwords. Untick the option to import without them.'))
          else resolve(stdout.replace(/\n$/, ''))
        })
      })
    }
    const result = applyPlan(db, secrets, pendingImport, { passphrase, includeSecrets, keychainPassword }, now(), (p) => existsSync(p))
    pendingImport = null // kept on a thrown error (wrong passphrase) so the user can retry
    return ok(result)
  })

  handle('groups.list', () => ok(groups.listGroups(store().db)))
  handle('groups.create', ({ name, parentId }) => ok(groups.createGroup(store().db, name, now(), parentId)))
  handle('groups.rename', ({ id, name }) => ok(groups.renameGroup(store().db, id, name)))
  handle('groups.delete', (id) => { groups.deleteGroup(store().db, id); return ok(null) })

  handle('history.add', (entry) => ok(hist.addHistory(store().db, entry)))
  handle('history.list', ({ connectionId, limit }) => ok(hist.listHistory(store().db, connectionId, limit)))

  handle('savedQueries.list', (connectionId) => ok(saved.listSavedQueries(store().db, connectionId)))
  handle('savedQueries.create', (input) => ok(saved.createSavedQuery(store().db, input, now())))
  handle('savedQueries.update', ({ id, patch }) => ok(saved.updateSavedQuery(store().db, id, patch, now())))
  handle('savedQueries.delete', (id) => { saved.deleteSavedQuery(store().db, id); return ok(null) })

  handle('session.tabs', () => ok(sess.listSessionTabs(store().db)))
  handle('session.saveTabs', (tabs) => { sess.saveSessionTabs(store().db, tabs); return ok(null) })

  handle('settings.get', () => ok(settings.getSettings(store().db)))
  handle('settings.set', ({ key, value }) => {
    const { db } = store()
    settings.setSetting(db, key, value)
    return ok(settings.getSettings(db))
  })
  handle('settings.dataDir.get', () => ok(settings.getCurrentDataDir()))
  handle('settings.dataDir.set', (dir) => { settings.relocateDataDir(dir); void openDb(); return ok(dir) })

  handle('connections.test', async ({ input, password, id, sshSecrets }) => {
    // Edit-mode Test with a blank password means "test with the saved password" —
    // resolve the stored secret here in main; it never crosses to the renderer.
    const { secrets } = store()
    const pwd = resolveTestPassword(password, id, secrets)
    const driver = drivers.get(input.type)
    // Throwaway pooled connection under a test id, brought up through the tunnel
    // (typed SSH secrets win; blank-on-edit falls back to the stored ones).
    const testId = `test:${id ?? 'new'}`
    const config: ConnectionConfig = { ...input, id: testId, groupId: null, importedFrom: null, createdAt: 0, updatedAt: 0 }
    try {
      // Open the tunnel (if any), then a REAL connectivity probe through it.
      // testConnection actually dials + runs SELECT 1 / ping — the lazy pooled
      // connect() does not, so it must not stand in for the probe here.
      const endpoint = await openTunnel(config, {
        tunnels,
        readFile: (p) => readFileSync(p),
        getHopSecret: (hopId) => sshSecrets?.[hopId] || (id ? secrets.getSecret(id, `ssh:${hopId}`) : null),
        dbPassword: pwd
      })
      await driver.testConnection(buildConnectParams(config, pwd, endpoint))
    } finally {
      await tunnels.close(testId)
    }
    return ok(null)
  })
  handle('connections.disconnect', async (id) => {
    const c = conns.getConnection(store().db, id)
    if (c && drivers.has(c.type)) await disconnectVia(drivers.get(c.type), c, tunnels)
    return ok(null)
  })
  handle('query.run', async ({ connectionId, query, queryId }) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const result = await runUserQuery({ db, secrets, driver: drivers.get(c.type), connectionId, query, queryId, tunnels, now: () => Date.now(), cache: resultCache })
    return ok(result)
  })
  // Next page of a cached result (scroll load-more). A miss (evicted / unknown id) returns an
  // empty final page so the renderer stops paging gracefully.
  handle('query.fetchMore', ({ queryId, offset }) =>
    ok(resultCache.page(queryId, offset, PAGE_SIZE) ?? { rows: [], documents: null, hasMore: false })
  )
  // A page of rows matching `filter` across the WHOLE cached result (not just loaded rows). A miss
  // returns an empty page so the renderer stops paging gracefully.
  handle('query.filter', ({ queryId, query, offset }) =>
    ok(resultCache.filterPage(queryId, query, offset, PAGE_SIZE) ?? { rows: [], documents: null, indices: [], total: 0, hasMore: false, invalid: false, highlight: [] })
  )
  handle('query.cancel', async ({ connectionId, queryId }) => {
    const c = conns.getConnection(store().db, connectionId)
    if (c && drivers.has(c.type)) await drivers.get(c.type).cancel(connectionId, queryId)
    return ok(null)
  })
  handle('schema.objects', async (connectionId) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await driver.listObjects(c.id))
  })
  handle('schema.databases', async (connectionId) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await driver.listDatabases(c.id))
  })
  handle('schema.columns', async ({ connectionId, ref }) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await driver.describeObject(c.id, ref))
  })
  // Every table's columns in one round-trip, for the schema diagram (avoids N describeObject calls).
  handle('schema.allColumns', async (connectionId) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    const objects = await driver.listObjects(c.id)
    return ok(
      await Promise.all(
        objects.map(async (o) => ({
          schema: o.schema,
          name: o.name,
          columns: await driver.describeObject(c.id, { schema: o.schema, name: o.name }).catch(() => [])
        }))
      )
    )
  })
  handle('schema.relationships', async (connectionId) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await driver.listRelationships(c.id))
  })
  handle('schema.tableInfo', async ({ connectionId, ref }) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await driver.describeTableInfo(c.id, ref))
  })

  // ── Telescope inspector (read-only over the Laravel Telescope tables) ──
  handle('telescope.detect', async (connectionId) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await telescope.detectTelescope(driver, c.id))
  })
  handle('telescope.entries', async ({ connectionId, type, tag, search, beforeSequence, limit }) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await telescope.listEntries(driver, c.id, { type, tag, search, beforeSequence, limit }))
  })
  handle('telescope.entry', async ({ connectionId, uuid }) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await telescope.getEntry(driver, c.id, uuid))
  })
  handle('telescope.related', async ({ connectionId, batchId, excludeUuid }) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await telescope.getRelated(driver, c.id, batchId, excludeUuid))
  })
  handle('telescope.tags', async (connectionId) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await telescope.getTags(driver, c.id))
  })
  handle('telescope.startTail', async (connectionId) => { await telescopeTail.start(connectionId); return ok(null) })
  handle('telescope.stopTail', (connectionId) => { telescopeTail.stop(connectionId); return ok(null) })
  // Pause polling while the app is in the background; resume on focus (saves idle DB round-trips).
  app.on('browser-window-blur', () => telescopeTail.pauseAll())
  app.on('browser-window-focus', () => telescopeTail.resumeAll())

  handle('edits.apply', async ({ connectionId, table, rows, inserts, deletes }) => {
    const { db, secrets } = store()
    const c = conns.getConnection(db, connectionId)
    if (!c) throw new Error(`Connection not found: ${connectionId}`)
    if (c.readOnly) throw new Error('Connection is read-only: edits are blocked')
    const driver = drivers.get(c.type)
    await connectStored(driver, c, secrets)
    return ok(await driver.applyEdits(c.id, { table, rows, inserts, deletes }, { readOnly: c.readOnly }))
  })

  // navigator.clipboard is permission-gated in the sandboxed renderer; route via main.
  handle('clipboard.copy', (text) => { clipboard.writeText(text); return ok(null) })

  // Open an external URL in the default browser (the window itself denies window.open). http/https only.
  handle('shell.openExternal', (url) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return ok(null)
  })

  // Check GitHub for a newer release than the running app. Only in packaged builds (app.getVersion()
  // is the real version there); dev returns null so it never nags during development.
  handle('update.check', async () => {
    if (!app.isPackaged) return ok(null)
    const result = await checkForUpdate(app.getVersion(), 'JonathanAriass/Ganesha', async (url) => {
      const res = await net.fetch(url, { headers: { 'User-Agent': 'Ganesha', Accept: 'application/vnd.github+json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json() as Promise<{ tag_name?: string; html_url?: string }>
    })
    return ok(result)
  })

  handle('dialog.pickDirectory', async () => {
    const win = BrowserWindow.getFocusedWindow()
    const opts = { properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'> }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return ok(r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0])
  })

  handle('dialog.openFile', async ({ title }) => {
    const win = BrowserWindow.getFocusedWindow()
    const opts = { title, properties: ['openFile'] as Array<'openFile'> }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return ok(r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0])
  })

  // ── Local LLM assistant ──
  handle('llm.models.list', () => {
    const { db } = store()
    return ok({ downloaded: listLocalModels(getModelsDir()), catalog: MODEL_CATALOG, activeModelId: settings.getSetting(db, 'llm.activeModel') })
  })
  handle('llm.models.delete', ({ id }) => { deleteLocalModel(getModelsDir(), id); return ok(null) })
  handle('llm.models.setActive', ({ id }) => { settings.setSetting(store().db, 'llm.activeModel', id); return ok(null) })
  handle('llm.conversations.list', ({ connectionId }) => ok(llm.listConversations(store().db, connectionId)))
  handle('llm.conversations.create', ({ connectionId, title }) => ok(llm.createConversation(store().db, connectionId, title, now())))
  handle('llm.conversations.delete', ({ id }) => { llm.deleteConversation(store().db, id); return ok(null) })
  handle('llm.messages.list', ({ conversationId }) => ok(llm.listMessages(store().db, conversationId)))
  handle('llm.chat.cancel', ({ requestId }) => { activeGenerations.get(requestId)?.abort(); return ok(null) })
  handle('llm.engine.status', () => ok({ installed: isEngineInstalled(), version: ENGINE_NLC_VERSION }))

  // ── SSM tunnels ──
  handle('ssm.list', () => ok(ssm.listSsmTunnels(store().db)))
  handle('ssm.create', (input) => ok(ssm.createSsmTunnel(store().db, input, now())))
  handle('ssm.update', ({ id, patch }) => ok(ssm.updateSsmTunnel(store().db, id, patch, now())))
  handle('ssm.delete', (id) => { ssmRunner.stop(id); ssm.deleteSsmTunnel(store().db, id); return ok(null) })
  handle('ssm.start', (id) => {
    const t = ssm.getSsmTunnel(store().db, id)
    if (!t) throw new Error(`SSM tunnel not found: ${id}`)
    ssmRunner.start(t)
    return ok(null)
  })
  handle('ssm.stop', (id) => { ssmRunner.stop(id); return ok(null) })
  handle('ssm.running', () => ok(ssmRunner.running()))

  // ── AWS connector (for the tunnel form's profile/login/instance pickers) ──
  handle('aws.profiles', () => ok(listAwsProfiles()))
  handle('aws.identity', async ({ profile, region }) =>
    ok({ arn: parseArn(await runAws(['sts', 'get-caller-identity', '--profile', profile, '--region', region, '--output', 'json'])) }))
  handle('aws.login', async ({ profile }) => { await runAws(['sso', 'login', '--profile', profile], 180000); return ok(null) })
  handle('aws.instances', async ({ profile, region }) => {
    const at = ['--profile', profile, '--region', region, '--output', 'json']
    // SSM only knows host names; the names people search by are EC2 `Name` tags. Reading them
    // needs ec2:DescribeInstances — without it the list still works, under host names.
    const [list, names] = await Promise.all([
      runAws(['ssm', 'describe-instance-information', ...at]),
      runAws(['ec2', 'describe-instances', '--query', INSTANCE_NAMES_QUERY, ...at]).then(parseInstanceNames, () => ({}))
    ])
    return ok(nameInstances(parseInstances(list), names))
  })

  // Download streams progress to the renderer that asked — registered raw for event.sender.
  ipcMain.handle('llm.models.download', async (event, { uri }: { uri: string }) => {
    const push = (ev: LlmDownloadEvent): void => { if (!event.sender.isDestroyed()) event.sender.send('llm:download', ev) }
    try {
      await downloadModel(getModelsDir(), uri, (receivedBytes, totalBytes) => push({ uri, receivedBytes, totalBytes }))
      push({ uri, done: true })
      return ok(null)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      push({ uri, error: message })
      return err(message)
    }
  })

  // Download the ~5 MB native engine binaries on demand (no longer bundled). Streams progress.
  ipcMain.handle('llm.engine.download', async (event) => {
    const push = (ev: EngineDownloadEvent): void => { if (!event.sender.isDestroyed()) event.sender.send('llm:engine-download', ev) }
    try {
      await downloadAndExtractEngine(engineBinsDir(getDataDir()), {
        url: engineTarballUrl(),
        fetchFn: (url) => net.fetch(url, { headers: { 'User-Agent': 'Ganesha' } }) as unknown as Promise<FetchLike>,
        onProgress: push
      })
      return ok(null)
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      push({ error: message })
      return err(message)
    }
  })

  // Chat: stream tokens, persisting the turn only once generation has actually
  // started — so a failure during setup (no model / bad connection / model load)
  // never leaves an orphaned user message that would double-feed the model next time.
  ipcMain.handle('llm.chat.send', async (event, { conversationId, connectionId, prompt, queryText }: { conversationId: string; connectionId: string; prompt: string; queryText?: string }) => {
    const { db, secrets } = store()
    const requestId = randomUUID()
    // The webContents can be torn down mid-stream (window closed) — guard the push.
    const send = (ev: LlmTokenEvent): void => { if (!event.sender.isDestroyed()) event.sender.send('llm:token', ev) }
    const sendContext = (ev: LlmContextEvent): void => { if (!event.sender.isDestroyed()) event.sender.send('llm:context', ev) }
    try {
      const activeModelId = settings.getSetting(db, 'llm.activeModel')
      const models = listLocalModels(getModelsDir())
      const model = models.find((m) => m.id === activeModelId) ?? models[0]
      if (!model) throw new Error('No model downloaded — open the model manager to download one.')
      if (!isEngineInstalled()) throw new Error('The AI engine is not installed yet — download it once from the model manager, then try again.')

      const config = conns.getConnection(db, connectionId)
      if (!config) throw new Error(`Connection not found: ${connectionId}`)

      // Ground the prompt with the live schema (through the SSH tunnel if any).
      const driver = drivers.get(config.type)
      await connectStored(driver, config, secrets)
      const dbObjects = await driver.listObjects(config.id)
      const withCols = await Promise.all(dbObjects.map(async (o) => ({
        object: o,
        columns: await driver.describeObject(config.id, { schema: o.schema, name: o.name }).catch(() => [])
      })))
      // The tables this question targets (named in the message or the open query). They lead the
      // schema (so truncation can't drop them) AND drive repo retrieval — "read the tables first".
      const knownTables = withCols.map((w) => w.object.name)
      // Tables named in the question + any junction table that bridges two of them (e.g. asking about
      // users↔companies pulls in `03_companies_users`, which the user never named).
      const focusTables = expandWithJoinTables(relevantTables(prompt, queryText ?? '', knownTables), knownTables)
      const schemaText = buildSchemaContext(config.type, withCols, undefined, focusTables)

      // STEP 2 — optionally ground in the linked repo's code (ORM models, migrations) for those tables.
      // Best-effort: any fs/permission failure falls back to schema-only grounding, never blocks.
      let repoText = ''
      if (config.repoPath && focusTables.length > 0) {
        try {
          const ranked = rankRepoFiles(scanRepoFiles(config.repoPath), focusTables)
          const repoCtx = buildRepoContext({ tables: focusTables, ranked, readFile: (p) => readRepoFile(config.repoPath!, p) })
          if (repoCtx.text) {
            repoText = repoCtx.text
            sendContext({ requestId, files: repoCtx.used })
          }
        } catch {
          // Repo gone / unreadable / permissions — keep the schema-only prompt.
        }
      }

      const systemPrompt = buildSystemPrompt(config.type, schemaText, repoText, focusTables)

      // Prior turns BEFORE this one, then load the model. Both happen before we
      // persist anything, so a setup failure leaves the conversation untouched.
      const history = llm.listMessages(db, conversationId)
      await engine.load(model.path)

      // Commit the turn: from here every user message gets a paired assistant
      // message (real answer, partial on Stop, or an error note) — the thread
      // never ends on a dangling user turn.
      llm.addMessage(db, conversationId, 'user', prompt, now())
      llm.touchConversation(db, conversationId, now())
      const ac = new AbortController()
      activeGenerations.set(requestId, ac)
      // Stream in the background; the invoke resolves immediately with the id.
      void engine.generate(systemPrompt, history, prompt, (chunk) => send({ requestId, chunk }), ac.signal)
        .then((full) => { llm.addMessage(db, conversationId, 'assistant', full, now()); llm.touchConversation(db, conversationId, now()); send({ requestId, done: true }) })
        .catch((e) => {
          const message = e instanceof Error ? e.message : String(e)
          llm.addMessage(db, conversationId, 'assistant', `⚠️ Generation failed: ${message}`, now())
          send({ requestId, error: message })
        })
        .finally(() => activeGenerations.delete(requestId))

      return ok({ requestId })
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      send({ requestId, error: message })
      return err(message)
    }
  })
}
