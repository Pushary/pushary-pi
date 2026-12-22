import { createApprovalGate, type ExtensionEnvironment } from './approval-gate.js'
import { lastAssistantMessage, runEndingOf, sendFinishNotice } from './finish-notice.js'
import { needsApproval } from './gated-call.js'
import type { AssistantMessage, ExtensionHost, HostContext, ToolApprovalRequestedEvent, ToolCallBlock, ToolCallEvent } from './host-api.js'
import { handlerBudgetMsOf, profileOf } from './host.js'
import { trackJudgedCalls, type AnswerPrompt } from './judged-calls.js'
import { oncePerEvent } from './once-per-event.js'
import { startedByAnotherRun } from './run-owner.js'
import { UNEXPECTED_FAILURE_VERDICT, type Verdict } from './verdict.js'

export const SHUTDOWN_WAIT_MS = 5_000

const HOST_ANSWER_APPROVE = 'once'
const HOST_ANSWER_DENY = 'deny'

const hostAnswerOf = (verdict: Verdict): 'once' | 'deny' => (verdict.kind === 'allowed' ? HOST_ANSWER_APPROVE : HOST_ANSWER_DENY)

const hostResultOf = (verdict: Verdict): ToolCallBlock | undefined =>
  verdict.kind === 'blocked' ? { block: true, reason: verdict.reason } : undefined

export const registerPushary = (host: ExtensionHost, environment: ExtensionEnvironment): void => {
  const profile = profileOf(host)
  const belongsToAnotherRun = startedByAnotherRun(environment.ownerAtLaunch)
  const background = new Set<Promise<unknown>>()
  const promptsAskedOnThePhone = new Map<string, AbortController>()
  const warned = new Set<string>()
  let lastMessage: AssistantMessage | undefined
  let closing = new AbortController()

  const finishInBackground = (work: Promise<unknown>): void => {
    const settled = work.catch(() => undefined).finally(() => background.delete(settled))
    background.add(settled)
  }

  const warnOnce = (context: HostContext, message: string): void => {
    if (warned.has(message)) return
    warned.add(message)
    if (context.hasUI) context.ui.notify(message, 'warning')
    else process.stderr.write(`${message}\n`)
  }

  const gate = createApprovalGate({
    profile,
    handlerBudgetMs: () => handlerBudgetMsOf(host, profile),
    environment,
    warnOnce,
    finishInBackground,
  })

  const judged = async (event: ToolCallEvent, context: HostContext): Promise<Verdict> => {
    try {
      const signal = context.signal === undefined ? closing.signal : AbortSignal.any([closing.signal, context.signal])
      return await gate.judge(event, context, signal)
    } catch {
      return UNEXPECTED_FAILURE_VERDICT
    }
  }

  const askThePhone = async (call: ToolCallEvent, prompt: ToolApprovalRequestedEvent, context: HostContext): Promise<void> => {
    const closed = new AbortController()
    promptsAskedOnThePhone.set(prompt.approvalId, closed)
    const signal = prompt.signal === undefined ? closed.signal : AbortSignal.any([closed.signal, prompt.signal])
    const reading = await gate.askPhoneOnly(call, context, signal)
    promptsAskedOnThePhone.delete(prompt.approvalId)
    if (reading.kind === 'decided' && !signal.aborted) context.resolveToolApproval?.(prompt.approvalId, hostAnswerOf(reading.verdict))
  }

  const answerPrompt: AnswerPrompt = (call, prompt, context) => {
    if (call.standing === 'approved') context.resolveToolApproval?.(prompt.approvalId, HOST_ANSWER_APPROVE)
    else void oncePerEvent(prompt, () => askThePhone(call.event, prompt, context)).catch(() => undefined)
  }

  const calls = trackJudgedCalls(answerPrompt)

  host.on('tool_call', async (event, context) => {
    calls.forget(event.toolCallId)
    const input = calls.snapshotOf(event)
    if (!needsApproval(profile, event)) {
      calls.judged(event, 'not_gated', input)
      return undefined
    }
    const verdict = await oncePerEvent(event, () => judged(event, context))
    if (verdict.kind === 'allowed') calls.judged(event, 'approved', input)
    return hostResultOf(verdict)
  })

  const sendNotice = async (context: HostContext, message: AssistantMessage | undefined): Promise<void> => {
    const ending = runEndingOf(message)
    const connected = environment.readConnection()
    if (belongsToAnotherRun || ending.kind === 'aborted' || connected.kind !== 'ready') return
    await sendFinishNotice(profile, connected.connection, context, ending, environment.fetcher)
  }

  host.on('agent_end', event => {
    lastMessage = lastAssistantMessage(event.messages)
    calls.forgetAll()
  })

  host.on('session_shutdown', async () => {
    closing.abort()
    closing = new AbortController()
    for (const asked of promptsAskedOnThePhone.values()) asked.abort()
    const waited = new AbortController()
    await Promise.race([Promise.allSettled([...background]), environment.clock.sleep(SHUTDOWN_WAIT_MS, waited.signal)])
    waited.abort()
  })

  if (profile.id === 'pi') {
    host.on('agent_settled', async (event, context) => {
      const message = lastMessage
      lastMessage = undefined
      if (event.aborted !== true) await oncePerEvent(event, () => sendNotice(context, message))
    })
    return
  }

  host.on('session_stop', async (event, context) => {
    if (context.agent?.kind === 'sub') return
    await oncePerEvent(event, () => sendNotice(context, event.last_assistant_message))
  })

  host.on('tool_execution_start', event => calls.started(event))
  host.on('tool_approval_requested', (event, context) => calls.prompted(event, context))

  host.on('tool_approval_resolved', event => {
    promptsAskedOnThePhone.get(event.approvalId)?.abort()
  })
}
