import type { ExtensionAgentProfile } from './extension-agents.js'
import type { ToolCallEvent } from './host-api.js'

const PUSHARY_TOOLS: readonly string[] = [
  'ask_user', 'wait_for_answer', 'cancel_question', 'list_questions', 'send_notification', 'schedule_reminder', 'propose_scope',
]

const PUSHARY_TOOL_NAMES: ReadonlySet<string> = new Set(
  PUSHARY_TOOLS.flatMap(tool => [`mcp__pushary__${tool}`, `mcp__pushary_${tool}`]),
)

const onlyReads = (profile: ExtensionAgentProfile, event: ToolCallEvent): boolean => {
  const actions = profile.readOnlyActionsByTool[event.toolName]
  if (actions === undefined) return false
  const action = event.input[actions.parameter]
  return typeof action === 'string' && actions.values.includes(action)
}

export const needsApproval = (profile: ExtensionAgentProfile, event: ToolCallEvent): boolean =>
  !profile.toolsNeverAsked.includes(event.toolName)
  && !PUSHARY_TOOL_NAMES.has(event.toolName)
  && !onlyReads(profile, event)
