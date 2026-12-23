import { assert, equalJson, keys, modelSettingsInput, providerSettingsInput, record, validateModelSettings, validateProviderSettings } from './domain.js';
import type { ModelsJsonEditDecisions } from './json-store-domain.js';
import { modelSettingsIdentity, pick, requiredString, versionFields } from './store-domain.js';
import type { JsonValue, ModelSettings, ProviderSettingsRecord, Versioned } from './types.js';

const revisionKeys = ['id', 'revision', 'versionId'] as const;
const providerConfig = (row: ProviderSettingsRecord) => ({ ...pick(row, revisionKeys), ...providerSettingsInput(row) });
const modelConfig = (row: ModelSettings) => ({ ...pick(row, revisionKeys), ...pick(row, modelSettingsIdentity), ...modelSettingsInput(row) });

// Offline edits have no installed driver to validate the native extension payload.
const credentialFields = new Set([
  'header', 'headers', 'extraheaders', 'httpheaders', 'requestheaders', 'authheader', 'auth', 'authentication', 'authorization', 'proxyauthorization', 'cookie',
  'apikey', 'xapikey', 'xgoogapikey', 'credential', 'credentials', 'credentialref', 'password', 'secret', 'clientsecret',
  'token', 'authtoken', 'xauthtoken', 'bearertoken', 'accesstoken', 'refreshtoken',
]);
function checkParameterValue(value: JsonValue): void {
  if (typeof value === 'string') {
    assert(!/^[ \t]*(?:(?:proxy-)?authorization|x-(?:goog-)?api-key)[ \t]*:/imu.test(value));
  } else if (Array.isArray(value)) value.forEach(checkParameterValue);
  else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      assert(!credentialFields.has(key.replace(/[-_.\s]/gu, '').toLowerCase()));
      checkParameterValue(child);
    }
  }
}

/** Project only the editable settings and the identities needed to check a later edit. */
export function editableConfig(storeId: string, providers: readonly ProviderSettingsRecord[], models: readonly ModelSettings[]) {
  requiredString(storeId);
  return { schemaVersion: 4 as const, storeId, providerSettings: providers.map(providerConfig), modelSettings: structuredClone(models.map(modelConfig)) };
}

function changedRows<T extends Versioned>(input: unknown, current: readonly T[], project: (row: T) => object, fixed: readonly (keyof T)[]) {
  assert(Array.isArray(input) && input.length === current.length);
  const remaining = new Map(current.map(row => [row.id, row]));
  const changes: { previous: T; next: T }[] = [];
  for (const row of input as unknown[]) {
    assert(record(row) && typeof row.id === 'string');
    const previous = remaining.get(row.id);
    assert(previous);
    remaining.delete(row.id);
    const original = project(previous);
    if (equalJson(row, original)) continue;
    const fields = Object.keys(original);
    keys(row, fields);
    assert(Object.keys(row).length === fields.length);
    assert(row.revision === previous.revision && row.versionId === previous.versionId);
    const next = { ...previous, ...row };
    assert(fixed.every(key => next[key] === previous[key]));
    changes.push({ previous, next });
  }
  return changes;
}

/** Check a complete stopped-process edit against the current store before planning any writes. */
export function configEdits(input: unknown, storeId: string, providers: readonly ProviderSettingsRecord[], models: readonly ModelSettings[],
  decisions: ModelsJsonEditDecisions): { providers: ProviderSettingsRecord[]; models: ModelSettings[] } {
  requiredString(storeId);
  keys(input, ['schemaVersion', 'storeId', 'providerSettings', 'modelSettings']);
  assert(input.schemaVersion === 4 && input.storeId === storeId);
  const providerEdits = changedRows(input.providerSettings, providers, providerConfig, ['protocolId']);
  const modelEdits = changedRows(input.modelSettings, models, modelConfig, modelSettingsIdentity);
  const revise = ({ id, createdAt, revision }: Versioned) => versionFields({
    id, createdAt, revision: revision + 1, versionId: decisions.versionId(id, revision + 1), updatedAt: decisions.now,
  });
  return {
    providers: providerEdits.map(({ previous, next }) => {
      validateProviderSettings(providerSettingsInput(next));
      const rotate = next.baseUrl !== previous.baseUrl || next.auth !== previous.auth;
      return { ...next, ...revise(next), historyScopeEpoch: rotate ? decisions.historyScopeEpoch(next.id) : previous.historyScopeEpoch };
    }),
    models: modelEdits.map(({ previous, next }) => {
      const parameters = next.parameters;
      assert(record(parameters) && parameters.protocolId === previous.parameters.protocolId);
      // Legacy payloads can be retained verbatim or replaced with current parameters.
      const changed = !equalJson(parameters, previous.parameters);
      assert(!changed || parameters.formatVersion === 1);
      validateModelSettings({ ...modelSettingsInput(next), parameters: { ...parameters, formatVersion: 1 } });
      if (changed) checkParameterValue(parameters.value);
      return { ...structuredClone(next), ...revise(next) };
    }),
  };
}
