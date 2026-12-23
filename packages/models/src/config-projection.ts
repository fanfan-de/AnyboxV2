import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open } from 'node:fs/promises';
import type { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { configEdits, editableConfig } from './config-edits.js';
import { currentHash, digest, fileInfo, publishFile, withTemporaryFile, writeConfig } from './config-files.js';
import { modelsError, normalizeError } from './errors.js';
import { readModelsJsonFile } from './json-record-reader.js';
import type { LegacyParameterConverter } from './native-types.js';
import { upgradeProviderParameters } from './store.js';
import type { SettingsProjection } from './store.js';
import type { ModelSettings, ProviderSettingsRecord } from './types.js';

async function preserveSource(path: string, token: string, hash: string) {
  const backup = `${path}.v3.bak`;
  if (await fileInfo(backup)) {
    if (await currentHash(backup) !== hash) throw modelsError('conflict');
    return;
  }
  await withTemporaryFile(backup, token, async temporary => {
    await pipeline(createReadStream(path), createWriteStream(temporary));
    const file = await open(temporary, 'r+');
    try { await file.sync(); } finally { await file.close(); }
    if (await currentHash(temporary) !== hash || await fileInfo(backup)) throw modelsError('conflict');
    await publishFile(temporary, backup);
  });
}

function applyEdits(db: DatabaseSync, edits: ReturnType<typeof configEdits>) {
  for (const item of edits.providers) {
    const encoded = JSON.stringify(item);
    db.prepare('INSERT INTO provider_settings_versions VALUES(?,?,?,?)').run(item.id, item.revision, item.versionId, encoded);
    db.prepare('UPDATE provider_settings SET revision=?,record=? WHERE id=?').run(item.revision, encoded, item.id);
  }
  for (const item of edits.models) {
    const encoded = JSON.stringify(item);
    db.prepare('INSERT INTO model_settings_versions VALUES(?,?,?,?,?)').run(item.id, item.runtimeModelId, item.revision, item.versionId, encoded);
    db.prepare('UPDATE model_settings SET revision=?,record=? WHERE id=?').run(item.revision, encoded, item.id);
  }
}

/** pending_hash is the exact pre-commit input. On restart, only that input
 * or the committed projection may complete an interrupted export. */
export async function openSettingsProjection(db: DatabaseSync, path: string, token: string, converters: Readonly<Record<string, LegacyParameterConverter>>): Promise<SettingsProjection> {
  const metadata = db.prepare('SELECT store_id,legacy_hash,pending_hash FROM models_config WHERE singleton=1');
  const state = metadata.get();
  if (!state || typeof state.store_id !== 'string' || !state.store_id) throw modelsError('storage-unavailable');
  const storeId = state.store_id;
  const settings = <T>(table: string) => db.prepare(`SELECT record FROM ${table} ORDER BY id`).all().map(row => JSON.parse(String(row.record)) as T);
  const providers = () => settings<ProviderSettingsRecord>('provider_settings');
  const models = () => settings<ModelSettings>('model_settings');
  const encode = () => Buffer.from(JSON.stringify(editableConfig(storeId, providers(), models()), null, 2) + '\n');
  let expected = await currentHash(path);
  const stage = () => { db.prepare('UPDATE models_config SET pending_hash=? WHERE singleton=1').run(expected); };
  const publish = async () => {
    const pending = metadata.get()!;
    if (pending.pending_hash === null) return;
    const bytes = encode(), next = digest(bytes), current = await currentHash(path);
    if (current !== pending.pending_hash && current !== next) throw modelsError('conflict');
    if (pending.legacy_hash !== null) await preserveSource(path, token, String(pending.legacy_hash));
    if (current !== next) await writeConfig(path, token, bytes, current);
    expected = next;
    db.exec('UPDATE models_config SET pending_hash=NULL, legacy_hash=NULL WHERE singleton=1');
  };
  if (state.pending_hash !== null) await publish();
  let edits: ReturnType<typeof configEdits> = { providers: [], models: [] };
  if (expected && expected !== digest(encode())) {
    const input = await readModelsJsonFile(path, () => { throw modelsError('invalid-config'); });
    if (input.digest !== expected) throw modelsError('conflict');
    edits = configEdits(input.document, storeId, providers(), models(), {
      now: new Date().toISOString(), versionId: () => randomUUID(), historyScopeEpoch: () => randomUUID(),
    });
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    applyEdits(db, edits);
    const upgraded = upgradeProviderParameters(db, converters);
    if (upgraded || !expected || edits.providers.length || edits.models.length) stage();
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  await publish();
  return {
    async check() {
      try {
        await publish();
        if (await currentHash(path) !== expected) throw modelsError('conflict');
      } catch (error) { throw normalizeError(error, 'storage-unavailable'); }
    },
    stage, publish,
  };
}
