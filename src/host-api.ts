export interface ToolCallEvent {
  readonly toolName: string
  readonly toolCallId: string
  readonly input: Readonly<Record<string, unknown>>
}

export interface ToolCallBlock {
  readonly block: true
  readonly reason: string
}

export interface DialogOptions {
  readonly signal: AbortSignal
}

export type NoticeLevel = 'info' | 'warning' | 'error'

export interface HostContext {
  readonly hasUI: boolean
  readonly cwd: string
  readonly signal?: AbortSignal | undefined
  readonly ui: {
    readonly confirm: (title: string, message: string, options?: DialogOptions) => Promise<boolean>
    readonly notify: (message: string, level?: NoticeLevel) => void
  }
  readonly sessionManager: { readonly getSessionId: () => string }
  readonly agent?: { readonly kind: 'main' | 'sub' }
  readonly resolveToolApproval?: (approvalId: string, answer: 'once' | 'deny') => boolean
}

export interface AssistantMessage {
  readonly role?: unknown
  readonly content?: unknown
  readonly stopReason?: unknown
}

export interface AgentEndEvent {
  readonly messages: readonly AssistantMessage[]
}

export interface SessionStopEvent {
  readonly last_assistant_message?: AssistantMessage
  readonly stop_hook_active: boolean
}

export interface ToolApprovalRequestedEvent {
  readonly approvalId: string
  readonly toolCallId: string
  readonly toolName: string
  readonly answerable: boolean
  readonly signal?: AbortSignal
}

export interface ToolExecutionStartEvent {
  readonly toolCallId: string
  readonly toolName: string
  readonly args: unknown
}

export interface ToolApprovalResolvedEvent {
  readonly approvalId: string
}

export interface HostEvents {
  readonly tool_call: ToolCallEvent
  readonly tool_execution_start: ToolExecutionStartEvent
  readonly agent_end: AgentEndEvent
  readonly agent_settled: Readonly<Record<string, unknown>>
  readonly session_stop: SessionStopEvent
  readonly session_shutdown: Readonly<Record<string, unknown>>
  readonly tool_approval_requested: ToolApprovalRequestedEvent
  readonly tool_approval_resolved: ToolApprovalResolvedEvent
}

export type HostHandler<Name extends keyof HostEvents> = (
  event: HostEvents[Name],
  context: HostContext,
) => Promise<ToolCallBlock | undefined | void> | ToolCallBlock | undefined | void

export interface ExtensionHost {
  readonly on: <Name extends keyof HostEvents>(event: Name, handler: HostHandler<Name>) => void
  readonly pi?: unknown
}
