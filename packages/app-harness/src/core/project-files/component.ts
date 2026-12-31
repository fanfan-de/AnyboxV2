import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import type { Component } from '@nya/core'
import type { OwnedCall } from '../contracts.js'
import { projectServiceKey } from '../project/component.js'
import type { ProjectPort } from '../project/component.js'
import { localStorageServiceKey } from '@anybox/storage-sqlite/port'
import type { LocalStoragePort, StorageMigration, StorageReader, StorageRow } from '@anybox/storage-sqlite/port'
import { projectFilesServiceKey } from './port.js'
import type { ProjectFilesPort, ProjectFilesOptions } from './port.js'
import { fileError, fileLimits, validId, isFileRef, validateFileSelections, validateSnapshotIds, validateFileBatch, encodeFileContents } from './domain.js'
import type { FileContent, FileRef } from './domain.js'
import { readProjectBytes, readProjectFile, searchProjectFiles } from './filesystem.js'
import { previewAssetType, resolvePreviewAsset } from './preview-asset.js'
import type { PreviewAsset } from './preview-asset.js'
import { createFileTreeBrowser } from './tree-browser.js'
import { createFileTreeAccessProvider } from './tree-access.js'
import type { FileTreeAccessProvider } from './tree-access.js'
import { computerWorkerServiceKey } from '../computer/worker-port.js'
import type { ComputerWorkerPort } from '../computer/worker-port.js'
import { localAttachmentId } from '../unit/domain.js'
import type { Project } from '../project/component.js'
import type { FilePreview, FileRange, FileSearch } from './domain.js'
import type { ComputerQuery, ComputerQueryResult } from '../computer/query-domain.js'

const migrations: readonly StorageMigration[] = [{ version: 1, up(tx) {
  tx.execute(`CREATE TABLE harness_file_snapshots (id TEXT PRIMARY KEY, scope_id TEXT NOT NULL,
    metadata_json TEXT NOT NULL, bytes BLOB NOT NULL, expires_at TEXT NOT NULL)`)
  tx.execute(`CREATE TABLE harness_file_retentions (snapshot_id TEXT NOT NULL REFERENCES harness_file_snapshots(id),
    owner_key TEXT NOT NULL, PRIMARY KEY(snapshot_id, owner_key))`)
  tx.execute(`CREATE TABLE harness_file_preparations (scope_id TEXT NOT NULL, preparation_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, ids_json TEXT NOT NULL, PRIMARY KEY(scope_id, preparation_key))`)
} }]
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex')
function normalize(error: unknown): Error {
  if (error instanceof Error && (error.name === 'ProjectFileError' || ('code' in error && error.code === 'project-unavailable'))) return error
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  return fileError(code === 'ENOENT' ? 'file-missing' : code === 'ELOOP' ? 'file-invalid' : 'file-unavailable')
}

/** Where a project's files are read: this host's filesystem, or the bound Computer unit's read-only query surface. */
interface FileSource {
  search(query: string, signal: AbortSignal): Promise<FileSearch>
  read(path: string, range: FileRange | undefined, signal: AbortSignal): Promise<FilePreview>
  asset(entryPath: string, assetPath: string, signal: AbortSignal): Promise<PreviewAsset>
  readonly access: FileTreeAccessProvider
}
export function createProjectFilesComponent(options: ProjectFilesOptions = {}): Component.Object<void, {
  [localStorageServiceKey]: LocalStoragePort; [projectServiceKey]: ProjectPort; [computerWorkerServiceKey]: ComputerWorkerPort
}> {
  const now = options.now ?? (() => new Date().toISOString()), newId = options.newId ?? randomUUID
  return { name: 'harness-project-files', inject: [localStorageServiceKey, projectServiceKey, computerWorkerServiceKey], async apply(ctx, _config, deps) {
    const db = deps[localStorageServiceKey], projects = deps[projectServiceKey], worker = deps[computerWorkerServiceKey]
    const localAccess = options.treeBrowser?.access ?? createFileTreeAccessProvider()
    const remote = (project: Project): FileSource => {
      const attachmentId = project.computerAttachmentId
      const ask = async (query: ComputerQuery, signal: AbortSignal): Promise<ComputerQueryResult> => { signal.throwIfAborted(); return worker.query({ attachmentId, query }, signal) }
      return {
        search: async (query, signal) => { const result = await ask({ kind: 'search', root: project.path, query }, signal); if (result.kind !== 'search') throw fileError('file-unavailable'); return result.search },
        read: async (path, range, signal) => { const result = await ask({ kind: 'read', root: project.path, path, ...(range ? { range } : {}) }, signal); if (result.kind !== 'read') throw fileError('file-unavailable'); return result.preview },
        async asset(entryPath, assetPath, signal) {
          const contentType = previewAssetType(entryPath, assetPath)
          const result = await ask({ kind: 'preview-asset', root: project.path, entryPath, assetPath }, signal)
          signal.throwIfAborted()
          if (result?.kind !== 'preview-asset' || typeof result.base64 !== 'string' ||
            result.base64.length > 4 * Math.ceil(fileLimits.maxSourceBytes / 3)) throw fileError('file-unavailable')
          // Buffer.from accepts truncated or malformed input. Require the exact canonical wire representation.
          const bytes = Buffer.from(result.base64, 'base64')
          if (bytes.length !== result.byteLength || bytes.length > fileLimits.maxSourceBytes || bytes.toString('base64') !== result.base64) throw fileError('file-unavailable')
          return { bytes, contentType }
        },
        // A remote listing is one bounded snapshot per cursor; pages come from it without holding a handle on the unit.
        access: { async open(root, path, signal) {
          const listing = await ask({ kind: 'list', root, path }, signal)
          if (listing.kind !== 'list') throw fileError('file-unavailable')
          if (listing.truncated) throw fileError('file-tree-truncated')
          let index = 0
          return { async verify() {}, async read(readSignal) { readSignal.throwIfAborted(); return index < listing.entries.length ? listing.entries[index++]! : null }, async close() {} }
        } },
      }
    }
    const source = (project: Project): FileSource => project.computerAttachmentId === localAttachmentId('computer')
      ? {
        search: (query, signal) => searchProjectFiles(project.path, query, signal),
        read: (path, range, signal) => readProjectFile(project.path, path, range, signal),
        async asset(entryPath, assetPath, signal) {
          const { path, contentType } = resolvePreviewAsset(entryPath, assetPath)
          return { bytes: await readProjectBytes(project.path, path, signal), contentType }
        },
        access: localAccess,
      }
      : remote(project)
    await db.migrate('project-files', migrations)
    let accepting = true, active = 0
    const calls = new Set<OwnedCall<unknown>>(), pending = new Set<Promise<unknown>>(), failures: unknown[] = []
    const wake = new Set<() => void>(), preparations = new Map<string, Promise<unknown>>()
    const slot = async <T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> => {
      while (active >= fileLimits.concurrency) {
        signal.throwIfAborted()
        await new Promise<void>(resolve => {
          const ready = () => { wake.delete(ready); signal.removeEventListener('abort', ready); resolve() }
          wake.add(ready); signal.addEventListener('abort', ready, { once: true })
          if (signal.aborted) ready()
        })
      }
      signal.throwIfAborted(); active++
      try { return await work() } finally { active--; for (const ready of [...wake]) ready() }
    }
    const owned = <T>(signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): OwnedCall<T> => {
      if (!accepting) throw fileError('file-unavailable')
      const abort = new AbortController(), combined = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal
      let cleanupError: unknown
      const result = Promise.resolve().then(async () => {
        combined.throwIfAborted()
        const value = await work(combined)
        combined.throwIfAborted()
        return value
      }).catch(error => {
        if (error instanceof Error && 'code' in error && error.code === 'file-cleanup-failed') { cleanupError = error; failures.push(error); throw error }
        if (combined.aborted) throw fileError('file-cancelled')
        throw normalize(error)
      })
      const done = result.then(() => {}, () => { if (cleanupError) throw cleanupError }).finally(() => calls.delete(call))
      const call: OwnedCall<T> = { result, done, cancel: reason => abort.abort(reason) }
      calls.add(call); void result.catch(() => {}); void done.catch(() => {})
      return call
    }
    const track = <T>(work: () => Promise<T>): Promise<T> => {
      if (!accepting) return Promise.reject(fileError('file-unavailable'))
      const result = Promise.resolve().then(work); pending.add(result)
      void result.finally(() => pending.delete(result)).catch(() => {})
      return result
    }
    const rowFor = (reader: StorageReader, scope: string, id: string): StorageRow => {
      const row = reader.get(`SELECT s.*, EXISTS(SELECT 1 FROM harness_file_retentions r WHERE r.snapshot_id=s.id) AS retained
        FROM harness_file_snapshots s WHERE s.id=? AND s.scope_id=?`, [id, scope])
      if (!row) throw fileError('file-missing')
      if (!row.retained && String(row.expires_at) <= now()) throw fileError('file-expired')
      return row
    }
    const content = (row: StorageRow): FileContent => {
      let file: FileRef
      try { file = JSON.parse(String(row.metadata_json)) as FileRef } catch { throw fileError('file-corrupt') }
      if (!isFileRef(file) || file.snapshotId !== row.id || !(row.bytes instanceof Uint8Array) ||
        row.bytes.byteLength !== file.byteLength || hash(row.bytes) !== file.sha256) throw fileError('file-corrupt')
      let text: string
      try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(row.bytes) } catch { throw fileError('file-corrupt') }
      return { file: Object.freeze({ ...file, ...(!row.retained ? { expiresAt: String(row.expires_at) } : {}) }), text }
    }
    const readIn = (reader: StorageReader, scope: string, ids: readonly string[]) => {
      const values = ids.map(id => content(rowFor(reader, scope, id)))
      validateFileBatch(values.map(value => value.file)); encodeFileContents(values)
      return values
    }
    const collect = () => track(() => db.transaction(tx => {
      // Preparation rows remain as tombstones: an old key can never recapture different bytes.
      tx.execute(`DELETE FROM harness_file_snapshots WHERE expires_at <= ? AND NOT EXISTS
        (SELECT 1 FROM harness_file_retentions r WHERE r.snapshot_id=harness_file_snapshots.id)`, [now()])
    }))
    await collect()
    const trees = createFileTreeBrowser(async projectId => { const project = await projects.requireAvailable(projectId); return { root: project.path, access: source(project).access } }, slot, options.treeBrowser)
    const timer = setInterval(() => { void collect().catch(() => ctx.logger.warn('Project file snapshot collection failed')) }, options.collectionIntervalMs ?? 60 * 60 * 1000)
    timer.unref()
    ctx.effect(() => async () => {
      accepting = false; clearInterval(timer)
      for (const call of calls) call.cancel('project-files-closed')
      const exits = await Promise.allSettled([trees.close(), ...[...calls].map(call => call.done)])
      await Promise.allSettled([...pending])
      const treeFailure = exits[0].status === 'rejected' ? [exits[0].reason] : []
      if (failures.length || treeFailure.length) throw new AggregateError([...failures, ...treeFailure], 'project file cleanup failed')
    }, 'cancel and join project file operations')
    const service: ProjectFilesPort = {
      openTree(scope, project, path, owner, signal) {
        if (!accepting) throw fileError('file-unavailable')
        return trees.open(scope, project, path, owner, signal)
      },
      readTreePage(scope, owner, cursorId, page, signal) {
        if (!accepting) throw fileError('file-unavailable')
        return trees.page(scope, owner, cursorId, page, signal)
      },
      closeTree: (scope, owner, cursorId) => trees.release(scope, owner, cursorId),
      onTreeRetired: listener => trees.onRetired(listener),
      search(projectId, query, signal) { return owned(signal, async signal => {
        if (typeof query !== 'string' || query.length > 4096 || query.includes('\0')) throw fileError('file-invalid')
        const project = await projects.requireAvailable(projectId)
        return slot(signal, () => source(project).search(query, signal))
      }) },
      preview(projectId, raw, signal) { return owned(signal, async signal => {
        const [selection] = validateFileSelections([raw])
        if (selection.kind !== 'project-file') throw fileError('file-invalid')
        const project = await projects.requireAvailable(projectId)
        return slot(signal, () => source(project).read(selection.path, selection.range, signal))
      }) },
      readPreviewAsset(projectId, entryPath, assetPath, signal) { return owned(signal, async signal => {
        const project = await projects.requireAvailable(projectId)
        return slot(signal, () => source(project).asset(entryPath, assetPath, signal))
      }) },
      prepare(scope, projectId, key, raw, signal) {
        const queueKey = JSON.stringify([scope, key]), previous = preparations.get(queueKey)
        const call = owned(signal, async signal => {
          if (!validId(scope) || !validId(key)) throw fileError('file-invalid')
          const selections = validateFileSelections(raw), fingerprint = hash(JSON.stringify({ projectId, selections }))
          if (previous) await previous.catch(() => {})
          signal.throwIfAborted()
          const replay = (reader: StorageReader): readonly FileRef[] | undefined => {
            const batch = reader.get('SELECT fingerprint, ids_json FROM harness_file_preparations WHERE scope_id=? AND preparation_key=?', [scope, key])
            if (!batch) return undefined
            if (batch.fingerprint !== fingerprint) throw fileError('file-preparation-conflict')
            const ids = validateSnapshotIds(JSON.parse(String(batch.ids_json)))
            // A collected batch is expired, rather than a request to read the sources again.
            if (ids.some(id => !reader.get('SELECT id FROM harness_file_snapshots WHERE id=? AND scope_id=?', [id, scope]))) throw fileError('file-expired')
            return readIn(reader, scope, ids).map(value => value.file)
          }
          const prior = await db.read(replay, signal)
          if (prior) return prior
          const values: FileContent[] = [], created = new Set<string>()
          for (const [fileIndex, selection] of selections.entries()) {
            try {
              signal.throwIfAborted()
              if (selection.kind === 'snapshot') {
                const [value] = await db.read(reader => readIn(reader, scope, [selection.snapshotId]), signal)
                if (value.file.projectId !== projectId) throw fileError('file-invalid')
                values.push(value)
              } else {
                const project = await projects.requireAvailable(projectId)
                const preview = await slot(signal, () => source(project).read(selection.path, selection.range, signal))
                if (!preview.canReference) throw fileError('file-too-large')
                const id = newId(), file: FileRef = { snapshotId: id, projectId, path: selection.path,
                  ...(selection.range ? { range: selection.range } : {}), actualRange: preview.actualRange,
                  byteLength: preview.byteLength, sha256: hash(Buffer.from(preview.text)), createdAt: now() }
                created.add(id); values.push({ file, text: preview.text })
              }
            } catch (error) { throw Object.assign(normalize(error), { fileIndex }) }
          }
          validateFileBatch(values.map(value => value.file)); encodeFileContents(values)
          signal.throwIfAborted()
          return db.transaction(tx => {
            const prior = replay(tx)
            if (prior) return prior
            const expires = new Date(Date.parse(now()) + fileLimits.draftLifetimeMs).toISOString()
            for (const value of values) {
              if (created.has(value.file.snapshotId)) tx.execute('INSERT INTO harness_file_snapshots (id,scope_id,metadata_json,bytes,expires_at) VALUES (?,?,?,?,?)',
                [value.file.snapshotId, scope, JSON.stringify(value.file), Buffer.from(value.text), expires])
              else rowFor(tx, scope, value.file.snapshotId)
            }
            tx.execute('INSERT INTO harness_file_preparations (scope_id,preparation_key,fingerprint,ids_json) VALUES (?,?,?,?)',
              [scope, key, fingerprint, JSON.stringify(values.map(value => value.file.snapshotId))])
            return readIn(tx, scope, values.map(value => value.file.snapshotId)).map(value => value.file)
          }, signal)
        })
        preparations.set(queueKey, call.done)
        void call.done.finally(() => { if (preparations.get(queueKey) === call.done) preparations.delete(queueKey) }).catch(() => {})
        return call
      },
      read: (scope, raw, signal) => owned(signal, signal => db.read(reader => readIn(reader, scope, validateSnapshotIds(raw)), signal)),
      renew(scope, raw) { return track(() => db.transaction(tx => {
        const ids = validateSnapshotIds(raw), valid: FileRef[] = [], invalid: string[] = []
        for (const id of ids) {
          let row: StorageRow
          try { row = rowFor(tx, scope, id); content(row) } catch { invalid.push(id); continue }
          if (!row.retained) tx.execute('UPDATE harness_file_snapshots SET expires_at=? WHERE id=?',
            [new Date(Date.parse(now()) + fileLimits.draftLifetimeMs).toISOString(), id])
          valid.push(content(rowFor(tx, scope, id)).file)
        }
        return { valid, invalid }
      })) },
      retainIn(tx, scope, owner, refs) {
        if (!accepting) throw fileError('file-unavailable')
        validateFileBatch(refs)
        for (const ref of refs) {
          const { expiresAt: _expiry, ...actual } = content(rowFor(tx, scope, ref.snapshotId)).file
          const { expiresAt: _requested, ...expected } = ref
          if (!isDeepStrictEqual(actual, expected)) throw fileError('file-corrupt')
          tx.execute('INSERT OR IGNORE INTO harness_file_retentions (snapshot_id,owner_key) VALUES (?,?)', [ref.snapshotId, owner])
        }
      },
      holdPendingIn(tx, scope, messageId, ids) {
        if (!accepting) throw fileError('file-unavailable')
        if (!validId(messageId)) throw fileError('file-invalid')
        const refs = readIn(tx, scope, validateSnapshotIds(ids)).map(({ file: { expiresAt: _expiry, ...file } }) => Object.freeze(file))
        for (const ref of refs) tx.execute('INSERT OR IGNORE INTO harness_file_retentions (snapshot_id,owner_key) VALUES (?,?)',
          [ref.snapshotId, `queue-input:${messageId}`])
        return Object.freeze(refs)
      },
      releasePendingIn(tx, scope, messageId, ids) {
        if (!accepting) throw fileError('file-unavailable')
        if (!validId(messageId)) throw fileError('file-invalid')
        const until = new Date(Date.parse(now()) + fileLimits.draftLifetimeMs).toISOString()
        for (const id of new Set(validateSnapshotIds(ids))) {
          const released = tx.execute(`DELETE FROM harness_file_retentions WHERE snapshot_id = ? AND owner_key = ?
            AND EXISTS (SELECT 1 FROM harness_file_snapshots WHERE id = ? AND scope_id = ?)`, [id, `queue-input:${messageId}`, id, scope])
          if (released.changes) tx.execute(`UPDATE harness_file_snapshots SET expires_at = ? WHERE id = ?
            AND NOT EXISTS (SELECT 1 FROM harness_file_retentions WHERE snapshot_id = ?)`, [until, id, id])
        }
      },
    }
    ctx.provide(projectFilesServiceKey, service)
  } }
}
