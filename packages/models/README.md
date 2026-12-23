# @anybox/models

逐组件中文说明见 [Models 模块手册](../../docs/modules/models/README.md)，包含配置、Vault、目录和各原生驱动；本文保留独立包安装示例与公共契约。

Reusable Nya module owning unified sourced Provider/Model definitions, per-provider settings, runnable native configurations, credentials and protocol execution. Version 0.2 removes the unified message/result execution API. Requires Node.js 22.13+ and `@nya/core`. It has no dependency on Anybox Run, Session, tools or frontend code.

组件依赖、资源归属、统一定义与执行配置的数据关系见 [Models 模块手册](../../docs/modules/models/README.md#依赖与资源)。

## Install in an application

```ts
import { Context, FiberState } from '@nya/core'
import {
  createModelsJsonStoreComponent, createModelsVaultComponent, createModelsComponent,
  createResponsesProtocolComponent, createChatCompletionsProtocolComponent,
  createAnthropicMessagesProtocolComponent, createGeminiInteractionsProtocolComponent,
  createModelsDevCatalogSourceComponent, createModelsCatalogCacheComponent,
  createModelsCatalogComponent,
  type ModelsService, type ModelsSettingsService, type ModelsCatalogService, type ModelsProtocolsService,
} from '@anybox/models'

const root = new Context()
for (const component of [
  createModelsJsonStoreComponent({ path: '/absolute/app-data/models.json' }),
  createModelsVaultComponent({ namespace: 'com.example.app.models' }),
  createModelsComponent(),
  createResponsesProtocolComponent(),
  createChatCompletionsProtocolComponent(),
  createAnthropicMessagesProtocolComponent(),
  createGeminiInteractionsProtocolComponent(),
  // Optional public directory. Startup uses bundled/cached data before a refresh.
  createModelsDevCatalogSourceComponent(),
  createModelsCatalogCacheComponent({ path: '/absolute/app-data/models-catalog.sqlite',
    reservedPaths: ['/absolute/app-data/models.json'] }),
  createModelsCatalogComponent(),
]) {
  const fiber = root.installComponent(component)
  await fiber
  if (fiber.state !== FiberState.ACTIVE) throw new Error('Models startup failed')
}

// Trusted host request handlers obtain the current service rather than caching
// it across component restarts. Components use inject and their deps snapshot.
const settings = root.get<ModelsSettingsService>('models.settings')!
const models = root.get<ModelsService>('models')!
const catalog = root.get<ModelsCatalogService>('models.catalog')!
// Application shutdown: await root.fiber.dispose()
```

Models uses each stored protocol ID directly for configuration validation, execution and restore. It does not translate retired protocol IDs or rewrite snapshots and native records to another protocol. Unsupported protocol IDs remain readable configuration and history but are unavailable for execution.

The host chooses a private configuration file and credential namespace. Anybox Harness uses the JSON store; hosts may instead select the SQLite store implementing the same `ModelsStore` contract. Each configuration store has one exclusive owner. Public catalog caching remains a separate SQLite resource. The default vault uses macOS Keychain, Windows Credential Manager, or Linux Secret Service. An unavailable vault reports `credential-unavailable`; metadata can still be viewed. There is no plaintext or SQLite secret fallback.

The components register these services:

| Component | Provides | Injects | Owned resources |
|---|---|---|---|
| `createModelsJsonStoreComponent` | `models.store` | — | JSON configuration file, exclusive ownership, atomic writes, immutable versions and credential journal |
| `createModelsStoreComponent` | `models.store` | — | Alternate SQLite connection, transactions, immutable versions and credential journal; legacy import reader |
| `createModelsVaultComponent` | `models.vault` | — | OS vault operations and per-slot queues |
| `createModelsComponent` | `models`, `models.settings`, `models.protocols`, `models.source-data` | `models.store`, `models.vault` | Unified data, per-connection reconciliation, registrations, executions and network work |
| `createModelsDevCatalogSourceComponent` | `models.catalog-source` | — | Anonymous catalog HTTP requests, response readers and cancellation |
| `createModelsCatalogCacheComponent` | `models.catalog-cache` | — | Separate catalog SQLite connection and atomic cache writes; visible memory fallback |
| `createModelsCatalogComponent` | `models.catalog` | `models.catalog-source`, `models.catalog-cache`, `models.source-data` | Refresh timers, source exit, cache commit and shared-definition ingestion |
| Each protocol component | Registers a protocol | `models.protocols` | Native HTTP bodies, streams and protocol continuation |

The store, vault, catalog source and catalog cache ports are replaceable Nya dependencies. These are trusted internal services, not frontend APIs. Nya service names are not access-control boundaries. All components live on the same application root. Model execution depends on local settings and installed protocols; it does not depend on catalog availability.

## Unified definitions, provider settings and model settings

| Record | Responsibility |
|---|---|
| `Provider` | Definition, documentation, connection hints, source and immutable versions |
| `Model` | Provider definition, remote ID, capabilities, modalities, limits, costs, controls, source and versions |
| `ProviderSettings` | One local settings record per provider definition ID, with the endpoint, fixed protocol, auth, enabled state and a private credential reference |
| `ModelSettings` | One local record per model definition ID with the pinned definition version, capabilities, versioned parameters, enabled state and preserved runtime ID |
| `RunnableModelSummary` | Runtime selection ID, definition identity, settings, source and derived local availability |

`SourceRef` is `{ kind: 'user' }` or an `external` identity containing `sourceId`, external `providerId`, optional external `modelId` and `sourceVersion`. External identities are scoped by source, never merged by name or hostname. Network/cache/bundled describes acquisition, not origin. A user Model can belong to an external Provider. Adding an account or Key does not change the definition source.

The primary setup path uses an existing definition:

```ts
const provider = settings.providers({ sourceId: 'models.dev', search: 'OpenAI' })[0]
await settings.createProviderSettings({
  providerId: provider.id, name: provider.name, enabled: true,
  protocolId: 'responses', baseUrl: 'https://api.openai.com/v1',
  auth: 'api-key', timeoutMs: 120_000, apiKey: secretEnteredByUser,
})
const choices = models.list({ providerId: provider.id, available: true })
// Compatible text models have their settings initialized automatically.
// No per-model save or network authorization probe is required.
```

Each provider has one set of local settings and uses one protocol. Reconciliation runs after settings saves, Key changes, source ingestion, protocol registration and startup. It initializes one set of local settings per model definition. Previously saved names, enabled state, capability declarations and parameters stay in effect. Protocol initial parameters become explicit saved values, including Anthropic's bounded `4096` output default and Gemini's `generation_config.thinking_summaries: "auto"` when reasoning support is explicitly declared. Unknown capabilities remain unknown; missing reasoning modes are not inferred. Existing configurations keep their parameters, including omitted summaries or explicit `"none"`; enable summaries through a normal configuration update for future executions. `providerModels(id)` includes unavailable definitions and their reasons. A provider whose model initialization failed returns `sync.state === 'failed'`; `retryProviderSettings(id)` is idempotent and retains the Key. Synchronization states and source targets do not increment provider settings revisions.

`settings.deleteProviderSettings(id, expectedRevision)` atomically removes the provider settings, associated model configurations and synchronization state. Definitions and immutable history remain. Previously opened executions retain their captured configuration and credential. The transaction journals retired credential slots, then awaits Vault cleanup. Re-adding the provider creates a new settings revision, a fresh native history scope and new runtime model IDs.

Custom definitions use the same data pool:

```ts
const customProvider = await settings.createProvider({
  name: 'Private endpoint', connectionHints: { protocolIds: ['responses'] },
})
await settings.createProviderSettings({
  providerId: customProvider.id, name: customProvider.name, enabled: true,
  protocolId: 'responses', baseUrl: addressEnteredByUser,
  auth: 'api-key', timeoutMs: 120_000, apiKey: secretEnteredByUser,
})
const customModel = await settings.createModel({
  providerId: customProvider.id, remoteModelId: modelIdConfirmedByUser, name: 'My model',
  capabilities: unknownCapabilities(), controls: { temperature: 'unknown' },
  modalities: { input: ['text'], output: ['text'] }, limits: {},
  connectionHints: { protocolIds: ['responses'] },
})
const saved = await settings.createModelSettings({
  modelId: customModel.id, name: customModel.name, enabled: true,
  capabilities: customModel.capabilities, parameters: { protocolId: 'responses', formatVersion: 1, value: { temperature: 0.2 } },
})
await settings.updateModelSettings(customModel.id, {
  parameters: { protocolId: 'responses', formatVersion: 1, value: { temperature: 0.4 } },
}, saved.revision)
```

User definition writes always produce `user` source records; source definitions are replaced through the trusted ingestion port. Runtime selection identity, provider and pinned definition version stay stable across edits. An attempt to create a second set of model settings returns a conflict.

`builtinProviderTemplates` supplies optional endpoint/protocol defaults and an explicit `sourceRef`. It is not a runtime brand registry. `resolveCatalogConnections` uses installed protocols and definition hints; SDK labels never dynamically import implementations. A registered extension may declare `descriptor.sourceMappings` for a known source/protocol mapping. Addresses exclude endpoint suffixes, query strings and URL credentials.

| Operation | Settings API |
|---|---|
| Definition queries/history | `providers(query?)`, `models(query?)`, `providerHistory(id)`, `modelHistory(id)` |
| User definitions | `createProvider`, `updateProvider`, `createModel`, `updateModel` |
| Provider settings and history | `configuredProviders()`, `providerSettingsHistory(id)`, `createProviderSettings`, `updateProviderSettings`, `deleteProviderSettings` |
| Replace/delete Key | `setApiKey(id, key, expectedRevision)`, `deleteApiKey(id, expectedRevision)` |
| Model settings and history | `modelSettings(providerId?)`, `modelSettingsHistory(id)`, `createModelSettings`, `updateModelSettings` |
| Initialization and reasons | `retryProviderSettings(id)`, `providerModels(id)` |
| Installed protocol forms | `protocols()` |
| Explicit remote requests | `discoverModels(providerId, signal?)`, `checkProvider(providerId, signal?)` |

User saves create immutable revisions; stale edits return `conflict`. Neutral configuration can be saved before a protocol is installed; synchronization stays pending and execution stays unavailable until registration validates the saved parameters. Discovery returns candidates without writing definitions/configurations. `available` means local configuration readiness and does not establish remote account authorization. Effective image input is enabled by the Responses, Anthropic Messages, Gemini Interactions and Chat drivers with an explicit `imageInput: supported` configuration. Native options remain explicit; omitted optional parameters use server defaults, while unsupported options are rejected. Configurations and Keys affect new executions only.

| Protocol | Native endpoint and saved parameter fields |
|---|---|
| `responses` | `/responses`, fixed `store: false`; `temperature`, `max_output_tokens`, `reasoning.effort`, `reasoning.summary`, optional `tools: [{ type: 'web_search' }]` |
| `chat-completions` | `/chat/completions`; `temperature`, mutually exclusive `max_completion_tokens`/`max_tokens`, `reasoning_effort`, explicit `thinking.type` (`disabled`/`enabled`) |
| `anthropic-messages` | `/messages`; required `max_tokens` (new-configuration default `4096`), `temperature`, `thinking.type/budget_tokens/display`, `output_config.effort`, optional `tools: [{ type: 'web_search_20250305', name: 'web_search' }]` |
| `gemini-interactions` | `/interactions`, fixed `store: false`; `generation_config.max_output_tokens/thinking_level/thinking_summaries` |

Parameters use `{ protocolId, formatVersion: 1, value }`; fields in `value` are native API fields. Protocol schemas allow only implemented parameters. Authentication, address, model identity, messages/history and transport controls cannot be overridden by parameter JSON. Native function declarations belong to the initial execution intent; configured server-search tools are validated separately and merged by the driver. `webSearch` is an explicit capability declaration: absence is unknown, and directory/provider names never establish support.

Responses and Chat accept only declared reasoning efforts, including `none`. Chat thinking enabled requires declared reasoning support and the enabled mode; disabled thinking rejects `reasoning_effort`, and enabled thinking rejects effort `none`. Anthropic validates declared modes, budgets and efforts: enabled thinking requires a budget of at least 1024 below `max_tokens`; adaptive/enabled thinking requires omitted or default (`1`) temperature. Omitted parameters remain omitted. Anthropic sends `x-api-key` and `anthropic-version: 2023-06-01`, using workspace-scoped keys. Gemini sends `x-goog-api-key`; no server conversation or background agent is enabled. All four native drivers support image input when explicitly declared in the configuration.

Native results retain their protocol status, ordered content and unknown JSON fields. Responses preserves reasoning/encrypted content, phase, search activity and citations. Anthropic preserves thinking/signatures/redaction, client and server tool blocks, and `pause_turn`. Gemini preserves chronological native steps and signatures, including `store: false` streams whose terminal omits the server interaction ID; function IDs remain required. Its parser failures retain a fixed failure location and known event/step types alongside already accepted native steps; malformed offending frames are not recorded. A host protocol Loop decides how to handle tool requests, pauses, incomplete output and refusal; Models does not translate these into a shared result status or execute tools.

All four built-in drivers preserve already received streaming content when a request times out, is cancelled, loses its connection or fails parsing. They attach the accumulated protocol-shaped response as a diagnostic; Models removes authentication fields and the captured credential before returning it in the execution's exit records. Text, reasoning/thinking and partial tool arguments remain available to the host's safe display projector after failure and persistence. These records are diagnostics only: no failed response is committed to native context, no restore state is produced from it, and partial tool calls are never executable. An error before any accepted content does not invent an empty successful response.

`models.list()`/`get()` report local readiness and effective capabilities. Configurations without an installed protocol remain queryable. Discovery and checks are explicit read-only requests and do not create settings. Configured native parameters and credentials are fixed for one execution.

Streaming is enabled by default. A saved `streaming: 'unknown'` declaration allows streaming, as does `'supported'`; explicit `'unsupported'` disables it. Models also respects a driver's effective `streaming: false`, so a replacement protocol can decline streaming. All built-in protocols apply this default when preparing their native `stream` field. Catalog definitions keep missing upstream streaming metadata as `unknown`, and saved declarations are unchanged: existing configurations with `unknown` use streaming on their next execution without a catalog refresh or configuration migration.

Each exchange may select `responseMode: 'stream' | 'complete'` in `NativeExchangeOptions`, alongside `resourceRefs`. Omitting the mode keeps the effective-capability default. Explicit `stream` requires effective streaming support; `complete` sends a non-streaming request regardless of that capability. All four built-in drivers declare both modes in `descriptor.responseModes`; an extension that omits this declaration remains usable for default calls but rejects explicit modes with `capability-unsupported`. Invalid mode values return `invalid-config` before preparation produces a request record or network traffic. Callback presence never chooses the transport. Modes affect only that exchange, do not change the snapshot or saved parameters, and are excluded from request/recovery records. Chat sends `stream_options` only for streaming requests.

For model exchanges, the provider's `timeoutMs` is an inactivity limit. Each `start()` begins a fresh wait, including resource reads and the time before the first native protocol event. Every received native event restarts that exchange's timer, even when no observer was supplied or an observer has detached. A stream may therefore run longer than `timeoutMs` while events continue to arrive. SSE comments and driver-ignored heartbeat events, such as Anthropic `ping`, do not extend the wait. Complete mode emits no incremental events, so its full response must arrive within the initial wait. The response timer stops when the driver's result settles; Models still waits for actual `done`, cleanup and context submission before exposing its public result. Timeout requests cancellation and waits for resource exit; it never substitutes a timer for cleanup. Connection discovery/check requests retain their separate total-time limit.

## Single text generation

```ts
const operation = models.generateText({
  modelId: selectedConfigurationId,
  instruction: 'Return a concise description.',
  input: 'Describe the supplied text.',
  signal: controller.signal,
})
const { text, modelId, modelRevision, protocolId } = await operation.result
await operation.done
// operation.cancel() is also available.
```

`generateText()` requires an explicit existing runtime model ID and non-whitespace `input`; an optional `instruction` must also be non-whitespace. The optional `responseMode` (`'complete'` by default, or `'stream'`) changes only the transport: a streamed call restarts the provider inactivity timeout on every received event and reads the terminal response exactly like a complete one, so a long output need not arrive within a single timeout. `'stream'` requires the protocol to declare it and the model's effective streaming capability, otherwise the call rejects with `capability-unsupported`. The optional `admit(snapshot)` callback is a trusted synchronous check of the exact model snapshot that will serve the call; it runs after the execution opens and before anything is sent, and throwing rejects the generation with `unavailable`. Validation preserves the supplied text. Every call opens a fresh execution with its captured configuration, saved native parameters and credential, requests `complete`, extracts final text, then closes the execution and releases the protocol-generation lease before settling. The result contains only `text`, `modelId`, `modelRevision` and `protocolId`. It accepts no history, resources, tools or parameter overrides and does not persist temporary native history. Use-purpose prompts, purpose-specific model selection, titles and persistence belong to the host.

| Protocol | Instruction mapping | Final text and accepted completion |
| --- | --- | --- |
| Responses | `instructions` | assistant `output_text` blocks; `completed` |
| Chat Completions | system message | the single choice's `message.content`; `stop` |
| Anthropic Messages | `system` text block | `content` text blocks; `end_turn` or `stop_sequence` |
| Gemini Interactions | `system_instruction` | `model_output` text blocks; `completed` |

Text blocks are joined in native order with newlines, preserving their text and formatting. Private reasoning/thinking is ignored. Refusals return `refused-response`; truncation, budget exhaustion, pauses and other continuation states return `incomplete-response`. Tool calls return `capability-unsupported`; unknown output shapes or no non-whitespace final text return `invalid-response`. Responses/Anthropic presets with enabled native search tools are rejected with `capability-unsupported` before HTTP; merely declaring search support is allowed. Generation never silently disables reasoning, modifies a preset, retries, continues or truncates output. The existing connection timeout applies.

The internal generation orchestrator uses the same Models execution/credential lifecycle and protocol registry. Extensions must provide `textGeneration` pure functions `createIntent()`, `validateParameters()` and `readText()`, and declare `complete` in `responseModes`. Registration captures and freezes these methods with the protocol generation. There is no extra Nya component, configuration store, service registration or generation queue; executions for different Providers may proceed independently.

An outer operation is registered in Models operations and the fixed protocol generation's pending set before the first async call. It remains owned through execution closure, lease release and abort-listener removal. Both success and failure of `result` wait for all cleanup. Ordinary generation failure, cancellation or timeout still fulfills `done` after successful cleanup. Cleanup failure rejects both with `cleanup-failure` and marks the existing runtime/generation cleanup state. `cancel()` and the input signal cancel idempotently; protocol unregister and Models/root close cancel and wait for the entire generation. Network work runs outside the provider settings queue, so it cannot block Key edits or await itself through that queue.

## Source ingestion and public catalog

`models.catalog` supplies source status and refresh. Definition queries use `models.settings`; separate catalog Provider/Model DTOs and queries have been removed. The anonymous source requests [models.dev JSON](https://models.dev/api.json?type=all), normalizing every known modality into the module's Provider/Model types. `settings.models({ textOnly: true })` filters for the current text and native function-tool support; price and control metadata remain reference information.

```ts
const providerChoices = settings.providers({ sourceId: 'models.dev', search: 'Anthropic' })
const modelChoices = settings.models({ providerId: providerChoices[0].id, textOnly: true })
const directoryStatus = catalog.status()
await catalog.refresh(signal)
```

Catalog injects `models.source-data`, which is provided by the execution core alongside settings. The core itself injects only store/Vault, so existing execution remains independent of source/cache availability. `models.source-data.accept` accepts validated module `SourceSnapshot` schema 2. It commits new or changed definitions, the source ledger and provider synchronization targets atomically, then waits for reconciliation per provider. Changes include removal and reinstatement. Existing configurations keep their pinned versions. See [source ingestion](../../docs/modules/models/models.md#来源接纳) for the distinction between a stored definition's source version and the current accepted snapshot.

Refresh waits for actual HTTP/reader exit, commits the independent cache, accepts shared definitions, then waits all admitted initialization jobs. A provider synchronization failure is reported separately from accepted source data. Cancellation stops fetch admission; after local commits are admitted, closure waits their completion through Nya dependency cleanup. Synchronization target guards prevent an earlier batch from marking a newer source version ready.

The shared database's accepted ledger is authoritative at startup. Only newer cache/bundle data or matching content is admitted. Older data cannot downgrade it; differing content with equal timestamps preserves accepted data and clears ETag so a full response can confirm it. Validated schema 1 cache data has a read-only converter; all current writes use schema 2. Cache and source failures retain accepted data, with an observable memory fallback only for the public cache. The cache key includes the source endpoint and `reservedPaths` prevents aliasing other database files.

Default scheduling remains 24 hours, retry after one hour, and a 30-second fetch timeout. ETag `304` updates check time without changing source data. `status()` reports origin (`bundled/cache/network/store`), version/time, staleness, persistence and provider synchronization outcomes. `autoRefresh: false` leaves explicit refresh available; concurrent requests return `busy`.

Raw bundled JSON, provenance, SHA-256 validation and upstream MIT attribution remain. Only explicit `npm --prefix packages/models run catalog:update` downloads replacement assets; ordinary build/test does not fetch the source.

## Persistent upgrade

`createModelsJsonStoreComponent({ path, legacyPath?, reservedPaths?, legacyParameterConverters? })` is the Anybox Harness configuration provider. It stores actual definitions, provider settings, model configurations, immutable histories, source/synchronization ledgers and credential intents in a single non-secret JSON file. If JSON is absent, the optional legacy SQLite file is imported with IDs and full histories intact; the old file is retained. Existing JSON is authoritative, and invalid JSON never falls back to an older database. Keys remain in the system Vault.

Edit current mutable fields only while the host is stopped; for capability corrections, change `modelSettings[].capabilities`. Keep stable identities, associations, revisions/version IDs/timestamps, credential references/epochs, history, tombstones and source ledgers intact. Startup validates changes against latest history and generates new immutable revisions automatically; endpoint/auth changes rotate the epoch. There is no live file watcher. A running store detects external file changes and refuses to overwrite them. Writes use an exclusive queue and atomic file replacement; closure waits admitted writes before releasing ownership. See the [JSON store manual](../../docs/modules/models/json-store.md) for schema, lock recovery and host operation.

The SQLite provider remains an alternative for standalone hosts and a compatibility reader for JSON import.

SQLite schema 5 and JSON schema 3 use provider and model definition IDs as their settings identities. Upgrades preserve runtime model IDs, pinned definitions, revisions, credential references and the original native history scope. If a legacy provider has several current accounts, the upgrade reports the conflicting IDs and leaves the input unchanged. Use the previous version to retain the intended settings before upgrading. If a legacy model has several active settings, leave exactly one enabled in the previous version. Other model IDs stay in the immutable history. See the [upgrade details](../../docs/modules/models/json-store.md#sqlite-导入与兼容).

The four built-in legacy converters map `maxOutputTokens` and old `protocol.*` fields to native field names without inserting defaults. An extension supplies its own pure converter through `createModelsStoreComponent({ path, legacyParameterConverters: { [protocolId]: converter } })`. Unknown or unsupported old settings remain readable as `formatVersion: 0` and unavailable for native execution; providing a converter at a later startup converts them transactionally. There is no old execution fallback or old-format configuration writer.

Each provider settings record has a non-secret `historyScopeEpoch`. Successful Key replacement/deletion and endpoint/auth changes rotate it in the same settings transaction. Failed writes, names, timeout changes and synchronization do not rotate it. The epoch is not a Key hash or Vault reference. Native restore requires matching configuration/definition and remote model identities, scope epoch, parameter JSON and execution capabilities. Streaming can change in either direction because it affects transport only; incremental intents, complete native responses and record codecs remain the same. Object key order and cosmetic renames do not change compatibility. No account identity is inferred from a connection ID or hostname.

Native snapshots use `schemaVersion: 3`, carrying native parameters, effective capabilities, registration generation and history scope. The host keeps old Session snapshots read-only; Models never rewrites application history.

## Native execution

```ts
const protocols = root.get<ModelsProtocolsService>('models.protocols')!
const lease = protocols.acquire('responses')
const execution = await models.openNative({ modelId: selectedId, lease })
try {
  const prepared = execution.prepareExchange({
    input: [{ role: 'user', content: 'Find the relevant facts' }],
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
  })
  // The host persists an operation intent and prepared.record before starting.
  const reply = await prepared.start(event => projectSafeDisplay(event)).result
  // reply.response is the native Responses object, not a shared ModelResult.
  // The protocol-specific host interprets it and supplies native tool outputs.
  const exit = await execution.close()
  // Commit a successful node only after checking exit.cleanup and host outcome.
  // exit.records contains only this execution's incremental request/response records.
} finally {
  await execution.close()
  lease.release()
}
```

`prepareExchange()` performs no external request. It fixes an immutable intent recipe, a request record ID and the preceding record ID. Its single-use `start()` returns `{ result, done, cancel }`. Same-execution overlap is rejected. Public `result` waits for actual operation exit, candidate validation and context commit; different executions run independently. The request record stores only the newly appended native intent, never a copy of all prior history.

`close()` is idempotent, synchronously stops new operations, cancels active work and waits for exit. It returns `{ records, restoreState?, cleanup }` even on cleanup failure, then releases private credential/context references. Diagnostics cannot create a successful history node. Responses failed/cancelled terminals and Anthropic error events retain terminal identity, error type/code and received native blocks; provider error messages, authentication fields and captured credential values are excluded. Any failed exchange makes that execution’s record chain ineligible for restore, including after an explicit successful retry. A late result after failed `done` cannot alter the frozen report. JavaScript strings cannot be securely zeroed; references are released.

For the next Run, the host resolves the selected immutable parent chain and supplies `restore: { ...parentMetadata, records: orderedRecords }` to `openNative`. Each protocol codec validates and reconstructs native state in memory. The host stores each Run's incremental records and small `restoreState` metadata, not the expanded historical array on every node. Native tool IDs, signatures, encrypted reasoning, root instructions and fixed tool declarations survive serialization and reopening. No text projection or browser stream cache is used for recovery.

A trusted host can also supply `historyPrefix: { state, resourceRefs? }` to seed a driver that declares `supportsHistoryPrefix`. The host encodes the prefix in the selected protocol and rebuilds it for recovery. Models applies any compatible native restore records after that prefix, validates its image references, and records only new exchanges. All four built-in drivers support the prefix.

Hosts that keep a process-local cache can request `captureContinuation: true` and receive an opaque continuation after clean execution closure. Keep it only for a successfully persisted host checkpoint. Pass it to a new `openNative` in place of `restore` and `historyPrefix`. Models verifies the current generation and configuration, reads the current credential, and uses the new execution's resource resolver. Persist the normal incremental records for recovery after a restart or cache miss.

## Image resources and recovery

Responses, Anthropic Messages, Gemini Interactions and Chat Completions 2.2.0 (including DeepSeek) accept ordered user text/image blocks. Chat images use `image_url.url = nativeImageResourceUri(id)`; this reserved internal URI is never sent to the provider. External URLs, inline data URLs, provider file IDs, image detail controls, and images in system/developer/tool messages remain unsupported. Existing string messages remain unchanged.

Pass a trusted `resources: NativeResourceResolver` to `openNative`. Its `read(ref, { signal })` synchronously returns `ProtocolOperation<Uint8Array>`; callers may implement memory, file or object storage without depending on Anybox Harness. `NativeImageResourceRef` contains only `{ id, sha256, byteLength, mimeType }`, with JPEG/PNG/GIF/WebP MIME types. Resource bytes must already have been admitted by the host's image validation policy. Models checks the byte count and SHA-256; it never opens a host path or interprets Session ownership. The host pins resource lifetime through accepted Run settlement and maintains durable resource ownership.

```ts
const image = { type: 'image_url', image_url: { url: nativeImageResourceUri(ref.id) } }
const execution = await models.openNative({ modelId, lease, resources,
  requirements: { imageInput: true } })
const prepared = execution.prepareExchange({ messages: [{ role: 'user',
  content: [{ type: 'text', text: 'Describe this image' }, image] }] },
  { resourceRefs: [ref] })
// Persist prepared.record/recipe before starting, just as with text.
const reply = await prepared.start().result
const exit = await execution.close()
```

`prepareExchange` captures the exact resource reference set used by the incremental intent, with no resource I/O. References cannot be duplicated, omitted or associated with conflicting metadata. Request records/recipes carry top-level `resourceRefs`; payload remains the native intent. An execution privately reconstructs the resource directory from restored records and restricts driver reads to resources in its current request.

The other drivers use the same resource URI and top-level references in their own native user blocks:

| Driver | Persisted intent image | Private HTTP image |
| --- | --- | --- |
| Responses | `{ type: 'input_image', image_url: nativeImageResourceUri(id) }` | `image_url` data URL |
| Anthropic Messages | `{ type: 'image', source: { type: 'url', url: nativeImageResourceUri(id) } }` | `source: { type: 'base64', media_type, data }` |
| Gemini Interactions | `{ type: 'image', uri: nativeImageResourceUri(id) }` in `user_input.content` | `{ type: 'image', mime_type, data }` |

These internal URI forms never reach the provider. `protocols/images.ts` contains pure field-specific codecs and a shared managed operation, not an additional component. Terminal native diagnostics remain available when cancellation or cleanup failure follows provider completion. Existing legal text-only shapes remain readable, including empty content arrays accepted by the old codecs.

A provider that reports a context-window overflow through a structured code is surfaced as the fixed `context-window-exceeded` error: Responses and Chat Completions recognise `context_length_exceeded` in a rejected request's 4xx error body, in a failed terminal response and in stream error events, and single text generation also recognises Anthropic's `model_context_window_exceeded` stop reason. Classification never parses error messages; providers that describe an overflow only in a message keep `provider-failure`, and 5xx error bodies are not read.

After `start`, each protocol operation joins each resource read's result and actual exit before generating private native image fields and starting HTTP. Cancellation, missing bytes, checksum mismatch and cleanup failure never silently remove an image. The 32 MiB serialized request limit counts base64 expansion and repeated historical images, is checked before resource reads and again after materialization, and is separate from response limits. Model result/done and unregister wait for resource reads and HTTP cleanup. Wire image strings are temporary and never enter snapshots or request records. Public resource failures use fixed `resource-unavailable`, `invalid-resource` or `request-too-large` codes.

All built-in drivers are version 2.2.0, write native record format 2 and read formats 1/2; each new Run writes one format while the selected parent chain may contain both. Their explicit readers support driver versions 2.0.0/2.1.0/2.2.0. Format 1 remains text-only and is never rewritten. The execution exposes `recordFormatVersion` so a host can bind its matching writer. Only a text-only parent's effective `imageInput: false` may upgrade to true; tools/search/reasoning, native parameters and account/model identity still require compatibility. Streaming may switch on or off across restored executions, including continuation from an old non-streaming parent, and each new exchange may choose its response mode independently. Downgrading image capability is rejected. Catalog refresh never rewrites saved configuration capabilities.

`NativeProtocol` may declare `recordFormatVersion`, `canRestoreVersion(version)` and `resourceIds(intentOrRequest)`. Without these, the writer is format 1, reader version compatibility is strict, and resource references are unavailable. The protocol owns its native image mapping; Models owns reference validation and execution lifetime. [native-images.test.mjs](tests/native-images.test.mjs) covers JSON/SSE, explicit Chat parameters, tools, recovery, capability admission, resource failures, read cancellation/cleanup and wire limits.

## Events and protocol registration

Callbacks receive protocol-native events for a trusted host projector. Do not forward these raw events or recovery records to a browser: signatures, encrypted continuation and other private protocol fields may be present. The host generates a versioned safe display projection. `createNativeEventQueue({ capacity, maxBufferedBytes })` bounds a subscriber; overflow releases only that subscriber and never blocks model completion. Observer exceptions and rejected async callbacks detach the observer without affecting the operation.

A Nya component injects `models.protocols`, registers `NativeProtocol<I, R, E>`, and records `registration.unregister()` in an Effect. `registration.acquire()` returns a typed lease fixed to that generation, including `protocolVersion`, `generationId` and revocation `signal`. Acquire before opening and bind the host Loop/codec to the same generation. Releasing a lease prevents further admission with it. A stale or foreign lease is rejected.

Drivers provide parameter validation, effective capability calculation, native `prepare/exchange/commit`, record `restore`, and optional discovery/check. Driver types and state remain protocol-specific; Models has no dependency on the host's Run, Session, tools, UI or context tree. `createChatCompletionsProtocol(options)` serves standard Chat Completions and compatible providers such as DeepSeek with one protocol ID. Native parameters explicitly select mutually exclusive `max_tokens`/`max_completion_tokens` and optional `thinking.type: disabled/enabled`; omitted values preserve provider defaults. DeepSeek uses `chat-completions` directly. The package does not install a provider-specific driver or retired-ID compatibility mapping; configured native parameters determine reasoning behavior.

A raw driver's `result` may precede `done`. `done` is the actual resource-exit boundary, including a completed cleanup attempt that failed. Models observes both promises immediately; failed `done` terminates a broken still-pending result, preserves available diagnostics and requests cancellation only once. Ordinary result failure still waits for `done`. Cancellation does not substitute for exit. No hidden network retries occur.

Unregister stops admission and signals revocation synchronously, then closes executions and joins owned generation/initialization/discovery/check resources. The old generation cannot remove a replacement or stop another protocol. A host application registry must additionally stop and wait for its Run tools, program and settlement; Models unregister only guarantees resources Models owns. Nya still manages service dependency cleanup.

## Credential consistency and tests

Before writing a fresh vault slot, the configuration database commits a cleanup intent. One transaction then commits the new connection revision/reference, removes the new-slot intent and records cleanup of the retired slot. Failure/crash leaves durable intents. Startup and subsequent credential mutations reclaim unreferenced slots; referenced slots are kept. Failed cleanup retains its intent for retry, so unavailable keyrings do not block non-secret configuration access. Histories contain references internally but no old key values. Public connection views expose only `credentialConfigured`, never the private reference.

`npm --prefix packages/models test` builds and runs protocol, catalog source/cache/refresh, runtime, storage, vault and host event-queue tests. Root `npm run check` includes this package. Tests use injected vaults, mocked streams, bundled catalog data and a loopback HTTP server; they do not contact paid APIs or certify native credential stores on every platform. Real OS vault behavior requires platform-specific acceptance. Missing native credentials are normalized to `undefined` at the vault adapter. Storage fixtures await their Nya roots before removing temporary databases; Windows alias tests use directory junctions and hard links without requiring Developer Mode.

[runtime.test.mjs](tests/runtime.test.mjs) covers inactivity timeout renewal, missing/detached observers and actual cleanup waits. [stream-failure-diagnostics.test.mjs](tests/stream-failure-diagnostics.test.mjs) covers the four drivers' partial failure records and credential redaction. The host regression tests in [native-protocol-agents.test.mjs](../../tests/native-protocol-agents.test.mjs) verify failed streaming content through HTTP reads and restart, without committing success or executing partial tool calls.

[streaming-defaults.test.mjs](tests/streaming-defaults.test.mjs) covers missing catalog metadata through automatic model settings initialization and live native text events before completion, plus explicit JSON mode. [runtime.test.mjs](tests/runtime.test.mjs) covers driver opt-out, unchanged existing configurations and native restore across streaming mode changes.

[response-modes.test.mjs](tests/response-modes.test.mjs) verifies the four wire requests, explicit-mode admission, observer independence, exchange mode switching and 2.0.0/2.1.0/2.2.0 history. [text-generation.test.mjs](tests/text-generation.test.mjs), [Responses/Chat generation](tests/responses-chat-generation.test.mjs) and [Anthropic/Gemini generation](tests/anthropic-gemini-generation.test.mjs) use memory Store/Vault and fake transport to cover prompt mappings, output/error projection, configuration capture and actual-exit ownership without paid API calls. Public error matrices are in [Responses/Chat errors](tests/generation-responses-chat-errors.test.mjs) and [Anthropic/Gemini errors](tests/generation-anthropic-gemini-errors.test.mjs).

Protocol references: [Responses streaming](https://developers.openai.com/api/reference/resources/responses/streaming-events), [function calling](https://developers.openai.com/api/docs/guides/function-calling), [reasoning](https://developers.openai.com/api/docs/guides/reasoning), [Chat Completions](https://developers.openai.com/api/reference/resources/chat/subresources/completions), [Anthropic Messages](https://platform.claude.com/docs/en/api/messages/create), [Anthropic thinking](https://platform.claude.com/docs/en/build-with-claude/thinking), [Gemini Interactions](https://ai.google.dev/gemini-api/docs/interactions-overview).
