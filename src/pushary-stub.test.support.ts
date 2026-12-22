import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Fetcher } from './pushary-client.js'

export const TEST_API_KEY = 'pk_0123abcd.4567ef89'

export interface StubReply {
  readonly status: number
  readonly body: string
}

export interface StubCall {
  readonly name: string
  readonly arguments: Readonly<Record<string, unknown>>
  readonly authorization: string | null
}

export type StubTool = 'gate' | 'ask_user' | 'wait_for_answer' | 'cancel_question' | 'send_notification'
export type StubAnswer = (call: StubCall) => unknown
export type StubScript = Readonly<Partial<Record<StubTool, StubAnswer>>>

export interface PusharyStub {
  readonly calls: StubCall[]
  readonly named: (name: StubTool) => readonly StubCall[]
  readonly received: (name: StubTool) => Promise<void>
  readonly script: { current: StubScript }
  readonly reply: (path: string, body: string, authorization: string | null) => Promise<StubReply>
}

export const HTTP_FAILURE = Symbol('http failure')
export const httpFailure = (status: number, body = '{}'): Readonly<Record<symbol, StubReply>> => ({ [HTTP_FAILURE]: { status, body } })

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const failureIn = (answer: unknown): StubReply | undefined =>
  isRecord(answer) ? (answer as Readonly<Record<symbol, StubReply | undefined>>)[HTTP_FAILURE] : undefined

const PENDING = { correlationId: 'q-1', status: 'pending', nextAction: 'wait_for_answer', deliveryMode: 'push_only', policyTimeoutMs: 600_000 }
const LONG_POLL_MS = 150

const DEFAULT_SCRIPT: Readonly<Record<StubTool, StubAnswer>> = {
  gate: () => ({ v: 1, kind: 'ask' }),
  ask_user: () => PENDING,
  wait_for_answer: () => ({ answered: false, status: 'pending', nextAction: 'wait_for_answer' }),
  cancel_question: () => ({ cancelled: true, cancelledByThisCall: true, correlationId: 'q-1' }),
  send_notification: () => ({ sent: 1 }),
}

const isStubTool = (name: string): name is StubTool => name in DEFAULT_SCRIPT

export const answered = (value: string): StubAnswer => () => ({ answered: true, status: 'answered', value })

export const createPusharyStub = (script: StubScript = {}): PusharyStub => {
  const calls: StubCall[] = []
  const waiting: { readonly name: StubTool; readonly resolve: () => void }[] = []
  const current = { current: script }
  const reply: PusharyStub['reply'] = async (path, body, authorization) => {
    const parsed: unknown = JSON.parse(body)
    if (!isRecord(parsed)) return { status: 400, body: '{}' }
    const params = isRecord(parsed.params) ? parsed.params : {}
    const name = path.endsWith('/gate') ? 'gate' : String(params.name)
    const args = name === 'gate' ? parsed : isRecord(params.arguments) ? params.arguments : {}
    const call: StubCall = { name, arguments: args, authorization }
    calls.push(call)
    for (const waiter of waiting) if (waiter.name === name) waiter.resolve()
    if (!isStubTool(name)) return { status: 404, body: '{}' }
    const answer = (current.current[name] ?? DEFAULT_SCRIPT[name])(call)
    const failure = failureIn(answer)
    if (failure !== undefined) return failure
    if (name === 'wait_for_answer') await new Promise(resolve => setTimeout(resolve, LONG_POLL_MS))
    return name === 'gate'
      ? { status: 200, body: JSON.stringify(answer) }
      : { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(answer) }] } }) }
  }
  const named: PusharyStub['named'] = name => calls.filter(call => call.name === name)
  const received: PusharyStub['received'] = name =>
    named(name).length > 0 ? Promise.resolve() : new Promise(resolve => { waiting.push({ name, resolve }) })
  return { calls, named, received, script: current, reply }
}

export const fetcherFor = (stub: PusharyStub): Fetcher => async (input, init) => {
  const authorization = new Headers(init.headers).get('authorization')
  const { status, body } = await stub.reply(new URL(input).pathname, String(init.body), authorization)
  init.signal?.throwIfAborted()
  return new Response(body, { status, headers: { 'content-type': 'application/json' } })
}

const readBody = async (request: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
  return Buffer.concat(chunks).toString('utf8')
}

export interface LocalServer {
  readonly url: string
  readonly close: () => Promise<void>
}

export type LocalHandler = (path: string, body: string, authorization: string | null) => Promise<StubReply & { readonly type?: string }>

export const answeringWith = (handler: LocalHandler) => (request: IncomingMessage, response: ServerResponse): void => {
  void readBody(request)
    .then(body => handler(request.url ?? '/', body, request.headers.authorization ?? null))
    .then(({ status, body, type }) => response.writeHead(status, { 'content-type': type ?? 'application/json' }).end(body))
    .catch(() => response.writeHead(500).end())
}

export const serveLocally = async (handler: LocalHandler): Promise<LocalServer> => {
  const server: Server = createServer(answeringWith(handler))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the local server has no port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
