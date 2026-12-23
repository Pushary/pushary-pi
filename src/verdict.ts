import { ACTION_BODY_MAX, type ApprovalQuestion } from './approval-question.js'
import { BASE_URL_VARIABLE, type ConnectionReading } from './connection.js'
import type { ExtensionAgentProfile } from './extension-agents.js'
import type { GateOutcome } from './gate.js'

export const CONNECTIONS_URL = 'https://pushary.com/dashboard/agent/connections'
export const SUBSCRIPTION_URL = 'https://pushary.com/dashboard/agent/settings?tab=subscription'

export type Verdict =
  | { readonly kind: 'allowed' }
  | { readonly kind: 'blocked'; readonly reason: string }

export type PhoneReading =
  | { readonly kind: 'decided'; readonly verdict: Verdict }
  | { readonly kind: 'undecided'; readonly reason: string }

export type ConnectionProblem = Exclude<ConnectionReading, { readonly kind: 'ready' }>['kind']

export const ALLOWED: Verdict = { kind: 'allowed' }

export const blockedBecause = (reason: string): Verdict => ({ kind: 'blocked', reason })

const MILLISECONDS_PER_SECOND = 1_000

export const setupCommandFor = (profile: ExtensionAgentProfile): string => `npx -y pushary@latest setup --agents ${profile.id}`

export const cancelledVerdict = (toolName: string): Verdict =>
  blockedBecause(`This ${toolName} call was cancelled before anyone approved it. Nothing ran.`)

export const deniedLocallyVerdict = (toolName: string): Verdict =>
  blockedBecause(`The person at the terminal did not approve this ${toolName} call, so it was blocked. Do not retry it. Ask them what to do instead.`)

export const UNEXPECTED_FAILURE_VERDICT = blockedBecause('The Pushary approval gate failed unexpectedly, so this tool call was blocked. Nothing ran.')

const raiseTheBudget = (profile: ExtensionAgentProfile): string =>
  profile.handlerBudgetSetting === null ? '' : ` ${profile.label} gives an extension a limited time here. To leave longer to answer, raise ${profile.handlerBudgetSetting}.`

const unavailableReason = (profile: ExtensionAgentProfile, toolName: string, failure: Extract<GateOutcome, { readonly kind: 'unavailable' }>['failure']): string => {
  if (failure === 'unauthorized') return `Pushary rejected the API key, so nobody could approve this ${toolName} call. Run ${setupCommandFor(profile)} to get a new key.`
  if (failure === 'plan_inactive') return `The Pushary plan for this workspace is not active, so nobody could approve this ${toolName} call. Your key is fine. Open ${SUBSCRIPTION_URL} to start or restart the plan, or ask the workspace owner.`
  if (failure === 'tool_error' || failure === 'refused') return `Pushary refused the approval request for this ${toolName} call. Answer or cancel your open questions in Pushary, then try again.`
  return `Pushary could not be reached, so nobody could approve this ${toolName} call. Try again in a moment.`
}

export const phoneReadingOf = (profile: ExtensionAgentProfile, outcome: GateOutcome, question: ApprovalQuestion): PhoneReading => {
  const tool = question.toolName
  switch (outcome.kind) {
    case 'approved':
      return { kind: 'decided', verdict: ALLOWED }
    case 'denied':
      return { kind: 'decided', verdict: blockedBecause(`The person you asked in Pushary did not approve this ${tool} call, so it was blocked. Do not retry it. Ask them what to do instead.`) }
    case 'stopped':
      return { kind: 'decided', verdict: blockedBecause(`Pushary stopped this request, so this ${tool} call was blocked. Stop and wait for instructions.`) }
    case 'cancelled':
      return { kind: 'decided', verdict: cancelledVerdict(tool) }
    case 'unanswered':
      return { kind: 'undecided', reason: `Nobody answered the Pushary approval for this ${tool} call within ${Math.round(outcome.heldMs / MILLISECONDS_PER_SECOND)} seconds.${raiseTheBudget(profile)}` }
    case 'undeliverable':
      return { kind: 'undecided', reason: `No phone or Slack is connected to Pushary, so nobody could approve this ${tool} call. Connect one at ${CONNECTIONS_URL}.` }
    case 'handed_back':
      return { kind: 'undecided', reason: `Your Pushary delivery mode keeps the approval for this ${tool} call in the terminal.` }
    case 'unavailable':
      return { kind: 'undecided', reason: unavailableReason(profile, tool, outcome.failure) }
  }
}

export const blockedWithoutAPrompt = (reason: string): Verdict =>
  blockedBecause(`${reason} There is no terminal prompt in this mode, so the call was blocked. Nothing ran.`)

export const tooLongReason = (toolName: string, length: number): string =>
  `This ${toolName} call is ${length.toLocaleString('en-US')} characters long and Pushary shows at most ${ACTION_BODY_MAX.toLocaleString('en-US')}, so it was not sent to the phone.`

export const connectionReason = (profile: ExtensionAgentProfile, problem: ConnectionProblem): string =>
  problem === 'missing_api_key'
    ? `Pushary has no API key on this machine, so it cannot ask your phone. Run ${setupCommandFor(profile)}, then restart ${profile.label}.`
    : `${BASE_URL_VARIABLE} is not https://pushary.com or https://www.pushary.com, so Pushary will not send anything to it. Remove it.`
