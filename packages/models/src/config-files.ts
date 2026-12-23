import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { modelsError, normalizeError } from './errors.js';
import { modelsConfigStoragePaths } from './config-paths.js';
import type { ModelsConfigStoreOptions } from './json-store.js';

function missing(error: unknown): boolean { return !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'; }
export async function fileInfo(path: string) { try { return await lstat(path); } catch (error) { if (missing(error)) return undefined; throw error; } }
async function canonicalPath(input: string): Promise<string> {
  const absolute = resolve(input), parent = dirname(absolute);
  try { return await realpath(absolute); } catch (error) {
    if (!missing(error)) throw error;
    if (parent === absolute) return absolute;
    return join(await canonicalPath(parent), basename(absolute));
  }
}
export async function storagePath(options: ModelsConfigStoreOptions): Promise<string> {
  const absolute = resolve(options.path);
  await mkdir(dirname(absolute), { recursive: true, mode: 0o700 });
  const path = join(await realpath(dirname(absolute)), basename(absolute));
  const owned = new Set(modelsConfigStoragePaths(path));
  for (const name of owned) {
    const info = await fileInfo(name);
    if (info && (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)) throw modelsError('invalid-config');
  }
  for (const reserved of [...(options.reservedPaths ?? []), ...(options.legacyPath ? [options.legacyPath] : [])]) {
    if (typeof reserved !== 'string' || !reserved.trim() || owned.has(await canonicalPath(reserved))) throw modelsError('invalid-config');
  }
  return path;
}
interface ProcessLock { readonly schemaVersion: 1; readonly pid: number; readonly token: string }
const temporaryPath = (path: string, token: string) => `${path}.${token}.tmp`;
async function removeStagingFiles(path: string, token: string) {
  // Only this generation's lock token is evidence of ownership. Never glob
  // for temporary files, and do not infer ownership from an older lock format.
  if (!/^config-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(token)) return;
  const stagedDb = temporaryPath(`${path}.sqlite`, token);
  for (const name of [temporaryPath(path, token), temporaryPath(`${path}.v3.bak`, token), stagedDb, `${stagedDb}-journal`]) {
    const info = await fileInfo(name);
    if (!info) continue;
    if (!info.isFile() || info.nlink !== 1) throw modelsError('storage-unavailable');
    await unlink(name);
  }
}
async function recoverStaleLock(path: string): Promise<void> {
  const lockPath = `${path}.lock`;
  // Serialize reclamation. Without this gate, two dead-PID contenders can both
  // validate the old inode, then one could unlink the other's newly acquired lock.
  const recoveryPath = `${lockPath}.recovery`, token = `${JSON.stringify({ schemaVersion: 1, pid: process.pid, token: randomUUID() })}\n`;
  let recovery: FileHandle;
  try { recovery = await open(recoveryPath, 'wx', 0o600); } catch { throw modelsError('storage-unavailable'); }
  try {
    await recovery.writeFile(token); await recovery.close();
    const info = await fileInfo(lockPath);
    if (!info || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1) throw modelsError('storage-unavailable');
    const before = await readFile(lockPath, 'utf8');
    let previous: ProcessLock;
    try { previous = JSON.parse(before) as ProcessLock; } catch { throw modelsError('storage-unavailable'); }
    if (!previous || Object.keys(previous).length !== 3 || previous.schemaVersion !== 1 || !Number.isSafeInteger(previous.pid) || previous.pid <= 0 || typeof previous.token !== 'string' || !previous.token.trim()) throw modelsError('storage-unavailable');
    try { process.kill(previous.pid, 0); throw modelsError('storage-unavailable'); }
    catch (alive) {
      if (!(alive && typeof alive === 'object' && 'code' in alive && alive.code === 'ESRCH')) throw modelsError('storage-unavailable');
    }
    const after = await fileInfo(lockPath);
    if (!after || after.dev !== info.dev || after.ino !== info.ino || await readFile(lockPath, 'utf8') !== before) throw modelsError('storage-unavailable');
    await removeStagingFiles(path, previous.token);
    await unlink(lockPath);
  } finally {
    await recovery.close().catch(() => {});
    // A recovery gate with unknown ownership is never automatically deleted.
    if (await readFile(recoveryPath, 'utf8') === token) await unlink(recoveryPath);
  }
}
export async function acquireLock(path: string): Promise<{ token: string; release: () => Promise<void> }> {
  const lockPath = `${path}.lock`, lock: ProcessLock = { schemaVersion: 1, pid: process.pid, token: `config-${randomUUID()}` }, encoded = `${JSON.stringify(lock)}\n`;
  for (let attempt = 0; attempt < 3; attempt++) {
    let handle: FileHandle;
    try { handle = await open(lockPath, 'wx', 0o600); }
    catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) throw modelsError('storage-unavailable');
      await recoverStaleLock(path); continue;
    }
    try { await handle.writeFile(encoded); await handle.sync(); await handle.close(); }
    catch (error) { try { await handle.close(); } finally { await unlink(lockPath).catch(() => {}); } throw normalizeError(error, 'storage-unavailable'); }
    return { token: lock.token, release: async () => {
      try {
        if (await readFile(lockPath, 'utf8') !== encoded) throw modelsError('cleanup-failure');
        await unlink(lockPath);
      } catch { throw modelsError('cleanup-failure'); }
    } };
  }
  throw modelsError('storage-unavailable');
}

export function digest(bytes: Uint8Array): string { return createHash('sha256').update(bytes).digest('hex'); }

/** An empty string represents an absent file, distinct from SHA-256 of zero bytes. */
export async function currentHash(path: string): Promise<string> {
  const info = await fileInfo(path);
  if (!info) return '';
  if (!info.isFile() || info.nlink !== 1) throw modelsError('conflict');
  const hash = createHash('sha256'), file = await open(path, 'r');
  try {
    if (info.size < 65536) return digest(await file.readFile());
    const chunk = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) return hash.digest('hex');
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally { await file.close(); }
}

export async function publishFile(temporary: string, path: string): Promise<void> {
  await rename(temporary, path);
  // Directory handles are unavailable on some supported platforms.
  try {
    const directory = await open(dirname(path), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } catch { /* File contents were flushed before rename. */ }
}

export async function withTemporaryFile(path: string, token: string, write: (temporary: string) => Promise<void>): Promise<void> {
  const temporary = temporaryPath(path, token);
  const file = await open(temporary, 'wx', 0o600);
  try { await file.close(); await write(temporary); }
  finally { await unlink(temporary).catch(error => { if (!missing(error)) throw modelsError('cleanup-failure'); }); }
}

export async function writeConfig(path: string, token: string, bytes: Uint8Array, expected: string): Promise<void> {
  await withTemporaryFile(path, token, async temporary => {
    const file = await open(temporary, 'w');
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
    if (await currentHash(path) !== expected) throw modelsError('conflict');
    await publishFile(temporary, path);
  });
}
