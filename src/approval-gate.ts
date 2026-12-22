import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { approvalPreviewFor, type ApprovalPreview, type ApprovalQuestion } from './approval-question.js'
import type { ConnectionReading, PusharyConnection } from './connection.js'
import type { ExtensionAgentProfile } from './extension-agents.js'
import { runApprovalGate, type GateClock, type GateOutcome } from './gate.js'
import type { HostContext, ToolCallEvent } from './host-api.js'
import { createPusharyQuestions, type Fetcher } from './pushary-client.js'
import { consultRules, RULES_TIMEOUT_MS } from './pushary-rules.js'
import { redactSecretsForDisplay } from './redaction.js'
import { ruledCallOf } from './ruled-call.js'
import {
  ALLOWED,
  blockedBecause,
  blockedWithoutAPrompt,
  cancelledVerdict,
  connectionReason,
  deniedLocallyVerdict,
  phoneReadingOf,
  tooLongReason,
  type PhoneReading,
  type Verdict,
} from './verdict.js'

export const WITHDRAW_RESERVE_MS = 5_000
export const HANDLER_MARGIN_MS = 1_000
export const SESSION_ID_MAX = 128
export const AGENT_NAME_MAX = 100

export interface ExtensionEnvironment {
  readonly readConnection: () => ConnectionReading
  readonly fetcher: Fetcher
  readonly clock: GateClock
  readonly newRequestId: () => string
  readonly ownerAtLaunch: string | undefined
}

export interface ApprovalGateOptions {
  readonly profile: ExtensionAgentProfile
  readonly handlerBudgetMs: () => number | null
  readonly environment: ExtensionEnvironment
  readonly warnOnce: (context: HostContext, message: string) => void
  readonly finishInBackground: (work: Promise<unknown>) => void
}

type LocalAnswer = 'yes' | 'no' | 'closed'

type FirstAnswer =
  | { readonly from: 'terminal'; readonly answer: LocalAnswer }
  | { readonly from: 'phone'; readonly reading: PhoneReading }

export type AskEveryone = (event: ToolCallEvent, context: HostContext, signal: AbortSignal | undefined) => Promise<Verdict>

export interface ApprovalGate {
  readonly judge: AskEveryone
  readonly askPhoneOnly: (event: ToolCallEvent, context: HostContext, signal: AbortSignal | undefined) => Promise<PhoneReading>
}

const LOCAL_DIALOG_TITLE = 'Pushary approval'

export const boundedSessionId = (value: string): string =>
  value.length <= SESSION_ID_MAX ? value : createHash('sha256').update(value, 'utf8').digest('hex')

export const sessionIdOf = (context: HostContext): string | undefined => {
  const session = context.sessionManager.getSessionId().trim()
  return session.length === 0 ? undefined : boundedSessionId(session)
}

export const agentNameFor = (profile: ExtensionAgentProfile, cwd: string): string => {
  const folder = redactSecretsForDisplay(basename(cwd)).trim()
  return (folder.length === 0 ? profile.label : `${profile.label} - ${folder}`).slice(0, AGENT_NAME_MAX)
}

export const holdMsWithin = (profile: ExtensionAgentProfile, handlerBudgetMs: number | null, hasUI: boolean): number =>
  handlerBudgetMs === null || hasUI
    ? profile.approvalHoldMs
    : Math.max(0, Math.min(profile.approvalHoldMs, handlerBudgetMs - WITHDRAW_RESERVE_MS - HANDLER_MARGIN_MS))

const linkedSignal = (first: AbortSignal, second: AbortSignal | undefined): AbortSignal =>
  second === undefined ? first : AbortSignal.any([first, second])

const askTerminal = async (context: HostContext, message: string, signal: AbortSignal): Promise<LocalAnswer> => {
  try {
    const approved = await context.ui.confirm(LOCAL_DIALOG_TITLE, message, { signal })
    if (signal.aborted) return 'closed'
    return approved === true ? 'yes' : 'no'
  } catch {
    return 'closed'
  }
}

const dialogTextFor = ({ question, fullBody }: ApprovalPreview, note?: string): string =>
  [question.question, question.context, ...(note === undefined ? [] : [note]), '', fullBody].join('\n')

export const createApprovalGate = ({ profile, handlerBudgetMs, environment, warnOnce, finishInBackground }: ApprovalGateOptions): ApprovalGate => {
  const { clock } = environment

  const askPhone = (
    connection: PusharyConnection,
    question: ApprovalQuestion,
    context: HostContext,
    holdMs: number,
    signal: AbortSignal,
  ): Promise<GateOutcome> => {
    const sessionId = sessionIdOf(context)
    return runApprovalGate({
      question,
      agentName: agentNameFor(profile, context.cwd),
      requestId: environment.newRequestId(),
      holdMs,
      withdrawReserveMs: WITHDRAW_RESERVE_MS,
      signal,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(connection.machineId === null ? {} : { machineId: connection.machineId }),
    }, { questions: createPusharyQuestions(connection, environment.fetcher), clock })
  }

  const terminalOnly = async (preview: ApprovalPreview, reason: string, context: HostContext, signal: AbortSignal | undefined): Promise<Verdict> => {
    if (!context.hasUI) return blockedWithoutAPrompt(reason)
    const answer = await askTerminal(context, dialogTextFor(preview, reason), signal ?? new AbortController().signal)
    if (answer === 'yes') return ALLOWED
    return answer === 'no' ? deniedLocallyVerdict(preview.question.toolName) : cancelledVerdict(preview.question.toolName)
  }

  const phoneThenBlock = async (reading: Promise<PhoneReading>): Promise<Verdict> => {
    const settled = await reading
    return settled.kind === 'decided' ? settled.verdict : blockedWithoutAPrompt(settled.reason)
  }

  const whicheverAnswersFirst = async (
    preview: ApprovalPreview,
    context: HostContext,
    signal: AbortSignal | undefined,
    phone: { readonly reading: Promise<PhoneReading>; readonly withdraw: () => void },
  ): Promise<Verdict> => {
    const { question } = preview
    const dialog = new AbortController()
    const terminal = askTerminal(context, dialogTextFor(preview), linkedSignal(dialog.signal, signal))
    const first = await Promise.race<FirstAnswer>([
      terminal.then(answer => ({ from: 'terminal', answer })),
      phone.reading.then(reading => ({ from: 'phone', reading })),
    ])
    if (signal?.aborted) return cancelledVerdict(question.toolName)
    if (first.from === 'phone' && first.reading.kind === 'decided') {
      dialog.abort()
      return first.reading.verdict
    }
    if (first.from === 'phone' && first.reading.kind === 'undecided') context.ui.notify(`${first.reading.reason} Answer in the terminal.`, 'warning')
    const answer = first.from === 'terminal' ? first.answer : await terminal
    if (signal?.aborted) return cancelledVerdict(question.toolName)
    if (answer === 'closed') return phoneThenBlock(phone.reading)
    phone.withdraw()
    return answer === 'yes' ? ALLOWED : deniedLocallyVerdict(question.toolName)
  }

  const judge: AskEveryone = async (event, context, signal) => {
    const preview = approvalPreviewFor(profile, event, context.cwd)
    const { question } = preview
    if (signal?.aborted) return cancelledVerdict(question.toolName)
    const connected = environment.readConnection()
    if (connected.kind !== 'ready') {
      const reason = connectionReason(profile, connected.kind)
      warnOnce(context, `${reason} Until then every gated call ${context.hasUI ? 'asks here' : 'is blocked'}.`)
      return terminalOnly(preview, reason, context, signal)
    }
    const { connection } = connected
    const startedAt = clock.monotonicMs()
    const holdMs = holdMsWithin(profile, handlerBudgetMs(), context.hasUI)
    const ruling = await consultRules(
      connection,
      ruledCallOf(profile, event, context.cwd),
      { source: profile.id, cwd: context.cwd, sessionId: sessionIdOf(context) },
      Math.min(RULES_TIMEOUT_MS, Math.floor(holdMs / 2)),
      signal,
      environment.fetcher,
    )
    if (signal?.aborted) return cancelledVerdict(question.toolName)
    if (ruling.kind === 'allow') return ALLOWED
    if (ruling.kind === 'refuse') return blockedBecause(ruling.reason)
    if (preview.kind === 'too_long') return terminalOnly(preview, tooLongReason(question.toolName, preview.length), context, signal)
    const withdrawal = new AbortController()
    const leftMs = Math.max(0, holdMs - (clock.monotonicMs() - startedAt))
    const asked = askPhone(connection, question, context, leftMs, linkedSignal(withdrawal.signal, signal))
    finishInBackground(asked)
    const reading = asked.then(outcome => phoneReadingOf(profile, outcome, question))
    return context.hasUI
      ? whicheverAnswersFirst(preview, context, signal, { reading, withdraw: () => withdrawal.abort() })
      : phoneThenBlock(reading)
  }

  const askPhoneOnly: ApprovalGate['askPhoneOnly'] = async (event, context, signal) => {
    const preview = approvalPreviewFor(profile, event, context.cwd)
    const connected = environment.readConnection()
    if (preview.kind === 'too_long') return { kind: 'undecided', reason: tooLongReason(preview.question.toolName, preview.length) }
    if (connected.kind !== 'ready') return { kind: 'undecided', reason: connectionReason(profile, connected.kind) }
    const asked = askPhone(connected.connection, preview.question, context, profile.approvalHoldMs, signal ?? new AbortController().signal)
    finishInBackground(asked)
    return phoneReadingOf(profile, await asked, preview.question)
  }

  return { judge, askPhoneOnly }
}
