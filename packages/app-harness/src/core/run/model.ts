import { isModelsError, providerFailure } from '@anybox/models'
import type { ProviderFailure, ProviderFailureCode } from '@anybox/models'

/** Fixed, secret-free Run categories; protocol errors stay inside Models. */
export type ModelFailureCategory =
  | 'model-unavailable' | 'dependency-unavailable' | 'unsupported-request' | 'timeout'
  | 'provider-failure' | 'invalid-response' | 'cleanup-failure'
  | 'credential-missing' | 'credential-unavailable' | 'incomplete-response' | 'refused-response'
  | 'resource-unavailable' | 'invalid-resource' | 'request-too-large' | 'context-window-exceeded'
  | ProviderFailureCode

export interface ModelFailure extends Error { readonly category: ModelFailureCategory; readonly provider?: ProviderFailure }

const messages: Record<ModelFailureCategory, string> = {
  'model-unavailable': 'model is unavailable',
  'dependency-unavailable': 'model dependency is unavailable',
  'unsupported-request': 'request is not supported by the model',
  timeout: 'model call timed out',
  'provider-failure': 'model provider failed',
  'invalid-response': 'model response is invalid',
  'cleanup-failure': 'model resources could not be released',
  'credential-missing': 'model API key is not configured',
  'credential-unavailable': 'model API key could not be read',
  'incomplete-response': 'model response was incomplete',
  'refused-response': 'model refused the request',
  'resource-unavailable': 'input image is unavailable',
  'invalid-resource': 'input image failed integrity validation',
  'request-too-large': 'conversation images exceed the request size limit',
  'context-window-exceeded': 'conversation exceeds the model context window',
  authentication: 'model provider denied access',
  'insufficient-balance': 'model provider account has no remaining balance or quota',
  'rate-limited': 'model provider rate limit reached',
  'provider-unavailable': 'model provider reported a server error',
  'connection-failed': 'connection to the model provider failed',
}

/** The saved Run error keeps the facts needed to trace a provider failure, for example "(HTTP 503, 4 attempts)". */
function facts({ httpStatus, networkCode, attempts }: ProviderFailure): string {
  const values = [httpStatus && `HTTP ${httpStatus}`, networkCode, attempts && `${attempts} attempts`].filter(Boolean)
  return values.length ? ` (${values.join(', ')})` : ''
}

export function modelFailure(category: ModelFailureCategory, provider?: ProviderFailure): ModelFailure {
  return Object.assign(new Error(messages[category] + (provider ? facts(provider) : '')), { name: 'ModelFailure', category, ...(provider ? { provider } : {}) })
}

export function isModelFailure(error: unknown): error is ModelFailure {
  return error instanceof Error && error.name === 'ModelFailure' && 'category' in error &&
    Object.hasOwn(messages, String(error.category))
}

export function normalizeModelFailure(error: unknown): ModelFailure {
  if (isModelFailure(error)) return modelFailure(error.category, error.provider)
  if (!isModelsError(error)) return modelFailure('provider-failure')
  switch (error.code) {
    case 'credential-missing': case 'credential-unavailable': case 'timeout':
    case 'invalid-response': case 'cleanup-failure': case 'provider-failure':
    case 'authentication': case 'insufficient-balance': case 'rate-limited': case 'provider-unavailable': case 'connection-failed': return modelFailure(error.code, providerFailure(error))
    case 'resource-unavailable': case 'invalid-resource': case 'request-too-large': case 'context-window-exceeded': return modelFailure(error.code)
    case 'invalid-config': case 'capability-unsupported': return modelFailure('unsupported-request')
    case 'cancelled': case 'closed': case 'protocol-unavailable': return modelFailure('dependency-unavailable')
    default: return modelFailure('model-unavailable')
  }
}
