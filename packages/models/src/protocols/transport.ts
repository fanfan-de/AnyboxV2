import { setTimeout as pause } from 'node:timers/promises';
import { connectionError, modelsError, normalizeError, providerFailure, withProviderFailure, type ModelsErrorCode } from '../errors.js';
import { nativeDiagnostic, withNativeDiagnostic } from '../diagnostics.js';
import { abortLink, deferred, joinOperation, throwAborted } from '../lifecycle.js';
import { retryAfterMs } from '../retry.js';
import type { DiscoveredModel, ProtocolConnection, ProtocolOperation } from '../types.js';
import { array, object, parseJson, string, type ProtocolOptions } from './shared.js';

interface Reader {
  json(): Promise<unknown>;
  sse(onData: (data: string) => boolean | void): Promise<void>;
}
/** Trusted adapter settings; neither headers nor authentication enter public configuration. */
export interface RequestOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly authHeader?: 'bearer' | 'google-api-key' | 'anthropic-api-key';
  /** Optional driver-owned projection; the raw error body is never returned or recorded. */
  readonly classifyHttpError?: (body: unknown) => ModelsErrorCode | undefined;
  /** Limits which failed statuses have their body read for classification; every status when omitted. */
  readonly classifyHttpStatus?: (status: number) => boolean;
}
/** Own the fetch, reader, abort listener and asynchronous stream cancellation. */
export function request<T>(options: ProtocolOptions, connection: ProtocolConnection, path: string, body: unknown | undefined, parse: (reader: Reader) => Promise<T>, requestOptions: RequestOptions = {}): ProtocolOperation<T> {
  if (connection.managedSend) {
    const { managedSend, ...transport } = connection;
    const controller = new AbortController();
    const unlink = abortLink(transport.signal, controller);
    let active: ProtocolOperation<T> | undefined;
    const result = managedSend(path, body, controller.signal, admitted => {
      active = send(options, { ...transport, signal: admitted }, path, body, parse, requestOptions);
      return active;
    });
    // An admission denial has no transport resources. A failed transport exit remains observable.
    const done = result.then(() => active?.done, () => active?.done).finally(unlink);
    void result.catch(() => {}); void done.catch(() => {});
    return { result, done, cancel: () => controller.abort() };
  }
  return send(options, connection, path, body, parse, requestOptions);
}
/** One admitted send owns every attempt. The next starts only after the previous transport has actually exited. */
function send<T>(options: ProtocolOptions, connection: ProtocolConnection, path: string, body: unknown | undefined,
  parse: (reader: Reader) => Promise<T>, requestOptions: RequestOptions): ProtocolOperation<T> {
  const { retry } = connection;
  if (!retry) return sendRequest(options, connection, path, body, parse, requestOptions);
  const controller = new AbortController(), unlink = abortLink(connection.signal, controller), output = deferred<T>();
  const done = (async () => {
    try {
      for (let attempt = 1; ; attempt++) {
        const operation = sendRequest(options, { ...connection, signal: controller.signal }, path, body, parse, requestOptions);
        const delay = await operation.result.then(value => { output.resolve(value); return undefined; }, (error: unknown) => {
          const wait = controller.signal.aborted ? undefined : retry(error, attempt);
          if (wait === undefined) output.reject(attempt === 1 ? error : withProviderFailure(normalizeError(error), { ...providerFailure(error), attempts: attempt }));
          return wait;
        });
        await operation.done;
        if (delay === undefined) return;
        await pause(delay, undefined, { signal: controller.signal });
      }
    } catch (error) {
      // Besides a failed exit, only an aborted wait ends here.
      const failure = normalizeError(error, 'cancelled');
      output.reject(failure);
      if (failure.code === 'cleanup-failure') throw failure;
    } finally { unlink(); }
  })();
  void done.catch(() => {});
  return { result: output.promise, done, cancel: () => controller.abort() };
}
function httpFailureCode(status: number): ModelsErrorCode {
  if (status === 401 || status === 403) return 'authentication';
  if (status === 402) return 'insufficient-balance';
  if (status === 429) return 'rate-limited';
  return status === 408 || status >= 500 ? 'provider-unavailable' : 'provider-failure';
}
function sendRequest<T>(options: ProtocolOptions, connection: ProtocolConnection, path: string, body: unknown | undefined,
  parse: (reader: Reader) => Promise<T>, requestOptions: RequestOptions): ProtocolOperation<T> {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let reachedEnd = false;
  let cancellation: Promise<void> | undefined;
  let cleanupFailed = false;
  const cancelReader = (): Promise<void> => {
    if (cancellation) return cancellation;
    if (!reader || reachedEnd) return Promise.resolve();
    // Start cancellation before aborting fetch: abort first can error the reader,
    // whose cancel() then rejects with its already-observed AbortError.
    try { cancellation = reader.cancel().catch(() => { cleanupFailed = true; }); }
    catch { cleanupFailed = true; cancellation = Promise.resolve(); }
    return cancellation;
  };
  const cancel = () => {
    void cancelReader();
    controller.abort();
  };
  const onAbort = () => cancel();
  connection.signal.addEventListener('abort', onAbort, { once: true });
  if (connection.signal.aborted) cancel();
  let resolveResult!: (result: T) => void;
  let rejectResult!: (error: unknown) => void;
  const result = new Promise<T>((resolve, reject) => { resolveResult = resolve; rejectResult = reject; });
  const done = (async () => {
    try {
      if (controller.signal.aborted) throw modelsError('cancelled');
      if (connection.provider.auth === 'api-key' && !connection.credential) throw modelsError('credential-missing');
      const response = await (options.fetch ?? globalThis.fetch)(`${connection.provider.baseUrl.replace(/\/+$/u, '')}/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        // Redirects can forward custom API key headers or replay the entire model input.
        redirect: 'error',
        headers: {
          Accept: 'application/json, text/event-stream',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...requestOptions.headers,
          ...(connection.provider.auth !== 'api-key' ? {} : requestOptions.authHeader === 'google-api-key'
            ? { 'x-goog-api-key': connection.credential! } : requestOptions.authHeader === 'anthropic-api-key'
              ? { 'x-api-key': connection.credential! } : { Authorization: 'Bearer ' + connection.credential }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: controller.signal,
      }).catch((error: unknown) => { throw connectionError(error); });
      reader = response.body?.getReader();
      if (controller.signal.aborted) throw modelsError('cancelled');
      const classify = !response.ok && reader && (requestOptions.classifyHttpStatus?.(response.status) ?? true) ? requestOptions.classifyHttpError : undefined;
      const httpFailure = (code: ModelsErrorCode = httpFailureCode(response.status)) => withProviderFailure(modelsError(code),
        { httpStatus: response.status, retryAfterMs: retryAfterMs(response.headers.get('retry-after'), Date.now()) });
      if (!response.ok && !classify) throw httpFailure();
      if (!reader) throw modelsError('invalid-response');
      const consume = async (onText: (text: string, final: boolean) => boolean | void) => {
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let bytes = 0;
        while (true) {
          let part: ReadableStreamReadResult<Uint8Array>;
          try { part = await reader!.read(); } catch (error) {
            // A rejected read means the stream is already errored. Cancelling it
            // only repeats that stored error; releasing its lock is sufficient.
            reachedEnd = true;
            throw connectionError(error);
          }
          if (controller.signal.aborted) throw modelsError('cancelled');
          if (part.done) {
            reachedEnd = true;
            let tail: string;
            try { tail = decoder.decode(); } catch { throw modelsError('invalid-response'); }
            onText(tail, true);
            return;
          }
          bytes += part.value.byteLength;
          if (bytes > 32 * 1024 * 1024) throw modelsError('invalid-response');
          let text: string;
          try { text = decoder.decode(part.value, { stream: true }); } catch { throw modelsError('invalid-response'); }
          if (onText(text, false)) return;
        }
      };
      const responseReader: Reader = {
        async json() {
          let text = '', blank = true;
          await consume((chunk, final) => {
            text += chunk;
            // Some providers send empty lines ahead of a complete body while the request is queued.
            if (blank && !final && (blank = !chunk.trim())) connection.onWaiting?.();
          });
          return parseJson(text);
        },
        async sse(onData) {
          let buffer = '';
          let data: string[] = [];
          const line = (value: string) => {
            if (!value) {
              const stop = data.length > 0 && onData(data.join('\n'));
              data = [];
              return stop;
            } else if (value.startsWith('data:')) {
              data.push(value.slice(value[5] === ' ' ? 6 : 5));
            } else if (value.startsWith(':')) connection.onWaiting?.();
          };
          await consume((chunk, final) => {
            buffer += chunk;
            if (buffer.length > 8 * 1024 * 1024) throw modelsError('invalid-response');
            while (true) {
              const match = /[\r\n]/u.exec(buffer);
              if (!match) break;
              const at = match.index;
              if (buffer[at] === '\r' && at === buffer.length - 1 && !final) break;
              const delimiterLength = buffer[at] === '\r' && buffer[at + 1] === '\n' ? 2 : 1;
              if (line(buffer.slice(0, at))) return true;
              buffer = buffer.slice(at + delimiterLength);
            }
            // An unterminated SSE event is not a completed provider response.
            if (final && (buffer.length || data.length)) throw modelsError('invalid-response');
          });
        },
      };
      if (!response.ok) {
        let code: ModelsErrorCode | undefined;
        try { code = classify!(await responseReader.json()); }
        catch { /* Malformed or unreadable HTTP errors keep the category of their status. */ }
        throw httpFailure(code);
      }
      const outcome = await parse(responseReader);
      if (controller.signal.aborted) throw modelsError('cancelled');
      resolveResult(outcome);
    } catch (error) {
      rejectResult(controller.signal.aborted ? withNativeDiagnostic(modelsError('cancelled'), nativeDiagnostic(error)) : normalizeError(error));
    } finally {
      await cancelReader();
      try { reader?.releaseLock(); } catch { cleanupFailed = true; }
      reader = undefined;
      connection.signal.removeEventListener('abort', onAbort);
      if (cleanupFailed) throw modelsError('cleanup-failure');
    }
  })();
  void result.catch(() => {});
  void done.catch(() => {});
  return { result, done, cancel };
}
export function discover(options: ProtocolOptions, connection: ProtocolConnection): ProtocolOperation<readonly DiscoveredModel[]> {
  return request(options, connection, 'models', undefined, async reader => {
    const data = array(object(await reader.json()).data);
    const ids = new Set<string>();
    return data.map(value => {
      const id = string(object(value).id);
      if (!id || ids.has(id)) throw modelsError('invalid-response');
      ids.add(id);
      return { remoteModelId: id, name: id };
    });
  });
}
export function check(options: ProtocolOptions, connection: ProtocolConnection): ProtocolOperation<void> {
  return request(options, connection, 'models', undefined, async reader => { array(object(await reader.json()).data); });
}

export interface DiscoveredPage {
  readonly models: readonly DiscoveredModel[];
  readonly nextPath?: string;
}

/** One operation owns every page, including cancellation and each reader's actual exit. */
export function pagedDiscover(options: ProtocolOptions, connection: ProtocolConnection, firstPath: string,
  parsePage: (value: unknown) => DiscoveredPage, requestOptions: RequestOptions = {}): ProtocolOperation<readonly DiscoveredModel[]> {
  const controller = new AbortController();
  const unlink = abortLink(connection.signal, controller);
  const output = deferred<readonly DiscoveredModel[]>();
  const done = (async () => {
    try {
      const models: DiscoveredModel[] = [], ids = new Set<string>(), paths = new Set<string>();
      let path: string | undefined = firstPath;
      while (path !== undefined) {
        throwAborted(controller.signal);
        if (!path || paths.has(path)) throw modelsError('invalid-response');
        paths.add(path);
        const raw = await joinOperation(request(options, { ...connection, signal: controller.signal }, path,
          undefined, reader => reader.json(), requestOptions), controller.signal);
        const page = parsePage(raw);
        for (const model of page.models) {
          if (!model.remoteModelId || ids.has(model.remoteModelId)) throw modelsError('invalid-response');
          ids.add(model.remoteModelId); models.push(model);
        }
        path = page.nextPath;
      }
      throwAborted(controller.signal);
      output.resolve(models);
    } catch (cause) {
      const error = normalizeError(cause);
      output.reject(error);
      if (error.code === 'cleanup-failure') throw error;
    } finally { unlink(); }
  })();
  void done.catch(() => {});
  return { result: output.promise, done, cancel: () => controller.abort() };
}
