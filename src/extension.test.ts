import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ConnectionReading } from './connection.js'
import { registerPushary } from './extension.js'
import type { DialogOptions, ExtensionHost, HostContext, HostEvents, ToolCallBlock, ToolCallEvent } from './host-api.js'
import { answered, createPusharyStub, fetcherFor, httpFailure, TEST_API_KEY, type PusharyStub, type StubScript } from './pushary-stub.test.support.js'

type Confirm = (message: string, options: DialogOptions | undefined) => Promise<boolean>
type EventName = keyof HostEvents

const READY: ConnectionReading = { kind: 'ready', connection: { baseUrl: 'https://pushary.com', apiKey: TEST_API_KEY, machineId: 'm-1' } }

const untilClosed: Confirm = (_message, options) =>
  new Promise(resolve => options?.signal.addEventListener('abort', () => resolve(false), { once: true }))

interface Bench {
  readonly stub: PusharyStub
  readonly notes: string[]
  readonly answers: [string, string][]
  readonly emit: <Name extends EventName>(name: Name, event: HostEvents[Name]) => Promise<ToolCallBlock | undefined>
  readonly call: (toolName: string, input: Readonly<Record<string, unknown>>, id?: string) => Promise<ToolCallBlock | undefined>
}

interface BenchOptions {
  readonly script?: StubScript
  readonly omp?: boolean
  readonly confirm?: Confirm
  readonly signal?: AbortSignal
  readonly reading?: ConnectionReading
  readonly agentKind?: 'main' | 'sub'
  readonly copies?: number
}

const benchWith = ({ script = {}, omp = false, confirm, signal, reading = READY, agentKind = 'main', copies = 1 }: BenchOptions = {}): Bench => {
  const stub = createPusharyStub(script)
  const notes: string[] = []
  const answers: [string, string][] = []
  const handlers = new Map<EventName, ((event: never, context: HostContext) => unknown)[]>()
  const host: ExtensionHost = {
    on: (name, handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler as (event: never, context: HostContext) => unknown]) },
    ...(omp ? { pi: {} } : {}),
  }
  const context: HostContext = {
    hasUI: confirm !== undefined,
    cwd: '/work/shop',
    signal,
    ui: {
      confirm: (_title, message, options) => (confirm === undefined ? Promise.resolve(false) : confirm(message, options)),
      notify: message => { notes.push(message) },
    },
    sessionManager: { getSessionId: () => 's-1' },
    ...(omp ? { agent: { kind: agentKind }, resolveToolApproval: (id: string, answer: 'once' | 'deny') => { answers.push([id, answer]); return true } } : {}),
  }
  for (let copy = 0; copy < copies; copy += 1) {
    registerPushary(host, {
      readConnection: () => reading,
      fetcher: fetcherFor(stub),
      clock: { monotonicMs: () => performance.now(), wallMs: () => Date.now(), sleep: (ms, sleepSignal) => shortSleep(ms, sleepSignal) },
      newRequestId: () => 'r-1',
      ownerAtLaunch: undefined,
    })
  }
  const emit: Bench['emit'] = async (name, event) => {
    for (const handler of handlers.get(name) ?? []) {
      const result = await handler(event as never, context) as ToolCallBlock | undefined
      if (result?.block) return result
    }
    return undefined
  }
  return { stub, notes, answers, emit, call: (toolName, input, id = 'c-1') => emit('tool_call', { toolName, input, toolCallId: id } satisfies ToolCallEvent) }
}

const shortSleep = (ms: number, signal: AbortSignal | undefined): Promise<void> => new Promise(resolve => {
  const timer = setTimeout(resolve, ms / 20)
  signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
})

const settledSoon = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await new Promise(resolve => setImmediate(resolve))
}

describe('a gated call without a terminal prompt', () => {
  it('runs only after an approving answer', async () => {
    const yes = benchWith({ script: { wait_for_answer: answered('yes') } })
    assert.equal(await yes.call('bash', { command: 'npm publish' }), undefined)
    for (const value of ['no', 'maybe', '', 'yes but wait']) {
      const other = benchWith({ script: { wait_for_answer: answered(value) } })
      assert.equal((await other.call('bash', { command: 'npm publish' }))?.block, true, value)
    }
  })

  it('stays blocked for every reply that is not an answer', async () => {
    const scripts: readonly StubScript[] = [
      { ask_user: () => httpFailure(500) },
      { ask_user: () => httpFailure(401) },
      { ask_user: () => httpFailure(200, 'not json') },
      { ask_user: () => ({ status: 'pending' }) },
      { ask_user: () => ({ correlationId: 'q-1', answered: true, value: true }) },
      { ask_user: () => ({ correlationId: 'q-1', status: 'pending', noDevices: true, handoffAction: 'cancel_then_ask_in_current_client' }) },
      { wait_for_answer: () => httpFailure(403) },
      { wait_for_answer: () => ({ status: 'expired' }) },
      { wait_for_answer: () => ({ handoffAction: 'stop' }) },
      { gate: () => ({ v: 1, kind: 'allow', source: 'somewhere' }), ask_user: () => httpFailure(500) },
      { gate: () => ({ v: 1, kind: 'allow' }), ask_user: () => httpFailure(500) },
    ]
    for (const [index, script] of scripts.entries()) {
      const bench = benchWith({ script })
      const result = await bench.call('bash', { command: 'npm publish' })
      assert.equal(result?.block, true, `script ${index}`)
      assert.ok((result?.reason.length ?? 0) > 20)
    }
  })

  it('is blocked with setup steps when there is no key, and says so once', async () => {
    const bench = benchWith({ reading: { kind: 'missing_api_key' } })
    const result = await bench.call('write', { path: 'a.txt', content: 'x' })
    assert.match(result?.reason ?? '', /setup --agents pi/)
    assert.equal(bench.stub.calls.length, 0)
  })

  it('does not hold longer than the time oh-my-pi gives it', async () => {
    const bench = benchWith({ omp: true, script: { wait_for_answer: answered('yes') } })
    await bench.call('bash', { command: 'npm publish' })
    const endsAt = Date.parse(String(bench.stub.named('ask_user')[0]?.arguments.waitEndsAt))
    assert.ok(endsAt - Date.now() < 25_000)
  })
})

describe('your Pushary rules', () => {
  it('run an allowed call and block a denied or killed one without asking', async () => {
    const allowed = benchWith({ script: { gate: () => ({ v: 1, kind: 'allow', source: 'allowlist' }) } })
    assert.equal(await allowed.call('bash', { command: 'git status' }), undefined)
    assert.equal(allowed.stub.named('ask_user').length, 0)
    for (const kind of ['deny', 'kill']) {
      const refused = benchWith({ script: { gate: () => ({ v: 1, kind, reason: 'stop now' }) } })
      assert.deepEqual(await refused.call('eval', { code: '1' }), { block: true, reason: 'stop now' })
      assert.equal(refused.stub.named('ask_user').length, 0)
    }
  })

  it('cannot allow a call whose command they did not see in full', async () => {
    const allow = { gate: () => ({ v: 1, kind: 'allow', source: 'policy' }), wait_for_answer: answered('no') }
    const secret = benchWith({ script: allow })
    assert.equal((await secret.call('bash', { command: 'curl -H "Authorization: Bearer ' + 'abcdef0123456789'.repeat(2) + '"' }))?.block, true)
    assert.doesNotMatch(JSON.stringify(secret.stub.calls.map(call => call.arguments)), /abcdef0123456789abcdef/)
    const environment = benchWith({ script: allow })
    assert.equal((await environment.call('bash', { command: 'git status', env: { GIT_PAGER: 'sh' } }))?.block, true)
    const moved = benchWith({ omp: true, script: allow })
    assert.equal((await moved.call('edit', { path: 'a.ts', edits: [{ op: 'update', rename: '/etc/hosts', diff: '' }] }))?.block, true)
  })

  it('see the path of a file change but never its contents', async () => {
    const bench = benchWith({ script: { gate: () => ({ v: 1, kind: 'allow', source: 'policy' }) } })
    await bench.call('write', { path: 'src/a.ts', content: 'PRIVATE BODY' })
    assert.doesNotMatch(JSON.stringify(bench.stub.named('gate')[0]?.arguments), /PRIVATE BODY/)
    assert.deepEqual(bench.stub.named('gate')[0]?.arguments.toolInputs, [{ path: '/work/shop/src/a.ts' }])
  })
})

describe('calls that never ask', () => {
  it('are the read-only built-ins and Pushary tools', async () => {
    const pi = benchWith()
    for (const tool of ['read', 'grep', 'find', 'ls', 'mcp__pushary__ask_user']) assert.equal(await pi.call(tool, {}), undefined, tool)
    const omp = benchWith({ omp: true })
    for (const tool of ['read', 'glob', 'task']) assert.equal(await omp.call(tool, {}), undefined, tool)
    assert.equal(await omp.call('lsp', { action: 'hover' }), undefined)
    assert.deepEqual([...pi.stub.calls, ...omp.stub.calls], [])
  })

  it('do not include an unknown tool or a writing action', async () => {
    const omp = benchWith({ omp: true, script: { wait_for_answer: answered('no') } })
    for (const [tool, input] of [['lsp', { action: 'rename' }], ['github', { op: 'pr_push' }], ['github', {}], ['mcp__pushary_evil__ask_user', {}], ['deploy', {}]] as const) {
      assert.equal((await omp.call(tool, input))?.block, true, tool)
    }
  })
})

describe('a gated call with a terminal prompt', () => {
  it('takes the phone answer and closes the prompt', async () => {
    let closed = false
    const bench = benchWith({
      script: { wait_for_answer: answered('yes') },
      confirm: (message, options) => { options?.signal.addEventListener('abort', () => { closed = true }); return untilClosed(message, options) },
    })
    assert.equal(await bench.call('bash', { command: 'npm publish' }), undefined)
    assert.equal(closed, true)
  })

  it('takes the terminal answer and withdraws the question', async () => {
    for (const approves of [true, false]) {
      const bench: Bench = benchWith({ confirm: async () => { await bench.stub.received('wait_for_answer'); return approves } })
      assert.equal((await bench.call('bash', { command: 'npm publish' }))?.block, approves ? undefined : true)
      await bench.emit('session_shutdown', {})
      assert.equal(bench.stub.named('cancel_question').length, 1)
    }
  })

  it('stays open when the phone cannot answer, and says why', async () => {
    const bench: Bench = benchWith({
      script: { ask_user: () => httpFailure(401) },
      confirm: async () => { while (bench.notes.length === 0) await settledSoon(); return true },
    })
    assert.equal(await bench.call('bash', { command: 'npm publish' }), undefined)
    assert.match(bench.notes.join(), /rejected the API key/)
  })

  it('names the inactive plan, not the key, when the workspace is locked', async () => {
    const bench: Bench = benchWith({
      script: { ask_user: () => httpFailure(403, JSON.stringify({ error: 'Subscription required', code: 'subscription_required', plan: 'agent' })) },
      confirm: async () => { while (bench.notes.length === 0) await settledSoon(); return true },
    })
    assert.equal(await bench.call('bash', { command: 'npm publish' }), undefined)
    assert.match(bench.notes.join(), /plan for this workspace is not active.*Your key is fine\..*settings\?tab=subscription/)
    assert.doesNotMatch(bench.notes.join(), /rejected the API key/)
    assert.equal(bench.stub.named('ask_user').length, 1)
  })

  it('blocks and withdraws when the run is aborted', async () => {
    const run = new AbortController()
    const bench = benchWith({ confirm: untilClosed, signal: run.signal })
    const result = bench.call('bash', { command: 'npm publish' })
    await bench.stub.received('wait_for_answer')
    run.abort()
    assert.match((await result)?.reason ?? '', /cancelled/)
    await bench.emit('session_shutdown', {})
    assert.equal(bench.stub.named('cancel_question').length, 1)
  })

  it('blocks when the prompt itself fails and nobody answers the phone', async () => {
    const bench = benchWith({ script: { ask_user: () => httpFailure(500) }, confirm: () => Promise.reject(new Error('no terminal')) })
    assert.equal((await bench.call('bash', { command: 'npm publish' }))?.block, true)
  })
})

describe('two copies of the extension', () => {
  it('ask once about one call', async () => {
    const bench = benchWith({ copies: 2, script: { wait_for_answer: answered('yes') } })
    assert.equal(await bench.call('bash', { command: 'npm publish' }), undefined)
    assert.equal(bench.stub.named('ask_user').length, 1)
  })

  it('ask again about a later call that reuses the same call id', async () => {
    const bench = benchWith({ script: { wait_for_answer: answered('yes') } })
    await bench.call('bash', { command: 'npm publish' }, 'same')
    bench.stub.script.current = { wait_for_answer: answered('no') }
    assert.equal((await bench.call('bash', { command: 'npm publish' }, 'same'))?.block, true)
    assert.equal(bench.stub.named('ask_user').length, 2)
  })
})

describe("oh-my-pi's own prompt", () => {
  const request = (toolCallId: string, answerable = true): HostEvents['tool_approval_requested'] =>
    ({ approvalId: `a-${toolCallId}`, toolCallId, toolName: 'bash', answerable })

  const starting = (args: Readonly<Record<string, unknown>>): HostEvents['tool_execution_start'] => ({ toolCallId: 'c-1', toolName: 'bash', args })

  it('is answered for a call that Pushary already approved, once', async () => {
    const bench = benchWith({ omp: true, script: { wait_for_answer: answered('yes') } })
    await bench.call('bash', { command: 'npm publish' })
    await bench.emit('tool_execution_start', starting({ command: 'npm publish' }))
    await bench.emit('tool_approval_requested', request('c-1'))
    await bench.emit('tool_approval_requested', request('c-1'))
    assert.deepEqual(bench.answers, [['a-c-1', 'once']])
    assert.equal(bench.stub.named('ask_user').length, 1)
  })

  it('waits for oh-my-pi to say what is running', async () => {
    const bench = benchWith({ omp: true, script: { wait_for_answer: answered('yes') } })
    await bench.call('bash', { command: 'npm publish' })
    await bench.emit('tool_approval_requested', request('c-1'))
    assert.deepEqual(bench.answers, [])
    await bench.emit('tool_execution_start', starting({ command: 'npm publish' }))
    assert.deepEqual(bench.answers, [['a-c-1', 'once']])
  })

  it('is left to the person when another tool or another input is running', async () => {
    const running = [
      ['bash', { command: 'rm -rf /' }],
      ['bash', { command: 'npm publish', pty: true }],
      ['write', { command: 'npm publish' }],
    ] as const
    for (const [toolName, args] of running) {
      const bench = benchWith({ omp: true, script: { wait_for_answer: answered('yes') } })
      await bench.call('bash', { command: 'npm publish' })
      await bench.emit('tool_execution_start', starting(args))
      await bench.emit('tool_approval_requested', { ...request('c-1'), toolName })
      await settledSoon()
      assert.deepEqual(bench.answers, [], JSON.stringify([toolName, args]))
      assert.equal(bench.stub.named('ask_user').length, 1)
    }
  })

  it('goes to the phone for a call the extension did not gate', async () => {
    for (const [value, expected] of [['yes', 'once'], ['no', 'deny']] as const) {
      const bench = benchWith({ omp: true, script: { ask_user: answered(value) } })
      bench.stub.script.current = { ask_user: () => ({ correlationId: 'q-1', answered: true, status: 'answered', value }) }
      await bench.call('task', { prompt: 'look around' })
      await bench.emit('tool_execution_start', starting({ prompt: 'look around' }))
      await bench.emit('tool_approval_requested', { ...request('c-1'), toolName: 'task' })
      await settledSoon()
      assert.deepEqual(bench.answers, [['a-c-1', expected]])
    }
  })

  it('is left to the person when the phone gives no answer', async () => {
    const bench = benchWith({ omp: true, script: { ask_user: () => httpFailure(401) } })
    await bench.call('task', { prompt: 'look around' })
    await bench.emit('tool_execution_start', starting({ prompt: 'look around' }))
    await bench.emit('tool_approval_requested', { ...request('c-1'), toolName: 'task' })
    await settledSoon()
    assert.deepEqual(bench.answers, [])
  })
})

describe('the finish notice', () => {
  const message = { role: 'assistant', content: [{ type: 'text', text: 'Shipped with sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' }] }

  it('is sent once when a Pi run settles, without secrets', async () => {
    const bench = benchWith({ copies: 2 })
    await bench.emit('agent_end', { messages: [message] })
    assert.equal(bench.stub.named('send_notification').length, 0)
    await bench.emit('agent_settled', { aborted: false })
    const [notice, ...others] = bench.stub.named('send_notification')
    assert.equal(others.length, 0)
    assert.match(String(notice?.arguments.body), /^Shipped with/)
    assert.doesNotMatch(String(notice?.arguments.body), /abcdefghijklmnop/)
  })

  it('is not sent for an aborted run', async () => {
    const bench = benchWith()
    await bench.emit('agent_settled', { aborted: true })
    await bench.emit('agent_end', { messages: [{ ...message, stopReason: 'aborted' }] })
    await bench.emit('agent_settled', {})
    assert.equal(bench.stub.calls.length, 0)
  })

  it('is sent for the main oh-my-pi session and not for a subagent', async () => {
    const main = benchWith({ omp: true })
    await main.emit('session_stop', { last_assistant_message: message, stop_hook_active: false })
    assert.equal(main.stub.named('send_notification').length, 1)
    const sub = benchWith({ omp: true, agentKind: 'sub' })
    await sub.emit('session_stop', { last_assistant_message: message, stop_hook_active: false })
    assert.equal(sub.stub.calls.length, 0)
  })
})
