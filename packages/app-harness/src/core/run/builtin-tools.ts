import type { ToolDefinition } from '@anybox/tool-api'
import type { NativeRunInput } from './program.js'
import { skillTools, withSkillTools } from '../skill/runtime.js'
import { questionTools, withQuestionTools } from './questions.js'

/** Built-in functions follow the accepted environment declarations in a fixed order: Skill tools, then ask_user. */
export function withRunTools(tools: readonly ToolDefinition[], input: NativeRunInput | undefined): readonly ToolDefinition[] {
  return withQuestionTools(withSkillTools(tools, input), input)
}

export function runBuiltinTools(input: NativeRunInput | undefined): readonly ToolDefinition[] {
  return [...skillTools(input), ...questionTools(input)]
}
