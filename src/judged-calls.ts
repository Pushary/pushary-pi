import type { HostContext, ToolApprovalRequestedEvent, ToolCallEvent, ToolExecutionStartEvent } from './host-api.js'
import { isRecord } from './json-record.js'

export type CallStanding = 'approved' | 'not_gated'

export interface JudgedCall {
  readonly event: ToolCallEvent
  readonly standing: CallStanding
}

interface TrackedCall extends JudgedCall {
  readonly approvedInput: ReadonlyMap<string, string>
  readonly started: boolean
}

interface WaitingPrompt {
  readonly event: ToolApprovalRequestedEvent
  readonly context: HostContext
}

export type AnswerPrompt = (call: JudgedCall, prompt: ToolApprovalRequestedEvent, context: HostContext) => void

export interface JudgedCalls {
  readonly snapshotOf: (event: ToolCallEvent) => ReadonlyMap<string, string>
  readonly judged: (event: ToolCallEvent, standing: CallStanding, approvedInput: ReadonlyMap<string, string>) => void
  readonly started: (event: ToolExecutionStartEvent) => void
  readonly prompted: (event: ToolApprovalRequestedEvent, context: HostContext) => void
  readonly forget: (toolCallId: string) => void
  readonly forgetAll: () => void
}

const EDIT_TOOL = 'edit'
const PATHS_THE_HOST_ADDS: ReadonlySet<string> = new Set(['path', 'paths'])

const inputOf = (value: unknown): ReadonlyMap<string, string> | null =>
  isRecord(value) ? new Map(Object.entries(value).flatMap(([name, entry]) => {
    const text = JSON.stringify(entry)
    return text === undefined ? [] : [[name, text] as const]
  })) : null

const runsWhatWasJudged = (call: TrackedCall, args: unknown): boolean => {
  const running = inputOf(args)
  if (running === null) return false
  const isUnchanged = [...running].every(([name, text]) => call.approvedInput.get(name) === text)
  const dropped = [...call.approvedInput.keys()].filter(name => !running.has(name))
  return isUnchanged && dropped.every(name => call.event.toolName === EDIT_TOOL && PATHS_THE_HOST_ADDS.has(name))
}

export const trackJudgedCalls = (answer: AnswerPrompt): JudgedCalls => {
  const calls = new Map<string, TrackedCall>()
  const waiting = new Map<string, WaitingPrompt>()

  const forget = (toolCallId: string): void => {
    calls.delete(toolCallId)
    waiting.delete(toolCallId)
  }

  const answerWhenKnown = (toolCallId: string): void => {
    const call = calls.get(toolCallId)
    const prompt = waiting.get(toolCallId)
    if (call === undefined || prompt === undefined || !call.started) return
    forget(toolCallId)
    if (call.event.toolName === prompt.event.toolName) answer(call, prompt.event, prompt.context)
  }

  return {
    snapshotOf: event => inputOf(event.input) ?? new Map(),
    judged: (event, standing, approvedInput) => {
      calls.set(event.toolCallId, { event, standing, approvedInput, started: false })
    },
    started: ({ toolCallId, args }) => {
      const call = calls.get(toolCallId)
      if (call === undefined) return
      if (!runsWhatWasJudged(call, args)) return forget(toolCallId)
      calls.set(toolCallId, { ...call, started: true })
      answerWhenKnown(toolCallId)
    },
    prompted: (event, context) => {
      if (!event.answerable || !calls.has(event.toolCallId)) return
      waiting.set(event.toolCallId, { event, context })
      answerWhenKnown(event.toolCallId)
    },
    forget,
    forgetAll: () => {
      calls.clear()
      waiting.clear()
    },
  }
}
