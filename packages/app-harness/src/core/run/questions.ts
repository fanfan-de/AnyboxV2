import type { ToolDefinition } from '@anybox/tool-api'
import type { NativeRunInput } from './program.js'
import { RunFailure } from './domain.js'

/** Present only when the submitting client declared that it can answer. Older Runs never acquire the tool on resume. */
export interface RunQuestions { readonly version: 1 }

/** A bare model call ID is accepted only for unambiguous legacy requests. */
export type QuestionTarget = { readonly operationId: string } | string
export interface QuestionAnswer { readonly operationId?: string; readonly requestId: string; readonly answer: string }

export const questionLimits = Object.freeze({ answerBytes: 16_384 })

export const askUserTool: ToolDefinition = Object.freeze({
  name: 'ask_user',
  description: 'Ask the user one question and wait for the answer. Use it only when you need a decision or information that only the user has and you cannot reasonably proceed without it. Offer options when there are a few distinct choices; the user may still answer in their own words.',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', minLength: 1, maxLength: 4000, description: 'The question shown to the user.' },
      options: { type: 'array', minItems: 2, maxItems: 8, uniqueItems: true,
        items: { type: 'string', minLength: 1, maxLength: 200 }, description: 'Optional suggested answers.' },
    },
    required: ['question'], additionalProperties: false,
  },
})

export type QuestionErrorCode = 'run-not-found' | 'question-not-pending' | 'question-answered' | 'question-ambiguous' | 'question-unavailable'
const statuses: Readonly<Record<QuestionErrorCode, number>> = {
  'run-not-found': 404, 'question-not-pending': 409, 'question-answered': 409, 'question-ambiguous': 409, 'question-unavailable': 503,
}
export function questionError(code: QuestionErrorCode): Error & { readonly code: QuestionErrorCode; readonly status: number } {
  return Object.assign(new Error(code), { name: 'RunQuestionError', code, status: statuses[code] })
}

/** An environment that already uses the name keeps it, and the 256-function limit includes the Skill tools. */
export function prepareRunQuestions(requested: boolean, tools: readonly ToolDefinition[], supportsTools: boolean): RunQuestions | undefined {
  if (!requested || !supportsTools || tools.length >= 256 || tools.some(tool => tool.name === askUserTool.name)) return undefined
  return Object.freeze({ version: 1 })
}

export function runQuestions(input: NativeRunInput | undefined): RunQuestions | undefined {
  return input?.schemaVersion === 3 ? input.questions : undefined
}

export function questionTools(input: NativeRunInput | undefined): readonly ToolDefinition[] {
  return runQuestions(input)?.version === 1 ? [askUserTool] : []
}

export function withQuestionTools(tools: readonly ToolDefinition[], input: NativeRunInput | undefined): readonly ToolDefinition[] {
  const extra = questionTools(input)
  if (!extra.length) return tools
  if (tools.length + extra.length > 256 || tools.some(tool => tool.name === askUserTool.name)) throw new RunFailure('invalid-tool-request')
  return [...tools, ...extra]
}

/** Keep the v1 declaration (and its managed-tool fingerprint) stable. Clients display the trimmed question. */
export function validateQuestionText(value: unknown): void {
  if (typeof value !== 'string' || !value.trim()) throw new RunFailure('invalid-tool-request')
}

/** The answer becomes the tool observation verbatim, apart from surrounding whitespace. */
export function validateQuestionAnswer(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new TypeError('answer must be a string')
  const answer = value.trim()
  if (!answer || new TextEncoder().encode(answer).byteLength > questionLimits.answerBytes) throw new TypeError('answer must contain 1 to 16384 UTF-8 bytes')
  return answer
}
