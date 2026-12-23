import type { Context } from '@nya/core'
import { modelsSettingsServiceKey } from '@anybox/models'
import type { ModelsSettingsService } from '@anybox/models'
import { createHarnessServerAgentComponents, createHarnessServerPromptComponents, requireHarnessStorage, validateComputerEnvironmentOptions } from './core/index.js'
import type { HarnessServerCoreOptions } from './core/index.js'
import type { AgentDefinition } from './core/agent/domain.js'
import { createImageAssetsComponent } from './core/image/component.js'
import { runAdmissionServiceKey } from './core/run/component.js'
import type { RunAdmissionPort } from './core/run/component.js'
import { createApplicationRuntime } from '@anybox/application-api/nya'
import { installHarnessServerModels } from './server-models.js'
import type { HarnessServerModelsOptions } from './server-models.js'
import type { HarnessServerConfig } from './server-config.js'
import { createHarnessServerHttpComponent } from './http/harness-http.js'
import type { HarnessServerHttpIntegration, HarnessServerHttpIntegrationSource } from './http/harness-http.js'
export interface HarnessServerRuntimeOptions extends Omit<HarnessServerCoreOptions, 'agents'> {
  readonly agents?: readonly AgentDefinition[]
  readonly models?: HarnessServerModelsOptions
  readonly projects?: readonly string[]
  readonly authenticated?: boolean
}
/** Optional Anybox integration; business assembly does not require host services. */
export interface HarnessServerRuntimeIntegration {
  readonly serviceBindings?: Readonly<Record<string, string>>
  readonly registerStopGuard?: (guard: () => (() => void) | undefined) => (() => void)
  readonly http?: HarnessServerHttpIntegrationSource | (() => HarnessServerHttpIntegration)
}
export function createHarnessServerRuntime(root: Context, config: HarnessServerConfig, options: HarnessServerRuntimeOptions = {}, integration: HarnessServerRuntimeIntegration = {}) {
  validateComputerEnvironmentOptions(options)
  const definitions = options.agents ?? [{ id: 'assistant', instructions: 'You are a helpful assistant.' }]
  const runAdmission = () => root.get<RunAdmissionPort>(integration.serviceBindings?.[runAdmissionServiceKey] ?? runAdmissionServiceKey)
  return createApplicationRuntime(root, async installation => {
    await requireHarnessStorage(root, installation.serviceBindings)
    if (integration.registerStopGuard) installation.effect(() => integration.registerStopGuard!(() => {
      const admission = runAdmission()
      return admission ? admission.pauseIfIdle() : () => {}
    }), 'unregister harness server stop protection')
    await installHarnessServerModels(root, config, options.models, installation.track, installation.serviceBindings)
    const hasDefault = root.get<ModelsSettingsService>(integration.serviceBindings?.[modelsSettingsServiceKey] ?? modelsSettingsServiceKey)?.modelSettings().some(model => model.runtimeModelId === 'default') ?? false
    const serverCoreOptions: HarnessServerCoreOptions = { ...options, serviceBindings: integration.serviceBindings, localWorkerDirectory: options.localWorkerDirectory ?? `${config.harnessDatabasePath}.computer-worker`, initialProjects: options.projects ?? options.initialProjects,
      skillsDirectory: options.skillsDirectory ?? `${config.harnessDatabasePath}.skills`,
      agents: options.agents ?? definitions.map(agent => ({ ...agent, ...(hasDefault ? { modelId: 'default' } : {}) })) }
    for (const component of [...createHarnessServerPromptComponents(serverCoreOptions), createImageAssetsComponent({ directory: config.imageAssetsDirectory }),
      ...createHarnessServerAgentComponents(root, serverCoreOptions, installation), createHarnessServerHttpComponent(root, definitions, integration.http)]) installation.install(component)
  }, () => runAdmission()?.closeAdmission(), integration.serviceBindings)
}
