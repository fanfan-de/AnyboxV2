import { createHash } from 'node:crypto'
import type { ToolDefinition } from '@anybox/tool-api'
import type { ScriptEngineIdentity } from '../script/domain.js'
import type { PortableHistoryEvent } from '../session/portable-history.js'
import type { NativeRunInput } from './program.js'
import { RunFailure } from './domain.js'

/** Accepted with the Run. A Run without it never acquires the tool on resume. */
export interface RunScripts {
  readonly version: 1
  /** Everything a program can observe besides its text and tool results. A program of this Run runs on no other engine. */
  readonly engine: ScriptEngineIdentity
  /**
   * Result shapes of the Run's tools. `text` is sent with this turn; it is absent when the native context
   * this Run continues already carries the text with the same digest.
   */
  readonly results?: { readonly digest: string; readonly text?: string }
}

export const scriptToolLimits = Object.freeze({ codeLength: 32_768 })

// Kept under 1,024 characters: some chat-completions providers reject longer function descriptions.
export const scriptTool: ToolDefinition = Object.freeze({
  name: 'run_tool_script',
  description: 'Run a short JavaScript program that calls this conversation\'s tools and returns one JSON value. Use it when a task needs several tool calls whose intermediate results you do not need to read yourself: loops, filtering, aggregation. Inside the program every tool except ask_user, the skill tools and this one is `await tools.<name>(args)` and resolves to the JSON result that tool normally returns. Calls run one at a time. The program is the body of an async function: use `await` and `return`; `console.log` output is returned too. There is no filesystem, network, timer, import, `eval`, `Function`, typed array or `Intl`; `Date.now()`, `new Date()` and `Math.random()` throw. The text must not contain `import(`, `import.`, `eval(`, `<!--` or `-->`, even inside strings and comments. If you do not know a tool\'s result shape, call that tool directly once first.',
  parameters: {
    type: 'object',
    properties: { code: { type: 'string', minLength: 1, maxLength: scriptToolLimits.codeLength, description: 'The program text.' } },
    required: ['code'], additionalProperties: false,
  },
})

const resultsHeader = 'Result shapes for run_tool_script programs: `await tools.<name>(args)` resolves to the value shown. A field followed by ? may be absent.'

/** The announcement for one catalog of result shapes. The digest identifies it across the Runs of a native context. */
export function scriptResults(catalog: string | undefined): NonNullable<RunScripts['results']> | undefined {
  if (!catalog) return undefined
  const text = `${resultsHeader}\n${catalog}`
  return Object.freeze({ digest: createHash('sha256').update(text).digest('hex').slice(0, 32), text })
}

/**
 * Offered when the model can call tools, the Run declares at least one environment tool for a program to call,
 * and a script engine exists. An environment that already uses the name keeps it; the 256-function limit
 * includes the Skill tools and ask_user.
 */
export function prepareRunScripts(engine: ScriptEngineIdentity | undefined, declared: readonly ToolDefinition[], callable: readonly ToolDefinition[],
  supportsTools: boolean, results?: RunScripts['results']): RunScripts | undefined {
  if (!engine || !supportsTools || !callable.length || declared.length >= 256 || declared.some(tool => tool.name === scriptTool.name)) return undefined
  return Object.freeze({ version: 1, engine, ...(results ? { results } : {}) })
}

export function runScripts(input: NativeRunInput | undefined): RunScripts | undefined {
  return input?.schemaVersion === 3 ? input.scripts : undefined
}

export function scriptTools(input: NativeRunInput | undefined): readonly ToolDefinition[] {
  return runScripts(input)?.version === 1 ? [scriptTool] : []
}

export function withScriptTools(tools: readonly ToolDefinition[], input: NativeRunInput | undefined): readonly ToolDefinition[] {
  const extra = scriptTools(input)
  if (!extra.length) return tools
  if (tools.length + extra.length > 256 || tools.some(tool => tool.name === scriptTool.name)) throw new RunFailure('invalid-tool-request')
  return [...tools, ...extra]
}

/** Appended to the turn's text, like the Skill catalog. Empty when the context already carries it. */
export function scriptContext(input: NativeRunInput): string {
  return runScripts(input)?.results?.text ?? ''
}

const withoutResultsText = (input: NativeRunInput): NativeRunInput => {
  const scripts = runScripts(input)
  if (input.schemaVersion !== 3 || !scripts?.results?.text) return input
  return Object.freeze({ ...input, scripts: Object.freeze({ ...scripts, results: Object.freeze({ digest: scripts.results.digest }) }) })
}

/** The same Run input for continuing the parent's native context: result shapes that context already carries are not repeated. */
export function inheritScriptResults(input: NativeRunInput, parent: NativeRunInput | undefined): NativeRunInput {
  const digest = runScripts(input)?.results?.digest
  return digest !== undefined && runScripts(parent)?.results?.digest === digest ? withoutResultsText(input) : input
}

/** The same Run input for a context rebuilt from application history: a user turn of that history may already show the text. */
export function inheritPortableScriptResults(input: NativeRunInput, events: readonly PortableHistoryEvent[]): NativeRunInput {
  const text = runScripts(input)?.results?.text
  return text && events.some(event => event.role === 'user' && event.parts.some(part => part.type === 'text' && part.text.includes(text)))
    ? withoutResultsText(input) : input
}

/** Nested calls are numbered in the order the program initiated them; only registered calls consume a number. */
export function scriptCallOperationId(scriptOperationId: string, index: number): string {
  return `${scriptOperationId}:call:${index}`
}

/** Stays within the 256 characters a request ID may have. */
export function scriptCallRequestId(scriptRequestId: string, index: number): string {
  const base = scriptRequestId.length <= 200 ? scriptRequestId : createHash('sha256').update(scriptRequestId).digest('hex')
  return `${base}:call:${index}`
}
