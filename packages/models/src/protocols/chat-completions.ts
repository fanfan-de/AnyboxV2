import { modelsError, normalizeError } from '../errors.js';
import { nativeDiagnostic, withNativeDiagnostic } from '../diagnostics.js';
import { assert } from '../domain.js';
import type { NativeObject, NativeProtocol } from '../native-types.js';
import type { JsonValue } from '../types.js';
import { array, captureOptions, connectionFields, contextWindowExceeded, contextWindowRequestOptions, conversation, effectiveCapabilities, effortOption, index, native, nonempty, numberOption, object, optionKeys, parseJson, protocolComponent, reasoningEfforts, requireLocalTools, restoreRecords, string, validateProvider, type ProtocolOptions } from './shared.js';
import { check, discover, request } from './transport.js';
import { parseNativeImageResourceUri } from '../resources.js';
import { chatImages, withImages } from './images.js';
function validateIntent(intent: NativeObject, images = true): void {
  for (const value of array(intent.messages)) {
    const item = object(value); if (!['system', 'developer', 'user', 'tool'].includes(string(item.role))) throw modelsError('capability-unsupported');
    if (typeof item.content === 'string') { if (item.role === 'tool') nonempty(item.tool_call_id); continue; }
    if (item.role !== 'user' || !images) throw modelsError('capability-unsupported');
    const blocks = array(item.content); assert(blocks.length > 0);
    for (const value of blocks) {
      const block = object(value);
      if (block.type === 'text') { optionKeys(block, ['type', 'text']); string(block.text); }
      else if (block.type === 'image_url' && images) {
        optionKeys(block, ['type', 'image_url']); const image = object(block.image_url); optionKeys(image, ['url']);
        if (!parseNativeImageResourceUri(string(image.url))) throw modelsError('capability-unsupported');
      } else throw modelsError('capability-unsupported');
    }
  }
}
function validateResponse(raw: unknown): NativeObject {
  const response = native(raw);
  if (response.error !== undefined) throw modelsError(contextWindowExceeded(response.error) ? 'context-window-exceeded' : 'provider-failure');
  const choices = array(response.choices); if (choices.length !== 1) throw modelsError('invalid-response');
  const choice = object(choices[0]), message = object(choice.message);
  if (!['stop', 'tool_calls', 'length', 'content_filter'].includes(string(choice.finish_reason)) || message.role !== 'assistant') throw modelsError('invalid-response');
  if (message.content != null && typeof message.content !== 'string') throw modelsError('invalid-response');
  if (message.reasoning_content != null) string(message.reasoning_content);
  if (message.refusal != null) string(message.refusal);
  const ids = new Set<string>();
  const calls = message.tool_calls === undefined ? [] : array(message.tool_calls);
  for (const value of calls) {
    const call = object(value), fn = object(call.function); if (call.type !== 'function') throw modelsError('invalid-response');
    const id = nonempty(call.id); if (ids.has(id)) throw modelsError('invalid-response'); ids.add(id); nonempty(fn.name); string(fn.arguments);
    if (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'stop') object(parseJson(string(fn.arguments)));
  }
  if (choice.finish_reason === 'tool_calls' && !calls.length || message.function_call !== undefined) throw modelsError('invalid-response');
  return response;
}
function commit(state: NativeObject, intent: NativeObject, response: NativeObject): NativeObject {
  validateIntent(intent);
  const value = validateResponse(response), next = conversation(state, intent, 'messages', ['tools']);
  return native({ ...next, messages: [...array(next.messages), object(array(value.choices)[0]).message] });
}
function readGeneratedText(response: NativeObject): string {
  const value = validateResponse(response), choice = object(array(value.choices)[0]), message = object(choice.message);
  if (choice.finish_reason === 'content_filter' || message.refusal != null) throw modelsError('refused-response');
  if (choice.finish_reason === 'tool_calls' || message.tool_calls !== undefined && array(message.tool_calls).length) throw modelsError('capability-unsupported');
  if (choice.finish_reason !== 'stop') throw modelsError('incomplete-response');
  const result = string(message.content);
  if (!result.trim()) throw modelsError('invalid-response');
  return result;
}
export function createChatCompletionsProtocol(options: ProtocolOptions = {}): NativeProtocol {
  options = captureOptions(options);
  const protocolId = 'chat-completions';
  return {
    descriptor: { id: protocolId, version: '2.2.0', name: 'Chat Completions', connectionFields, responseModes: ['stream', 'complete'],
      modelFields: [{ key: 'temperature', label: 'Temperature', type: 'number', min: 0, max: 2 },
        { key: 'max_completion_tokens', label: 'Maximum completion tokens', type: 'number', min: 1, integer: true },
        { key: 'max_tokens', label: 'Maximum output tokens', type: 'number', min: 1, integer: true },
        { key: 'thinking.type', label: 'Thinking mode', type: 'enum', values: ['disabled', 'enabled'] },
        { key: 'reasoning_effort', label: 'Reasoning effort', type: 'enum', values: reasoningEfforts }],
      supportsDiscovery: true, supportsCheck: true },
    validateProvider: provider => validateProvider(provider, protocolId),
    validateParameters(options, declared) {
      optionKeys(options, ['temperature', 'max_completion_tokens', 'max_tokens', 'thinking', 'reasoning_effort']);
      numberOption(options.temperature, 0, 2); numberOption(options.max_completion_tokens, 1, Number.MAX_SAFE_INTEGER, true); numberOption(options.max_tokens, 1, Number.MAX_SAFE_INTEGER, true);
      assert(options.max_completion_tokens === undefined || options.max_tokens === undefined);
      if (options.thinking !== undefined) {
        const thinking = object(options.thinking); optionKeys(thinking, ['type']); assert(thinking.type === 'disabled' || thinking.type === 'enabled');
        assert(thinking.type === 'disabled' ? options.reasoning_effort === undefined : options.reasoning_effort !== 'none');
        if (thinking.type === 'enabled' && (declared.reasoning.support !== 'supported' || !declared.reasoning.modes?.includes('enabled'))) throw modelsError('capability-unsupported');
      }
      effortOption(options.reasoning_effort, declared, reasoningEfforts);
    },
    recordFormatVersion: 2,
    canRestoreVersion: version => version === '2.0.0' || version === '2.1.0' || version === '2.2.0',
    textGeneration: {
      createIntent: input => native({ messages: [...(input.instruction === undefined ? [] : [{ role: 'system', content: input.instruction }]), { role: 'user', content: input.input }] }),
      validateParameters: () => {},
      readText: readGeneratedText,
    },
    resourceIds: chatImages.ids,
    effectiveCapabilities: (declared, options) => ({ ...effectiveCapabilities(declared, options.thinking !== undefined && object(options.thinking).type === 'disabled' || options.reasoning_effort === 'none'), imageInput: declared.imageInput.support === 'supported' }),
    supportsHistoryPrefix: true,
    supportsManagedSend: true,
    restore: (records, prefix) => {
      for (const record of records) if (record.kind === 'request') validateIntent(native(record.payload), record.recordFormatVersion === 2);
      const initial = prefix === undefined ? undefined : conversation({}, prefix, 'messages', ['tools']);
      return restoreRecords(protocolId, records, commit, [1, 2], initial);
    },
    prepare(input) {
      validateIntent(input.intent);
      if (chatImages.ids(input.intent).length && !input.capabilities.imageInput) throw modelsError('capability-unsupported');
      const next = conversation(input.state, input.intent, 'messages', ['tools']);
      requireLocalTools(next.tools, input.capabilities.tools);
      for (const value of next.tools === undefined ? [] : array(next.tools)) { const tool = object(value); if (tool.type !== 'function') throw modelsError('invalid-config'); object(object(tool.function).parameters); }
      const streaming = input.responseMode === undefined ? input.capabilities.streaming : input.responseMode === 'stream';
      return native({ ...input.parameters, ...next, model: input.remoteModelId, stream: streaming,
        ...(streaming ? { stream_options: { include_usage: true } } : {}) });
    },
    exchange(input) {
      return withImages(chatImages, input, (wire, signal) => request(options, { ...input, signal }, 'chat/completions', wire, async reader => {
        if (!input.request.stream) return validateResponse(await reader.json());
        let message: Record<string, JsonValue> = { role: 'assistant', content: '' }, finish: JsonValue | undefined, usage: JsonValue | undefined, completed = false;
        const calls = new Map<number, Record<string, JsonValue>>(); let envelope: Record<string, JsonValue> = {}, received = false;
        const response = () => native({ ...envelope, choices: [{ index: 0, message: { ...message,
          ...(calls.size ? { tool_calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, value]) => value) } : {}) },
          ...(finish === undefined ? {} : { finish_reason: finish }) }], ...(usage === undefined ? {} : { usage }) });
        try {
          await reader.sse(data => {
            if (data === '[DONE]') { if (completed || finish === undefined) throw modelsError('invalid-response'); completed = true; return true; }
            if (completed) throw modelsError('invalid-response');
            const chunk = native(parseJson(data)); if (chunk.error !== undefined) throw modelsError(contextWindowExceeded(chunk.error) ? 'context-window-exceeded' : 'provider-failure'); input.onEvent(chunk); received = true;
            const { choices: _choices, usage: rawUsage, ...metadata } = chunk; envelope = { ...envelope, ...metadata };
            if (rawUsage != null) usage = rawUsage;
            const choices = array(chunk.choices); if (choices.length > 1) throw modelsError('invalid-response'); if (!choices.length) return;
            const choice = object(choices[0]); if (choice.index !== 0 || finish !== undefined) throw modelsError('invalid-response');
            const delta = object(choice.delta);
            for (const [key, value] of Object.entries(delta)) {
              if (key === 'tool_calls') continue;
              if (key === 'content' || key === 'refusal' || key === 'reasoning_content') { if (value != null) message[key] = string(message[key] ?? '') + string(value); }
              else message[key] = value;
            }
            for (const value of delta.tool_calls === undefined ? [] : array(delta.tool_calls)) {
              const tool = object(value), at = index(tool.index); const previous: Record<string, JsonValue> = calls.get(at) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
              if (tool.id !== undefined) previous.id = string(previous.id) + string(tool.id);
              const fn = tool.function === undefined ? {} : object(tool.function), old = object(previous.function);
              previous.function = { ...old, ...fn, name: string(old.name) + string(fn.name ?? ''), arguments: string(old.arguments) + string(fn.arguments ?? '') };
              for (const [key, item] of Object.entries(tool)) if (!['id', 'function', 'index'].includes(key)) previous[key] = item;
              calls.set(at, previous);
            }
            if (choice.finish_reason != null) finish = choice.finish_reason;
          });
          if (!completed) throw modelsError('invalid-response');
          return validateResponse(response());
        } catch (error) {
          throw withNativeDiagnostic(normalizeError(error), nativeDiagnostic(error) ?? (received ? response() : undefined));
        }
      }, contextWindowRequestOptions));
    },
    commit: input => commit(input.state, input.intent, input.response),
    discover: input => discover(options, input), check: input => check(options, input),
  };
}
export function createChatCompletionsProtocolComponent(options: ProtocolOptions = {}) { return protocolComponent(createChatCompletionsProtocol(options)); }
