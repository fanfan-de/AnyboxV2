import { nativeDiagnostic, withNativeDiagnostic } from './diagnostics.js';
/** Provider failures a user can act on; every other rejected request stays `provider-failure`. */
export type ProviderFailureCode = 'authentication' | 'insufficient-balance' | 'rate-limited' | 'provider-unavailable' | 'connection-failed';
export type ModelsErrorCode = 'invalid-config' | 'conflict' | 'not-found' | 'unavailable' | 'protocol-unavailable' | 'capability-unsupported' | 'credential-missing' | 'credential-unavailable' | 'cancelled' | 'timeout' | 'provider-failure' | 'invalid-response' | 'refused-response' | 'incomplete-response' | 'cleanup-failure' | 'closed' | 'busy' | 'storage-unavailable' | 'resource-unavailable' | 'invalid-resource' | 'request-too-large' | 'context-window-exceeded' | ProviderFailureCode;
export interface ModelsError extends Error { readonly code: ModelsErrorCode }
const messages: Record<ModelsErrorCode, string> = {
  'invalid-config': 'Invalid model configuration or input.', conflict: 'Configuration revision conflict.',
  'not-found': 'Configuration does not exist.', unavailable: 'Model is unavailable.',
  'protocol-unavailable': 'The configured protocol is unavailable.',
  'capability-unsupported': 'A required capability is unsupported or unknown.',
  'credential-missing': 'A required credential is missing.', 'credential-unavailable': 'The credential store is unavailable.',
  cancelled: 'Model operation was cancelled.', timeout: 'Model operation timed out.',
  'provider-failure': 'The model provider request failed.', 'invalid-response': 'The model provider returned an invalid response.',
  'refused-response': 'The model provider refused the response.', 'incomplete-response': 'The model provider response is incomplete.',
  'cleanup-failure': 'Model resources could not be released.', closed: 'Model service or execution is closed.',
  busy: 'An execution already has an active call.', 'storage-unavailable': 'Model configuration storage is unavailable.',
  'resource-unavailable': 'An input resource is unavailable.', 'invalid-resource': 'An input resource failed validation.', 'request-too-large': 'The model request exceeds the wire size limit.',
  'context-window-exceeded': 'The request exceeds the model context window.',
  authentication: 'The model provider denied access.', 'insufficient-balance': 'The model provider account has no remaining balance or quota.',
  'rate-limited': 'The model provider rate limit was reached.', 'provider-unavailable': 'The model provider reported a server error.',
  'connection-failed': 'The connection to the model provider failed.',
};
export function modelsError(code: ModelsErrorCode): ModelsError { return Object.assign(new Error(messages[code]), { name: 'ModelsError', code }); }
export function isModelsError(error: unknown): error is ModelsError {
  return error instanceof Error && error.name === 'ModelsError' && 'code' in error && Object.hasOwn(messages, String(error.code));
}
/** Secret-free facts about a failed provider request. Response bodies and messages never enter it. */
export interface ProviderFailure {
  readonly httpStatus?: number;
  /** System or socket error code of a broken connection, such as ECONNRESET. */
  readonly networkCode?: string;
  readonly retryAfterMs?: number;
  /** Present once the request was sent more than once. */
  readonly attempts?: number;
}
// Like native diagnostics, these facts stay beside the error instead of becoming its properties.
const failures = new WeakMap<Error, ProviderFailure>();
export function providerFailure(error: unknown): ProviderFailure | undefined { return error instanceof Error ? failures.get(error) : undefined; }
export function withProviderFailure<T extends Error>(error: T, failure: ProviderFailure | undefined): T {
  if (failure) failures.set(error, Object.freeze({ ...failure }));
  return error;
}
/** Fetch reports a broken connection as a TypeError whose cause carries a code; invalid requests have none. */
export function connectionError(error: unknown): unknown {
  const cause = error instanceof TypeError ? error.cause : undefined;
  const code = cause instanceof Error && 'code' in cause ? cause.code : undefined;
  if (typeof code !== 'string') return error;
  return withProviderFailure(modelsError('connection-failed'), /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) ? { networkCode: code } : undefined);
}
export function normalizeError(error: unknown, fallback: ModelsErrorCode = 'provider-failure'): ModelsError {
  return withProviderFailure(withNativeDiagnostic(modelsError(isModelsError(error) ? error.code : fallback), nativeDiagnostic(error)), providerFailure(error));
}
