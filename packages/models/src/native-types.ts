import type { DeclaredCapabilities, EffectiveCapabilities, JsonValue, ModelInput, ModelQuery, ProtocolConnection, ProtocolDescriptor, ProtocolOperation, ProviderSettingsInput, RunnableModelSummary } from './types.js';

export type NativeObject = Readonly<Record<string, JsonValue>>;
export type NativeResponseMode = 'stream' | 'complete';
export interface NativeExchangeOptions {
  readonly resourceRefs?: readonly NativeImageResourceRef[];
  readonly responseMode?: NativeResponseMode;
}
export interface GenerateTextInput {
  readonly modelId: string;
  readonly instruction?: string;
  readonly input: string;
  /**
   * Transport only; the result contract is identical. `complete` (default) must finish within the provider
   * inactivity timeout, while `stream` restarts that timeout on every received event.
   */
  readonly responseMode?: NativeResponseMode;
  /**
   * Trusted synchronous inspection of the exact snapshot that will serve this call, after its execution
   * opens and before any request is prepared. Throwing rejects the generation with `unavailable`.
   */
  readonly admit?: (snapshot: NativeModelSnapshot) => void;
  readonly signal?: AbortSignal;
}
export interface GenerateTextResult {
  readonly text: string;
  readonly modelId: string;
  readonly modelRevision: number;
  readonly protocolId: string;
}
export interface NativeTextGenerationAdapter<I extends NativeObject = NativeObject, R extends NativeObject = NativeObject> {
  createIntent(input: { readonly instruction?: string; readonly input: string }): I;
  validateParameters(parameters: NativeObject): void;
  readText(response: R): string;
}
export interface NativeImageResourceRef {
  readonly id: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly mimeType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
}
/** Per-execution trusted port. Neither the reader nor its handles enter records. */
export interface NativeResourceResolver {
  read(resource: NativeImageResourceRef, options: { readonly signal: AbortSignal }): ProtocolOperation<Uint8Array>;
}
export interface NativeParameters { readonly protocolId: string; readonly formatVersion: 1; readonly value: NativeObject }
/** Read-only representation for an extension whose old settings need a converter. */
export interface LegacyParameters { readonly protocolId: string; readonly formatVersion: 0; readonly value: NativeObject }
export type StoredParameters = NativeParameters | LegacyParameters;
export type LegacyParameterConverter = (value: NativeObject) => NativeObject;
export interface NativeModelSnapshot {
  readonly schemaVersion: 3;
  readonly managedToolFingerprint?: string;
  readonly modelDefinitionId: string;
  readonly providerDefinitionId: string;
  readonly modelDefinitionVersionId: string;
  readonly modelId: string;
  readonly modelRevision: number;
  readonly modelVersionId: string;
  readonly providerId: string;
  readonly providerRevision: number;
  readonly providerVersionId: string;
  readonly remoteModelId: string;
  readonly protocolId: string;
  readonly protocolVersion: string;
  readonly registrationGenerationId: string;
  readonly historyScopeEpoch: string;
  readonly parameters: NativeParameters;
  readonly capabilities: EffectiveCapabilities;
  /** Optional display metadata; it is not part of native restore compatibility. */
  readonly limits?: ModelInput['limits'];
}
export interface NativeRecordDraft {
  readonly id: string;
  readonly exchangeId: string;
  readonly protocolId: string;
  readonly recordFormatVersion: 1 | 2;
  readonly kind: 'request' | 'response' | 'diagnostic';
  /** Requests store the newly appended intent, never a duplicate of the whole history. */
  readonly payload: JsonValue;
  readonly resourceRefs?: readonly NativeImageResourceRef[];
}
export interface NativeRestoreMetadata {
  readonly protocolId: string;
  readonly recordFormatVersion: 1 | 2;
  readonly modelSnapshot: NativeModelSnapshot;
}
/** The host resolves the immutable parent path before opening; never persist this expanded array per node. */
export interface NativeRestoreState extends NativeRestoreMetadata { readonly records: readonly NativeRecordDraft[] }
/** Trusted host history already encoded for the leased protocol. Rebuilt by the host when resuming. */
export interface NativeHistoryPrefix {
  readonly state: NativeObject;
  readonly resourceRefs?: readonly NativeImageResourceRef[];
}
declare const nativeContinuationIdentity: unique symbol;
/** Optional process-local continuation for the same registered driver and model scope. Persist native records for recovery. */
export interface NativeContinuation {
  readonly [nativeContinuationIdentity]: true;
  readonly resourceRefs: readonly NativeImageResourceRef[];
}
export interface NativeReply<R extends NativeObject = NativeObject> { readonly exchangeId: string; readonly response: R; readonly records: readonly NativeRecordDraft[] }
export interface NativeExitReport {
  /** Only records produced by this execution, not records supplied through restore. */
  readonly records: readonly NativeRecordDraft[];
  readonly restoreState?: NativeRestoreMetadata;
  readonly continuation?: NativeContinuation;
  readonly cleanup: 'succeeded' | 'failed';
}
export interface NativeRequestRecipe<I extends NativeObject = NativeObject> {
  readonly protocolId: string;
  readonly exchangeId: string;
  readonly intent: I;
  readonly precedingRecordId: string | null;
  readonly resourceRefs?: readonly NativeImageResourceRef[];
}
export interface PreparedNativeExchange<I extends NativeObject = NativeObject, R extends NativeObject = NativeObject, E extends NativeObject = NativeObject> {
  readonly exchangeId: string;
  readonly request: NativeRequestRecipe<I>;
  readonly record: NativeRecordDraft;
  start(onEvent?: (event: E) => void): ProtocolOperation<NativeReply<R>>;
}
export interface NativeExecution<I extends NativeObject = NativeObject, R extends NativeObject = NativeObject, E extends NativeObject = NativeObject> {
  readonly snapshot: NativeModelSnapshot;
  readonly capabilities: EffectiveCapabilities;
  readonly signal: AbortSignal;
  readonly recordFormatVersion: 1 | 2;
  prepareExchange(intent: I, options?: NativeExchangeOptions): PreparedNativeExchange<I, R, E>;
  close(): Promise<NativeExitReport>;
}
export interface NativeProtocolLease<I extends NativeObject = NativeObject, R extends NativeObject = NativeObject, E extends NativeObject = NativeObject> {
  readonly protocolId: string;
  readonly generationId: string;
  readonly protocolVersion: string;
  readonly signal: AbortSignal;
  /** Phantom variance only: concrete bindings keep their native I/R/E types. */
  readonly types?: { readonly intent: I; readonly response: R; readonly event: E };
  release(): void;
}
/** App-owned, run-bound authorization. Only the digest of its declarations enters history. */
export interface NativeManagedTools {
  readonly functions: readonly { readonly name: string; readonly description?: string; readonly parameters: NativeObject }[];
  readonly hostedSearchTarget?: string;
  readonly bindingId?: string;
  runSend<T>(exchangeId: string, start: (signal: AbortSignal) => ProtocolOperation<T>, signal: AbortSignal): Promise<T>;
}
export type NativeManagedSend = <T>(path: string, body: unknown, signal: AbortSignal, start: (signal: AbortSignal) => ProtocolOperation<T>) => Promise<T>;

export interface OpenNativeModelInput<I extends NativeObject = NativeObject, R extends NativeObject = NativeObject, E extends NativeObject = NativeObject> {
  readonly modelId: string;
  readonly lease: NativeProtocolLease<I, R, E>;
  readonly managedTools?: NativeManagedTools;
  readonly restore?: NativeRestoreState;
  readonly historyPrefix?: NativeHistoryPrefix;
  /** Supply the exact token from a clean exit. Mutually exclusive with restore and historyPrefix. */
  readonly continuation?: NativeContinuation;
  readonly captureContinuation?: boolean;
  readonly requirements?: { readonly tools?: boolean; readonly streaming?: boolean; readonly reasoning?: boolean; readonly imageInput?: boolean };
  readonly resources?: NativeResourceResolver;
  readonly signal?: AbortSignal;
}
export interface ModelsService {
  list(query?: ModelQuery): readonly RunnableModelSummary[];
  get(modelId: string): RunnableModelSummary | undefined;
  generateText(input: GenerateTextInput): ProtocolOperation<GenerateTextResult>;
  openNative<I extends NativeObject = NativeObject, R extends NativeObject = NativeObject, E extends NativeObject = NativeObject>(input: OpenNativeModelInput<I, R, E>): Promise<NativeExecution<I, R, E>>;
}
/** Driver state is private to one execution. Native requests and responses remain protocol-shaped. */
export interface NativeProtocol<I extends NativeObject = NativeObject, R extends NativeObject = NativeObject, E extends NativeObject = NativeObject> {
  readonly descriptor: ProtocolDescriptor;
  readonly recordFormatVersion?: 1 | 2;
  readonly textGeneration?: NativeTextGenerationAdapter<I, R>;
  canRestoreVersion?(version: string): boolean;
  /** Reads only recognized image positions, never arbitrary strings or JSON keys. */
  resourceIds?(intentOrRequest: NativeObject): readonly string[];
  validateProvider(provider: ProviderSettingsInput): void;
  validateParameters(parameters: NativeObject, declared: DeclaredCapabilities): void;
  effectiveCapabilities(declared: DeclaredCapabilities, parameters: NativeObject): EffectiveCapabilities;
  /** Produces explicit values for new configurations, respecting the model's declared capabilities. */
  initialParameters?(outputLimit?: number, declared?: DeclaredCapabilities): NativeObject;
  readonly supportsHistoryPrefix?: true;
  readonly supportsManagedSend?: true;
  restore(records: readonly NativeRecordDraft[], prefix?: NativeObject): NativeObject;
  prepare(input: { readonly state: NativeObject; readonly intent: I; readonly remoteModelId: string; readonly parameters: NativeObject; readonly capabilities: EffectiveCapabilities; readonly responseMode?: NativeResponseMode }): NativeObject;
  exchange(input: ProtocolConnection & { readonly request: NativeObject; readonly onEvent: (event: E) => void; readonly resources?: NativeResourceResolver; readonly resourceRefs?: readonly NativeImageResourceRef[] }): ProtocolOperation<R>;
  commit(input: { readonly state: NativeObject; readonly intent: I; readonly request: NativeObject; readonly response: R }): NativeObject;
  discover?(input: ProtocolConnection): ProtocolOperation<readonly import('./types.js').DiscoveredModel[]>;
  check?(input: ProtocolConnection): ProtocolOperation<void>;
}
export interface ProtocolRegistration<I extends NativeObject = NativeObject, R extends NativeObject = NativeObject, E extends NativeObject = NativeObject> {
  readonly generationId: string;
  readonly protocolVersion: string;
  readonly signal: AbortSignal;
  acquire(): NativeProtocolLease<I, R, E>;
  unregister(): Promise<void>;
}
export interface ModelsProtocolsService {
  register<I extends NativeObject = NativeObject, R extends NativeObject = NativeObject, E extends NativeObject = NativeObject>(protocol: NativeProtocol<I, R, E>): ProtocolRegistration<I, R, E>;
  acquire(protocolId: string): NativeProtocolLease;
}
