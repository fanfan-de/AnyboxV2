import type { JsonValue } from '@anybox/tool-api'
import { computerToolResultSchema } from '@anybox/computer-tools/adapters'
import { matchesComputerContract } from '@anybox/computer-tools/contracts'
import { originalToolDescriptor } from '@anybox/execution-environments/catalog'
import { mcpEnvironmentId } from '@anybox/mcp-environment'
import { computerToolEnvironmentId } from './computer.js'
import type { ToolEnvironmentSnapshot } from './domain.js'

export const toolResultLimits = Object.freeze({ shapeLength: 900, structuredLength: 600, catalogLength: 8_000 })

type Schema = Readonly<Record<string, JsonValue>>
const record = (value: JsonValue | undefined): value is Schema => value !== null && typeof value === 'object' && !Array.isArray(value)
const fieldName = (name: string) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? name : JSON.stringify(name)
const distinct = (values: readonly string[]) => [...new Set(values)]

/** The alternatives a value can take, each as a TypeScript-like type. Unreadable parts become `unknown`. */
function alternatives(schema: JsonValue | undefined, depth: number, notes: boolean): readonly string[] {
  if (schema === false) return ['never']
  if (!record(schema)) return ['unknown']
  if (Object.hasOwn(schema, 'const')) return [JSON.stringify(schema.const)]
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.length <= 16) return distinct(schema.enum.map(item => JSON.stringify(item)))
  const options = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined
  if (options?.length) return distinct(options.flatMap(option => alternatives(option, depth, notes)))
  const types = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? (record(schema.properties) ? ['object'] : []) : [schema.type]
  if (!types.length) return ['unknown']
  return distinct(types.map(type => {
    if (type === 'integer' || type === 'number') return 'number'
    if (type === 'string' || type === 'boolean' || type === 'null') return type
    if (type === 'array') {
      if (depth <= 0) return 'unknown[]'
      const items = alternatives(schema.items, depth - 1, notes)
      return items.length > 1 ? `(${items.join(' | ')})[]` : `${items[0]}[]`
    }
    if (type !== 'object') return 'unknown'
    const properties = record(schema.properties) ? Object.entries(schema.properties) : []
    if (!properties.length) {
      return record(schema.additionalProperties) && depth > 0 ? `{ [key: string]: ${alternatives(schema.additionalProperties, depth - 1, notes).join(' | ')} }` : 'object'
    }
    if (depth <= 0) return 'object'
    const required = new Set(Array.isArray(schema.required) ? schema.required : [])
    const fields = properties.slice(0, 32).map(([name, child]) => {
      const note = notes && record(child) && typeof child.description === 'string' && child.description.trim()
        ? ` /* ${child.description.replace(/\s+/g, ' ').replace(/\*\//g, '* /').trim().slice(0, 80)} */` : ''
      return `${fieldName(name)}${required.has(name) ? '' : '?'}: ${alternatives(child, depth - 1, notes).join(' | ')}${note}`
    })
    return `{ ${[...fields, ...(properties.length > 32 ? ['...'] : [])].join(', ')} }`
  }))
}

/** A JSON Schema as one line of TypeScript-like text, with less detail until it fits. Undefined when nothing useful fits. */
export function describeResultSchema(schema: JsonValue | undefined, limit: number = toolResultLimits.shapeLength): string | undefined {
  if (!record(schema)) return undefined
  for (const [depth, notes] of [[6, true], [6, false], [4, false], [3, false], [2, false], [1, false]] as const) {
    const text = alternatives(schema, depth, notes).join(' | ')
    if (text.length <= limit) return text === 'unknown' || text === 'object' ? undefined : text
  }
  return undefined
}

/**
 * What the declared tools return, for a caller that must know a result before seeing one. Descriptions only:
 * nothing validates results against them, and a tool without a known shape is simply left out.
 */
export function describeToolResults(snapshot: ToolEnvironmentSnapshot, declared: ReadonlySet<string>,
  mcpResultSchema?: (toolId: string, version: string) => JsonValue | undefined, limit: number = toolResultLimits.catalogLength): string | undefined {
  const shapes = new Map<string, Set<string>>(), structured: string[] = []
  let mcpTools = 0
  for (const environment of snapshot.environments) {
    const tools = environment.tools.filter(tool => declared.has(tool.definition.name))
    if (environment.environmentId === computerToolEnvironmentId) {
      const builtins = new Set(tools.filter(tool => matchesComputerContract(originalToolDescriptor(tool))))
      // Another workspace can use the same name for a different contract.
      const customNames = new Set(tools.filter(tool => !builtins.has(tool)).map(tool => tool.originalName ?? tool.definition.name))
      for (const tool of builtins) {
        const shape = describeResultSchema(computerToolResultSchema(tool.toolId))
        const label = tool.originalName && !customNames.has(tool.originalName) ? `*__${tool.originalName}` : tool.definition.name
        if (shape) shapes.set(shape, (shapes.get(shape) ?? new Set()).add(label))
      }
    } else if (environment.environmentId === mcpEnvironmentId) {
      for (const tool of tools) {
        const name = tool.definition.name
        mcpTools++
        const shape = describeResultSchema(mcpResultSchema?.(tool.toolId, tool.version), toolResultLimits.structuredLength)
        if (shape) structured.push(`${name}: structuredContent is ${shape}`)
      }
    }
  }
  const lines = [...shapes].map(([shape, names]) => `${[...names].join(', ')}: ${shape}`)
  if ([...shapes.values()].some(names => [...names].some(name => name.startsWith('*__')))) lines.push('*__name is that tool under every workspace prefix, such as main__name.')
  if (mcpTools) lines.push('Every mcp_* tool: { content: { type: "text", text: string }[], isError?: true, structuredContent?: object }. text often holds JSON: read it with JSON.parse.')
  const omission = (count: number) => `Result shapes of ${count} more tools are not listed.`
  let size = lines.reduce((total, line) => total + line.length + 1, 0), listed = 0
  for (const line of structured) {
    if (size + line.length + 1 + omission(structured.length).length > limit) break
    lines.push(line); size += line.length + 1; listed++
  }
  if (listed < structured.length) lines.push(omission(structured.length - listed))
  const text = lines.join('\n')
  return text && text.length <= limit ? text : undefined
}
