import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Component } from '@nya/core';
import { acquireLock, currentHash, fileInfo, publishFile, storagePath, withTemporaryFile } from './config-files.js';
import { importModelsSnapshot } from './config-migration.js';
import { openSettingsProjection } from './config-projection.js';
import { modelsError, normalizeError } from './errors.js';
import { LegacyModelSettingsConflict, LegacyProviderSettingsConflict } from './json-store-domain.js';
import type { LegacyParameterConverter } from './native-types.js';
import { bindModelsStore, createModelsTables, readModelsSqliteSnapshot, upgradeProviderParameters } from './store.js';
import { modelsStoreServiceKey } from './types.js';

export interface ModelsConfigStoreOptions {
  readonly path: string;
  /** Legacy SQLite is consulted only on first import, if no JSON exists. */
  readonly legacyPath?: string;
  readonly legacyParameterConverters?: Readonly<Record<string, LegacyParameterConverter>>;
  readonly reservedPaths?: readonly string[];
}

const exclusive = 'PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE';
async function createDatabase(path: string, token: string, options: ModelsConfigStoreOptions) {
  const target = `${path}.sqlite`;
  for (const name of [`${path}.v3.bak`, `${target}-journal`, `${target}-shm`, `${target}-wal`]) {
    if (await fileInfo(name)) throw modelsError('storage-unavailable');
  }
  const converters = options.legacyParameterConverters ?? {};
  const source = await fileInfo(path) ? path : options.legacyPath && await fileInfo(options.legacyPath)
    ? readModelsSqliteSnapshot({ path: options.legacyPath, legacyParameterConverters: converters }) : undefined;
  await withTemporaryFile(target, token, async temporary => {
    const db = new DatabaseSync(temporary);
    let hash: string | null = null;
    try {
      db.exec(exclusive);
      createModelsTables(db);
      db.exec(`CREATE INDEX models_by_provider ON model_definitions(provider_id,id);
        CREATE TABLE models_config (singleton INTEGER PRIMARY KEY CHECK(singleton=1), store_id TEXT NOT NULL,
          legacy_hash TEXT, pending_hash TEXT);
        PRAGMA user_version=6`);
      if (source) hash = await importModelsSnapshot(db, source, {
        now: new Date().toISOString(), versionId: () => randomUUID(), historyScopeEpoch: () => randomUUID(),
      });
      upgradeProviderParameters(db, converters);
      db.prepare('INSERT INTO models_config VALUES(1,?,?,?)').run(randomUUID(), hash, hash ?? '');
      db.exec('COMMIT');
    } finally { db.close(); }
    if (await currentHash(path) !== (hash ?? '') || await fileInfo(target) || await fileInfo(`${path}.v3.bak`)) throw modelsError('conflict');
    await publishFile(temporary, target);
  });
}

async function openStore(path: string, token: string, options: ModelsConfigStoreOptions) {
  const target = `${path}.sqlite`;
  if (!await fileInfo(target)) await createDatabase(path, token, options);
  const db = new DatabaseSync(target);
  try {
    db.exec(exclusive);
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 6) throw modelsError('storage-unavailable');
    db.exec('COMMIT');
    const projection = await openSettingsProjection(db, path, token, options.legacyParameterConverters ?? {});
    return bindModelsStore(db, projection);
  } catch (error) {
    try { db.close(); } catch { throw modelsError('cleanup-failure'); }
    throw error;
  }
}

/** One exclusive owner for the database, legacy import and editable settings. */
export function createModelsConfigStoreComponent(options: ModelsConfigStoreOptions): Component.Object<void> {
  if (!options || typeof options.path !== 'string' || !options.path.trim() || options.path === ':memory:' ||
      (options.legacyPath !== undefined && (typeof options.legacyPath !== 'string' || !options.legacyPath.trim() || options.legacyPath === ':memory:'))) throw modelsError('invalid-config');
  return { name: 'models-config-store', async apply(ctx) {
    let lock: Awaited<ReturnType<typeof acquireLock>> | undefined, runtime: Awaited<ReturnType<typeof openStore>> | undefined;
    let closing: Promise<void> | undefined;
    const ready = (async () => {
      const path = await storagePath(options);
      lock = await acquireLock(path);
      runtime = await openStore(path, lock.token, options);
      return runtime;
    })();
    const close = () => closing ??= (async () => {
      await ready.catch(() => {});
      try { await runtime?.close(); } finally { await lock?.release(); }
    })();
    ctx.effect(() => close, 'join Models imports and commits, close SQLite and release configuration ownership');
    try {
      const { service } = await ready;
      if (closing) throw modelsError('closed');
      ctx.provide(modelsStoreServiceKey, service);
    } catch (error) {
      await close();
      throw error instanceof LegacyProviderSettingsConflict || error instanceof LegacyModelSettingsConflict ? error : normalizeError(error, 'storage-unavailable');
    }
  } };
}

// Public API compatibility. Both names use the same owner and storage format.
export type ModelsJsonStoreOptions = ModelsConfigStoreOptions;
export const createModelsJsonStoreComponent = createModelsConfigStoreComponent;
