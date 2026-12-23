import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { equalJson, record } from './domain.js';
import { modelsError } from './errors.js';
import { readModelsJsonFile } from './json-record-reader.js';
import { parseModelsJsonSnapshot } from './json-store-domain.js';
import type { ModelsJsonEditDecisions, ModelsJsonSnapshot } from './json-store-domain.js';
import { modelRecord, providerRecord, sourceIdentity } from './store-domain.js';
import type { Model, Provider } from './types.js';

// The new database is still private. Check the exact sequence of records
// written to each table, including versions with identical semantic content.
function importWriter(db: DatabaseSync) {
  const tables = new Map<string, { insert: ReturnType<DatabaseSync['prepare']>; hash: ReturnType<typeof createHash>; count: number }>();
  function insert(table: string, value: object, ...keys: SQLInputValue[]) {
    let writer = tables.get(table);
    if (!writer) {
      const placeholders = [...keys, null].map(() => '?').join(',');
      writer = { insert: db.prepare(`INSERT INTO ${table} VALUES(${placeholders})`), hash: createHash('sha256'), count: 0 };
      tables.set(table, writer);
    }
    const encoded = JSON.stringify(value);
    writer.insert.run(...keys, encoded);
    writer.hash.update(encoded).update('\n');
    writer.count++;
  }
  async function verify() {
    for (const [table, writer] of tables) {
      const hash = createHash('sha256');
      let count = 0;
      for (const row of db.prepare(`SELECT record FROM ${table} ORDER BY rowid`).iterate()) {
        hash.update(String(row.record)).update('\n');
        if (++count % 2048 === 0) await setImmediate();
      }
      if (count !== writer.count || !hash.digest().equals(writer.hash.digest())) throw modelsError('storage-unavailable');
    }
    if (db.prepare('PRAGMA foreign_key_check').get() || db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw modelsError('storage-unavailable');
  }
  return { insert, verify };
}

function remember<T extends Provider | Model>(latest: Map<string, T>, value: T) {
  const previous = latest.get(value.id);
  if (previous && (previous.createdAt !== value.createdAt || sourceIdentity(previous.source) !== sourceIdentity(value.source) ||
    ('providerId' in previous && 'providerId' in value && previous.providerId !== value.providerId))) throw modelsError('invalid-config');
  if (!previous || previous.revision < value.revision) latest.set(value.id, value);
}

/** Import into an empty transaction. Only the latest definition per ID is
 * needed in memory. SQLite enforces uniqueness across the entire history. */
export async function importModelsSnapshot(db: DatabaseSync, source: string | ModelsJsonSnapshot, decisions: ModelsJsonEditDecisions): Promise<string | null> {
  const { insert, verify } = importWriter(db);
  const providers = new Map<string, Provider>(), models = new Map<string, Model>();
  const providerVersion = (item: Provider) => insert('provider_definition_versions', item, item.id, item.revision, item.versionId);
  const modelVersion = (item: Model) => insert('model_definition_versions', item, item.id, item.revision, item.versionId);
  let input: unknown = source, sourceHash: string | null = null;
  if (typeof source === 'string') {
    const { document, digest } = await readModelsJsonFile(source, (kind, raw) => {
      if (kind === 'providers') {
        const item = providerRecord(raw as Provider);
        if (!equalJson(raw, item)) throw modelsError('invalid-config');
        remember(providers, item);
        providerVersion(item);
      } else {
        const item = modelRecord(raw as Model);
        if (!equalJson(raw, item)) throw modelsError('invalid-config');
        remember(models, item);
        modelVersion(item);
      }
    });
    if (!record(document) || !record(document.history) || !Array.isArray(document.history.providers) || !Array.isArray(document.history.models)) throw modelsError('invalid-config');
    input = { ...document, history: { ...document.history, providers: [...providers.values()], models: [...models.values()] } };
    sourceHash = digest;
  }
  const pinned = db.prepare('SELECT record FROM model_definition_versions WHERE version_id=?');
  const snapshot = parseModelsJsonSnapshot(input, decisions, id => {
    const row = pinned.get(id);
    return row ? JSON.parse(String(row.record)) as Model : undefined;
  });
  // Legacy stopped-process edits append revisions after the reconciled input.
  for (const item of snapshot.history.providers.slice(providers.size)) providerVersion(item);
  for (const item of snapshot.history.models.slice(models.size)) modelVersion(item);
  for (const item of snapshot.providers) {
    const ref = item.source.kind === 'external' ? item.source : undefined;
    insert('provider_definitions', item, item.id, item.revision, ref?.sourceId ?? null, ref?.providerId ?? null);
  }
  for (const item of snapshot.models) {
    const ref = item.source.kind === 'external' ? item.source : undefined;
    insert('model_definitions', item, item.id, item.providerId, item.revision, ref?.sourceId ?? null, ref?.providerId ?? null, ref?.modelId ?? null);
  }
  for (const item of snapshot.providerSettings) insert('provider_settings', item, item.id, item.revision);
  for (const item of snapshot.history.providerSettings) insert('provider_settings_versions', item, item.id, item.revision, item.versionId);
  for (const item of snapshot.history.retiredConnections) insert('retired_provider_settings', item, item.versionId);
  for (const item of snapshot.modelSettings) insert('model_settings', item, item.id, item.runtimeModelId, item.providerId, item.revision);
  for (const item of snapshot.history.modelSettings) insert('model_settings_versions', item, item.id, item.runtimeModelId, item.revision, item.versionId);
  for (const item of snapshot.syncStates) insert('provider_sync_states', item, item.providerId);
  for (const item of snapshot.sources) insert('sources', item, item.sourceId);
  for (const item of snapshot.credentialIntents) insert('credential_intents', item, item.id);
  await verify();
  return sourceHash;
}
