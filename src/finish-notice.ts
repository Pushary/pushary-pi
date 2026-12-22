import { agentNameFor, sessionIdOf } from './approval-gate.js'
import { truncated } from './approval-question.js'
import type { PusharyConnection } from './connection.js'
import type { ExtensionAgentProfile } from './extension-agents.js'
import type { AssistantMessage, HostContext } from './host-api.js'
import { isRecord } from './json-record.js'
import { MCP_PATH, type Fetcher } from './pushary-client.js'
import { redactSecretsForDisplay } from './redaction.js'
import { withHiddenCharactersShown } from './visible-text.js'

export const SEND_NOTIFICATION_TOOL = 'send_notification'
export const NOTICE_TIMEOUT_MS = 5_000
export const NOTICE_BODY_MAX = 500

export type RunEnding =
  | { readonly kind: 'finished'; readonly summary: string }
  | { readonly kind: 'failed' }
  | { readonly kind: 'aborted' }

const ABORTED_STOP = 'aborted'
const FAILED_STOP = 'error'
const NO_SUMMARY = 'The run finished.'
const FAILED_SUMMARY = 'The run stopped with an error. Open the terminal to see it.'

const textPartsOf = (content: unknown): readonly string[] => {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content.flatMap((part: unknown) => (isRecord(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []))
}

const readableText = (text: string): string =>
  redactSecretsForDisplay(withHiddenCharactersShown(text)).split(/\s+/).filter(Boolean).join(' ')

export const runEndingOf = (message: AssistantMessage | undefined): RunEnding => {
  if (message?.stopReason === ABORTED_STOP) return { kind: 'aborted' }
  if (message?.stopReason === FAILED_STOP) return { kind: 'failed' }
  const summary = readableText(textPartsOf(message?.content).join(' '))
  return { kind: 'finished', summary: summary.length === 0 ? NO_SUMMARY : truncated(summary, NOTICE_BODY_MAX) }
}

export const lastAssistantMessage = (messages: readonly AssistantMessage[]): AssistantMessage | undefined =>
  messages.filter(message => message.role === 'assistant').at(-1)

export const sendFinishNotice = async (
  profile: ExtensionAgentProfile,
  connection: PusharyConnection,
  context: HostContext,
  ending: Exclude<RunEnding, { readonly kind: 'aborted' }>,
  fetcher: Fetcher,
): Promise<void> => {
  const failed = ending.kind === 'failed'
  const body = ending.kind === 'failed' ? FAILED_SUMMARY : ending.summary
  const sessionId = sessionIdOf(context)
  try {
    await fetcher(`${connection.baseUrl}${MCP_PATH}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${connection.apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: SEND_NOTIFICATION_TOOL,
          arguments: {
            title: failed ? `${profile.label} stopped with an error` : `${profile.label} finished`,
            body,
            agentName: agentNameFor(profile, context.cwd),
            context: { type: failed ? 'error' : 'task_complete', summary: body },
            ...(sessionId === undefined ? {} : { sessionId }),
            ...(connection.machineId === null ? {} : { machineId: connection.machineId }),
          },
        },
      }),
      signal: AbortSignal.timeout(NOTICE_TIMEOUT_MS),
    })
  } catch {
    return
  }
}
