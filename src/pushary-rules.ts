import type { PusharyConnection } from './connection.js'
import type { ExtensionAgentId } from './extension-agents.js'
import { isRecord } from './json-record.js'
import type { Fetcher } from './pushary-client.js'
import type { RuledCall } from './ruled-call.js'

export const GATE_PATH = '/api/agent/gate'
export const GATE_WIRE_VERSION = 1
export const RULES_TIMEOUT_MS = 5_000
export const TOOL_INPUTS_MAX = 20
export const REFUSAL_REASON_MAX = 2_000
export const RULE_REFUSED_REASON = "Pushary's rules refuse this call. Do not retry it or work around it; ask the user what to do instead."

const ALLOW_KIND = 'allow'
const REFUSAL_KINDS: ReadonlySet<string> = new Set(['deny', 'kill'])
const ALLOW_SOURCES: ReadonlySet<string> = new Set(['policy', 'allowlist'])

export type RulesRuling =
  | { readonly kind: 'allow' }
  | { readonly kind: 'refuse'; readonly reason: string }
  | { readonly kind: 'ask' }

const ASK: RulesRuling = { kind: 'ask' }

export interface RuledCallOrigin {
  readonly source: ExtensionAgentId
  readonly cwd: string
  readonly sessionId: string | undefined
}

const refusalReasonOf = (reason: unknown): string =>
  typeof reason === 'string' && reason.trim().length > 0 ? reason.trim().slice(0, REFUSAL_REASON_MAX) : RULE_REFUSED_REASON

export const rulingOf = (reply: unknown, call: RuledCall): RulesRuling => {
  if (!isRecord(reply) || typeof reply.kind !== 'string') return ASK
  if (REFUSAL_KINDS.has(reply.kind)) return { kind: 'refuse', reason: refusalReasonOf(reply.reason) }
  const allowed = reply.kind === ALLOW_KIND && typeof reply.source === 'string' && ALLOW_SOURCES.has(reply.source)
  return allowed && call.showsAllThatRuns ? { kind: 'allow' } : ASK
}

const requestRuling = async (
  connection: PusharyConnection,
  call: RuledCall,
  origin: RuledCallOrigin,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetcher: Fetcher,
): Promise<RulesRuling> => {
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs))
  try {
    const response = await fetcher(`${connection.baseUrl}${GATE_PATH}`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${connection.apiKey}` },
      body: JSON.stringify({
        v: GATE_WIRE_VERSION,
        source: origin.source,
        toolName: call.toolName,
        toolInputs: call.toolInputs,
        cwd: origin.cwd,
        ...(origin.sessionId === undefined ? {} : { sessionId: origin.sessionId }),
        ...(connection.machineId === null ? {} : { machineId: connection.machineId }),
      }),
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    })
    return response.ok ? rulingOf(await response.json(), call) : ASK
  } catch {
    return ASK
  }
}

const inBatches = (call: RuledCall): readonly RuledCall[] =>
  Array.from({ length: Math.ceil(call.toolInputs.length / TOOL_INPUTS_MAX) }, (_, batch) => ({
    ...call,
    toolInputs: call.toolInputs.slice(batch * TOOL_INPUTS_MAX, (batch + 1) * TOOL_INPUTS_MAX),
  }))

export const consultRules = async (
  connection: PusharyConnection,
  call: RuledCall,
  origin: RuledCallOrigin,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  fetcher: Fetcher = fetch,
): Promise<RulesRuling> => {
  const rulings = await Promise.all(inBatches(call).map(batch => requestRuling(connection, batch, origin, timeoutMs, signal, fetcher)))
  const refusal = rulings.find(ruling => ruling.kind === 'refuse')
  if (refusal !== undefined) return refusal
  return rulings.length > 0 && rulings.every(ruling => ruling.kind === 'allow') ? { kind: 'allow' } : ASK
}
