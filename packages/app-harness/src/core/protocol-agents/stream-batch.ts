import type { ProtocolViewExchange } from '../view/types.js'
import { reduceNativeExchange } from './projection.js'
import { array, object, string } from './projection-common.js'
import { reduceAnthropic } from './projection-anthropic.js'
import { reduceChat } from './projection-chat.js'
import { reduceGemini } from './projection-gemini.js'
import { reduceResponses } from './projection-responses.js'

// Only events that cannot change native state, tool calls or token counters can wait.
// The protocol reducers keep part identity and discard private fields before buffering.
function textDelta(protocolId: string, value: unknown) {
  const event = object(value)
  switch (protocolId) {
    case 'chat-completions': {
      const choices = array(event.choices), choice = object(choices[0]), delta = object(choice.delta)
      if (event.usage != null || choices.length !== 1 || choice.finish_reason != null ||
        delta.tool_calls != null || delta.refusal != null || Array.isArray(delta.content)) return
      const body = string(delta.content), reasoning = string(delta.reasoning_content)
      return { reduce: reduceChat, size: body.length + reasoning.length, reasoning: !body }
    }
    case 'responses': {
      if (event.response !== undefined) return
      if (event.type === 'response.output_text.delta' || event.type === 'response.reasoning_summary_text.delta')
        return { reduce: reduceResponses, size: string(event.delta).length, reasoning: event.type === 'response.reasoning_summary_text.delta' }
      return
    }
    case 'anthropic-messages': {
      const delta = object(event.delta)
      if (event.type !== 'content_block_delta') return
      if (delta.type === 'text_delta') return { reduce: reduceAnthropic, size: string(delta.text).length, reasoning: false }
      if (delta.type === 'thinking_delta') return { reduce: reduceAnthropic, size: string(delta.thinking).length, reasoning: true }
      return
    }
    case 'gemini-interactions': {
      const delta = object(event.delta)
      if (event.event_type !== 'step.delta') return
      if (delta.type === 'text') return { reduce: reduceGemini, size: string(delta.text).length, reasoning: false }
      if (delta.type === 'thought_summary') return { reduce: reduceGemini, size: string(object(delta.content).text).length, reasoning: true }
    }
  }
}

/** One exchange owns at most one timer and one provisional, allowlisted batch.
 * Bound the batch even when a synchronous burst never yields to the timer. */
export function createStreamBatch(protocolId: string, signal: AbortSignal, current: () => ProtocolViewExchange,
  publish: (exchange: ProtocolViewExchange) => void) {
  let pending: ProtocolViewExchange | undefined, timer: ReturnType<typeof setTimeout> | undefined
  let count = 0, size = 0, reasoning: boolean | undefined, stopped = signal.aborted
  const reset = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    pending = undefined
    count = size = 0
  }
  const close = () => {
    stopped = true
    signal.removeEventListener('abort', close)
    reset()
  }
  const flush = () => {
    if (!pending || stopped) return
    const view = pending
    reset()
    // Display failures in a timer callback must not escape the observer or fail the Run.
    try { publish(view) } catch { close() }
  }
  if (!stopped) signal.addEventListener('abort', close, { once: true })
  return {
    push(event: unknown) {
      if (stopped) return
      const previous = pending ?? current(), delta = textDelta(protocolId, event)
      if (!delta?.size) {
        pending = reduceNativeExchange(protocolId, previous, event)
        reasoning = undefined
        flush()
        return
      }
      pending = { ...previous, blocks: delta.reduce(previous.blocks, event) }
      size += delta.size
      count++
      const first = reasoning !== delta.reasoning
      reasoning = delta.reasoning
      if (first || size >= 16_000 || count >= 256) flush()
      else timer ??= setTimeout(flush, reasoning ? 100 : 50)
    },
    flush, close,
  }
}
