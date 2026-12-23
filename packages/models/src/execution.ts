import { randomUUID } from 'node:crypto';
import { assert, equalJson, immutable, json, keys, record } from './domain.js';
import { modelsError, normalizeError } from './errors.js';
import { nativeDiagnostic, sanitizeDiagnostic } from './diagnostics.js';
import { abortLink, deferred, joinOperation } from './lifecycle.js';
import { addResourceRefs, captureResourceRefs, captureResourceResolver, requireResourceSet, restoreResourceRefs } from './resources.js';
import { defaultRetryDelaysMs, retryDelay } from './retry.js';
import type { EffectiveCapabilities, ProtocolOperation, ProviderSettingsInput } from './types.js';
import type { NativeContinuation, NativeManagedSend, NativeExchangeOptions, NativeExecution, NativeExitReport, NativeHistoryPrefix, NativeImageResourceRef, NativeModelSnapshot, NativeObject, NativeProtocol, NativeRecordDraft, NativeReply, NativeRestoreState, NativeResourceResolver } from './native-types.js';

/** How long a provider may keep a request alive with waiting signals alone. */
const defaultWaitingLimitMs = 600_000;

export interface MaterializedNativeContinuation {
  readonly state: NativeObject;
  readonly modelSnapshot: NativeModelSnapshot;
  readonly resourceRefs: readonly NativeImageResourceRef[];
  readonly previousRecordId: string;
}

export interface ExecutionResources {
  readonly protocol: NativeProtocol;
  readonly managedSend?: (exchangeId: string) => NativeManagedSend;
  readonly provider: ProviderSettingsInput;
  readonly credential?: string;
  readonly snapshot: NativeModelSnapshot;
  readonly capabilities: EffectiveCapabilities;
  readonly restore?: NativeRestoreState;
  readonly historyPrefix?: NativeHistoryPrefix;
  readonly continuation?: MaterializedNativeContinuation;
  readonly captureContinuation?: (continuation: MaterializedNativeContinuation) => NativeContinuation | undefined;
  readonly resources?: NativeResourceResolver;
  readonly retryDelaysMs?: readonly number[];
  readonly waitingLimitMs?: number;
  readonly controller: AbortController;
  readonly onRelease: (cleanupFailed?: boolean) => void;
}
export function createExecution(input: ExecutionResources): NativeExecution {
  let credential = input.credential;
  input = { ...input, credential: undefined };
  const snapshot = immutable(input.snapshot), capabilities = immutable(input.capabilities);
  const recordFormatVersion = input.protocol.recordFormatVersion ?? 1, retryDelays = input.retryDelaysMs ?? defaultRetryDelaysMs, waitingLimitMs = input.waitingLimitMs ?? defaultWaitingLimitMs;
  let resources = captureResourceResolver(input.resources);
  const resourceRefs = input.continuation
    ? new Map(input.continuation.resourceRefs.map(ref => [ref.id, ref]))
    : restoreResourceRefs(input.restore?.records ?? []);
  for (const record of input.restore?.records ?? []) if (record.kind === 'request') requireResourceSet(input.protocol.resourceIds?.(record.payload as NativeObject) ?? [], captureResourceRefs(record.resourceRefs));
  const prefix = input.historyPrefix;
  if (prefix !== undefined) {
    if (!input.protocol.supportsHistoryPrefix) throw modelsError('capability-unsupported');
    keys(prefix, ['state', 'resourceRefs']); assert(record(prefix.state) && json(prefix.state));
    const refs = captureResourceRefs(prefix.resourceRefs);
    requireResourceSet(input.protocol.resourceIds?.(prefix.state) ?? [], refs);
    if (refs.length && !capabilities.imageInput) throw modelsError('capability-unsupported');
    addResourceRefs(resourceRefs, refs);
  }
  let context = input.continuation?.state ?? immutable(input.protocol.restore(input.restore?.records ?? [], prefix?.state));
  let previousId = input.continuation?.previousRecordId ?? input.restore?.records.at(-1)?.id ?? null;
  input = { ...input, restore: undefined, historyPrefix: undefined, continuation: undefined, resources: undefined };
  let state: 'open' | 'closing' | 'closed' = 'open';
  let active: ProtocolOperation<NativeReply> | undefined;
  let prepared = false, cleanupFailed = false, released = false, restorable = true;
  let closePromise: Promise<NativeExitReport> | undefined;
  const records: NativeRecordDraft[] = [];
  const release = () => {
    if (released) return;
    released = true; state = 'closed'; credential = undefined; resources = undefined; context = {}; resourceRefs.clear();
    input.controller.signal.removeEventListener('abort', onAbort);
    input.onRelease(cleanupFailed);
  };
  const close = (): Promise<NativeExitReport> => {
    if (closePromise) return closePromise;
    const canCapture = !active && !prepared && !input.controller.signal.aborted;
    state = 'closing'; prepared = false;
    const owned = active;
    closePromise = Promise.resolve().then(async () => {
      try {
        if (owned) { try { await owned.done; } catch { cleanupFailed = true; } }
        const last = records.at(-1);
        const canRestore = !cleanupFailed && restorable && last?.kind === 'response';
        const report: NativeExitReport = immutable({ records,
          ...(canRestore ? { restoreState: { protocolId: snapshot.protocolId, recordFormatVersion, modelSnapshot: snapshot } } : {}),
          cleanup: cleanupFailed ? 'failed' : 'succeeded' });
        const continuation = canCapture && canRestore ? input.captureContinuation?.(Object.freeze({
          state: context, modelSnapshot: snapshot, resourceRefs: Object.freeze([...resourceRefs.values()]), previousRecordId: last.id,
        })) : undefined;
        return continuation ? Object.freeze({ ...report, continuation }) : report;
      } finally { release(); }
    });
    input.controller.abort();
    return closePromise;
  };
  const onAbort = () => { void close(); };
  input.controller.signal.addEventListener('abort', onAbort, { once: true });
  return Object.freeze({ snapshot, capabilities, recordFormatVersion, signal: input.controller.signal, close,
    prepareExchange(intent, options: NativeExchangeOptions = {}) {
      if (state !== 'open' || input.controller.signal.aborted) throw modelsError('closed');
      if (active || prepared) throw modelsError('busy');
      assert(json(intent)); const captured = immutable(intent);
      keys(options, ['resourceRefs', 'responseMode']);
      const responseMode = options.responseMode;
      assert(responseMode === undefined || responseMode === 'stream' || responseMode === 'complete');
      if (responseMode !== undefined && (!input.protocol.descriptor.responseModes?.includes(responseMode) || responseMode === 'stream' && !capabilities.streaming)) throw modelsError('capability-unsupported');
      const addedRefs = captureResourceRefs((options as NativeExchangeOptions).resourceRefs);
      requireResourceSet(input.protocol.resourceIds?.(captured) ?? [], addedRefs);
      if (addedRefs.length && !capabilities.imageInput) throw modelsError('capability-unsupported');
      assert(recordFormatVersion === 2 || addedRefs.length === 0);
      const nextRefs = new Map(resourceRefs); addResourceRefs(nextRefs, addedRefs);
      const requestBody = immutable(input.protocol.prepare({ state: context, intent: captured, remoteModelId: snapshot.remoteModelId, parameters: snapshot.parameters.value, capabilities, ...(responseMode === undefined ? {} : { responseMode }) }));
      assert(json(requestBody));
      const requestRefs = [...new Set(input.protocol.resourceIds?.(requestBody) ?? [])].map(id => { const ref = nextRefs.get(id); assert(ref); return ref; });
      if (requestRefs.length && !capabilities.imageInput) throw modelsError('capability-unsupported');
      if (requestRefs.length && !resources) throw modelsError('resource-unavailable');
      const exchangeId = randomUUID();
      const resourceMetadata = recordFormatVersion === 2 ? { resourceRefs: addedRefs } : {};
      const request = immutable({ protocolId: snapshot.protocolId, exchangeId, intent: captured, precedingRecordId: previousId, ...resourceMetadata });
      const record: NativeRecordDraft = immutable({ id: randomUUID(), exchangeId, protocolId: snapshot.protocolId, recordFormatVersion, kind: 'request', payload: captured, ...resourceMetadata });
      prepared = true; let started = false;
      return Object.freeze({ exchangeId, request, record,
        start(onEvent?: (event: NativeObject) => void): ProtocolOperation<NativeReply> {
          if (state !== 'open' || input.controller.signal.aborted) throw modelsError('closed');
          if (started || !prepared || active) throw modelsError('busy');
          assert(onEvent === undefined || typeof onEvent === 'function');
          started = true; prepared = false; records.push(record);
          const result = deferred<NativeReply>(), done = deferred<void>();
          const controller = new AbortController(), unlink = abortLink(input.controller.signal, controller);
          let observer = onEvent, timedOut = false, awaitingResponse = true, received = false, lastEventAt = performance.now();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const stopTimeout = () => {
            awaitingResponse = false;
            if (timer !== undefined) clearTimeout(timer);
            timer = undefined;
          };
          const resetTimeout = (pauseMs = 0) => {
            if (!awaitingResponse || controller.signal.aborted) return;
            if (timer !== undefined) clearTimeout(timer);
            timer = setTimeout(() => { timedOut = true; controller.abort(); }, pauseMs + input.provider.timeoutMs);
          };
          resetTimeout();
          const event = (value: NativeObject) => {
            if (!awaitingResponse || controller.signal.aborted) return;
            // Liveness belongs to the request, even without a display observer.
            received = true; lastEventAt = performance.now(); resetTimeout();
            if (!observer) return;
            try { const returned: unknown = observer(immutable(value)); if (returned && typeof (returned as PromiseLike<unknown>).then === 'function') void Promise.resolve(returned).catch(() => { observer = undefined; }); }
            catch { observer = undefined; }
          };
          // Repeated sends share one limit, so waiting signals cannot hold a request open indefinitely.
          const onWaiting = () => { if (performance.now() - lastEventAt < waitingLimitMs) resetTimeout(); };
          const retry = (error: unknown, attempt: number) => {
            // Received content may already be displayed; only an unanswered request can be sent again.
            if (received || nativeDiagnostic(error)) return undefined;
            const delay = retryDelay(normalizeError(error), attempt, retryDelays, Math.random());
            if (delay !== undefined) resetTimeout(delay);
            return delay;
          };
          const handle = Object.freeze({ result: result.promise, done: done.promise, cancel: () => controller.abort() });
          active = handle;
          void Promise.resolve().then(async () => {
            let candidate: NativeObject | undefined, next: NativeObject | undefined, diagnostic: NativeObject | undefined;
            let failure: ReturnType<typeof modelsError> | undefined;
            try {
              if (controller.signal.aborted) throw modelsError('cancelled');
              const allowed = new Map(requestRefs.map(ref => [ref.id, ref]));
              const reader = resources;
              const restricted: NativeResourceResolver | undefined = reader ? { read(ref, options) { const known = allowed.get(ref.id); assert(known && equalJson(known, ref)); return reader.read(known, options); } } : undefined;
              const operation = input.protocol.exchange({ managedSend: input.managedSend?.(exchangeId), provider: input.provider, credential, retry, onWaiting, signal: controller.signal, request: requestBody, onEvent: event, resources: restricted, resourceRefs: requestRefs });
              // Capture a diagnostic candidate even if transport cleanup subsequently fails.
              void operation.result.then(value => { stopTimeout(); candidate = immutable(value); }, error => { stopTimeout(); diagnostic = nativeDiagnostic(error); }).catch(() => {});
              candidate = immutable(await joinOperation(operation, controller.signal));
              assert(json(candidate));
              next = immutable(input.protocol.commit({ state: context, intent: captured, request: requestBody, response: candidate }));
              assert(json(next));
            } catch (error) { diagnostic ??= nativeDiagnostic(error); failure = normalizeError(error); }
            stopTimeout(); unlink(); observer = undefined;
            if (failure?.code !== 'cleanup-failure' && controller.signal.aborted) failure = modelsError(timedOut ? 'timeout' : 'cancelled');
            let responseRecord: NativeRecordDraft | undefined;
            if (failure) restorable = false;
            if (!failure && candidate && next) {
              context = next;
              addResourceRefs(resourceRefs, addedRefs);
              responseRecord = immutable({ id: randomUUID(), exchangeId, protocolId: snapshot.protocolId, recordFormatVersion, kind: 'response', payload: candidate });
              records.push(responseRecord); previousId = responseRecord.id;
            } else if (diagnostic ?? candidate) records.push(immutable({ id: randomUUID(), exchangeId, protocolId: snapshot.protocolId, recordFormatVersion, kind: 'diagnostic', payload: sanitizeDiagnostic((diagnostic ?? candidate)!, credential) }));
            active = undefined;
            if (failure?.code === 'cleanup-failure') { cleanupFailed = true; state = 'closing'; done.reject(failure); void close(); }
            else done.resolve();
            if (failure) result.reject(failure);
            else result.resolve(immutable({ exchangeId, response: candidate!, records: [record, responseRecord!] }));
          }).catch(() => {
            stopTimeout(); unlink(); observer = undefined; active = undefined; cleanupFailed = true;
            const error = modelsError('cleanup-failure'); done.reject(error); result.reject(error); void close();
          });
          return handle;
        },
      });
    },
  } satisfies NativeExecution);
}

function validateHistoryScope(old: NativeModelSnapshot, snapshot: NativeModelSnapshot): void {
  assert(old?.schemaVersion === 3);
  // Legacy function declarations are revalidated against the complete outbound body.
  // A recorded managed binding, once present, must remain exact on native reuse.
  if (old.managedToolFingerprint !== undefined) assert(old.managedToolFingerprint === snapshot.managedToolFingerprint);
  for (const key of ['modelId', 'modelDefinitionId', 'providerDefinitionId', 'modelDefinitionVersionId', 'remoteModelId', 'providerId', 'protocolId', 'historyScopeEpoch'] as const) assert(old[key] === snapshot[key]);
}

/** Cached state belongs to the exact live registration. Cold restore supports additional compatibility transitions. */
export function validateContinuation(continuation: MaterializedNativeContinuation, snapshot: NativeModelSnapshot): void {
  const old = continuation.modelSnapshot;
  validateHistoryScope(old, snapshot);
  assert(old.registrationGenerationId === snapshot.registrationGenerationId && old.protocolVersion === snapshot.protocolVersion &&
    equalJson(old.parameters, snapshot.parameters) && equalJson(old.capabilities, snapshot.capabilities));
}

/** Scope changes never rewrite native history or use a credential reference as identity. */
export function validateRestore(restore: NativeRestoreState, snapshot: NativeModelSnapshot, protocol: NativeProtocol): void {
  keys(restore, ['protocolId', 'recordFormatVersion', 'modelSnapshot', 'records']);
  const format = protocol.recordFormatVersion ?? 1;
  assert(restore.protocolId === snapshot.protocolId && (restore.recordFormatVersion === format || format === 2 && restore.recordFormatVersion === 1) && Array.isArray(restore.records));
  const old = restore.modelSnapshot; validateHistoryScope(old, snapshot);
  assert(protocol.canRestoreVersion ? protocol.canRestoreVersion(old.protocolVersion) : old.protocolVersion === snapshot.protocolVersion);
  // Streaming changes transport delivery, not the archived native context.
  const { imageInput: oldImage, streaming: oldStreaming, ...oldCapabilities } = old.capabilities;
  const { imageInput: nextImage, streaming: nextStreaming, ...nextCapabilities } = snapshot.capabilities;
  assert(typeof oldStreaming === 'boolean' && typeof nextStreaming === 'boolean');
  const additiveImages = oldImage === false && nextImage === true && restore.records.every(item => !item.resourceRefs?.length &&
    (item.kind !== 'request' || !(protocol.resourceIds?.(item.payload as NativeObject) ?? []).length));
  assert(equalJson(old.parameters, snapshot.parameters) && equalJson(oldCapabilities, nextCapabilities) && (oldImage === nextImage || additiveImages));
  restoreResourceRefs(restore.records);
  assert(!restore.records.some(item => item.resourceRefs?.length) || oldImage === true && nextImage === true);
  const ids = new Set<string>(); let request: NativeRecordDraft | undefined;
  for (const item of restore.records) {
    assert(item.protocolId === snapshot.protocolId && (item.recordFormatVersion === format || format === 2 && item.recordFormatVersion === 1) && typeof item.id === 'string' && !ids.has(item.id) && json(item.payload)); ids.add(item.id);
    if (item.kind === 'request') { assert(!request); request = item; }
    else { assert(item.kind === 'response' && request?.exchangeId === item.exchangeId); request = undefined; }
  }
  assert(!request && restore.records.length > 0);
}
