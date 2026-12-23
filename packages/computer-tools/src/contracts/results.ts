import type { JsonValue } from '@anybox/tool-api'

/** What each resource owner returns as `result`. A description for callers; execution never validates against it. */
export type ComputerToolResultSchema = Readonly<Record<string, JsonValue>>

const string: ComputerToolResultSchema = { type: 'string' }
const number: ComputerToolResultSchema = { type: 'number' }
const integer: ComputerToolResultSchema = { type: 'integer' }
const boolean: ComputerToolResultSchema = { type: 'boolean' }
const nullable = (type: string): ComputerToolResultSchema => ({ type: [type, 'null'] })
const literal = (...values: string[]): ComputerToolResultSchema => ({ type: 'string', enum: values })
const list = (items: JsonValue): ComputerToolResultSchema => ({ type: 'array', items })
const either = (...schemas: JsonValue[]): ComputerToolResultSchema => ({ anyOf: schemas })
const object = (properties: Record<string, JsonValue>, optional: readonly string[] = []): ComputerToolResultSchema =>
  ({ type: 'object', properties, required: Object.keys(properties).filter(key => !optional.includes(key)) })

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value) }
  return value
}

const fileFailure = object({ status: literal('error', 'cancelled'), code: string, message: string })
const patch = object({
  status: literal('applied', 'rejected', 'partial', 'cancelled'),
  changes: list(object({ kind: literal('added', 'updated', 'deleted'), path: string })),
  pending: list(object({ kind: literal('add', 'update', 'delete'), path: string, moveTo: string }, ['moveTo'])),
  diagnostic: object({ code: string, message: string, path: string, line: integer }, ['path', 'line']),
}, ['diagnostic'])
const image = object({ path: string,
  image: object({ assetId: string, sha256: string, mediaType: string, byteLength: integer, width: integer, height: integer }) })

export const computerToolResultSchemas = freeze({
  process: object({
    output: string, exit_code: { type: ['integer', 'null'], description: 'null until the process exits' }, signal: nullable('string'),
    wall_time_seconds: number, truncated: boolean,
    session_id: { type: 'integer', description: 'present while the process runs or has unread output' },
    timed_out: boolean, error: string,
  }, ['signal', 'wall_time_seconds', 'session_id', 'timed_out', 'error']),
  bash: object({ exitCode: nullable('integer'), signal: nullable('string'), stdout: string, stderr: string, truncated: boolean }),
  patch,
  mutation: either(patch, fileFailure),
  read: either(object({ path: string, text: { type: 'string', description: 'each line is prefixed with its number and ": "' },
    offset: integer, totalLines: integer, truncated: boolean, nextOffset: nullable('integer') }), image, fileFailure),
  image: either(image, fileFailure),
  glob: either(object({ paths: list(string), truncated: boolean }), fileFailure),
  grep: either(object({ outputMode: literal('content', 'files_with_matches', 'count'),
    matches: { ...list(either(string, object({ path: string, count: integer }),
      object({ path: string, line: integer, text: string, context: boolean }, ['line', 'context']))),
    description: 'paths, per-file counts or lines, by outputMode' },
    truncated: boolean, nextOffset: nullable('integer') }), fileFailure),
})
