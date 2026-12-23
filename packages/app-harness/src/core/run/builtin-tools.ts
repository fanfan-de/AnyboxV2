import type { ToolDefinition } from '@anybox/tool-api'
import type { NativeRunInput } from './program.js'
import { skillTools, withSkillTools } from '../skill/runtime.js'
import { questionTools, withQuestionTools } from './questions.js'
import { scriptTools, withScriptTools } from './scripts.js'

/** Built-in functions follow the accepted environment declarations in a fixed order: Skill tools, ask_user, then run_tool_script. */
export function withRunTools(tools: readonly ToolDefinition[], input: NativeRunInput | undefined): readonly ToolDefinition[] {
  return withScriptTools(withQuestionTools(withSkillTools(tools, input), input), input)
}

export function runBuiltinTools(input: NativeRunInput | undefined): readonly ToolDefinition[] {
  return [...skillTools(input), ...questionTools(input), ...scriptTools(input)]
}
