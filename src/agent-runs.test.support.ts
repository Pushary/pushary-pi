import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { EXTENSION_AGENTS, type ExtensionAgentId } from './extension-agents.js'
import { serveLocally, type LocalServer, type PusharyStub, type StubReply, TEST_API_KEY } from './pushary-stub.test.support.js'

export interface ModelToolCall {
  readonly name: string
  readonly arguments: Readonly<Record<string, unknown>>
}

export type ModelStep = (transcript: string) => ModelToolCall

export type ModelTurn = (request: Readonly<Record<string, unknown>>) => readonly ModelToolCall[]

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const lastRole = (request: Readonly<Record<string, unknown>>): unknown => {
  const messages = Array.isArray(request.messages) ? request.messages : []
  const last: unknown = messages.at(-1)
  return isRecord(last) ? last.role : undefined
}

const chunk = (delta: Readonly<Record<string, unknown>>, finish: string | null): string =>
  `data: ${JSON.stringify({ id: 'chat-1', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

const toolResultCount = (request: Readonly<Record<string, unknown>>): number =>
  (Array.isArray(request.messages) ? request.messages : []).filter(message => isRecord(message) && message.role === 'tool').length

const plannedCalls = (request: Readonly<Record<string, unknown>>, steps: readonly ModelStep[]): readonly ModelToolCall[] => {
  const step = steps[toolResultCount(request)]
  return step === undefined ? [] : [step(JSON.stringify(request.messages))]
}

let issuedCalls = 0

const toolCallDelta = (calls: readonly ModelToolCall[]): Readonly<Record<string, unknown>> => ({
  role: 'assistant',
  tool_calls: calls.map((call, index) => ({
    index,
    id: `call_${(issuedCalls += 1)}`,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
  })),
})

export const MODEL_SUMMARY = 'All done with the task.'

const modelReply = (body: string, turn: ModelTurn, steps: readonly ModelStep[] | undefined): StubReply & { readonly type: string } => {
  const parsed: unknown = JSON.parse(body)
  const request = isRecord(parsed) ? parsed : {}
  const turnCalls = lastRole(request) === 'tool' ? [] : turn(request)
  const calls = steps === undefined ? turnCalls : plannedCalls(request, steps)
  const events = calls.length === 0
    ? [chunk({ role: 'assistant', content: MODEL_SUMMARY }, null), chunk({}, 'stop')]
    : [chunk(toolCallDelta(calls), null), chunk({}, 'tool_calls')]
  return { status: 200, type: 'text/event-stream', body: `${events.join('')}data: [DONE]\n\n` }
}

const rerouteSource = (pusharyUrl: string): string => `
export default () => {
  const original = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.hostname === '127.0.0.1') return original(input, init)
    if (url.origin === 'https://pushary.com') return original(${JSON.stringify(pusharyUrl)} + url.pathname, init)
    return Promise.reject(new Error('the test allows no network: ' + url.hostname))
  }
}
`

export interface AgentHomeOptions {
  readonly agent: ExtensionAgentId
  readonly binary: string
  readonly exported?: Readonly<Record<string, string>>
  readonly extension: string
  readonly stub: PusharyStub
  readonly turn: ModelTurn
  readonly steps?: readonly ModelStep[]
  readonly apiKey?: string | null
  readonly homeConfig?: Readonly<Record<string, unknown>>
  readonly projectFiles?: Readonly<Record<string, string>>
  readonly pusharyUrl?: string
  readonly settings?: string
  readonly secondCopy?: boolean
}

export interface AgentHome {
  readonly home: string
  readonly work: string
  readonly run: (args: readonly string[]) => Promise<{ readonly code: number | null; readonly output: string }>
  readonly rpc: () => RpcRun
  readonly terminal: () => TerminalRun
  readonly close: () => Promise<void>
}

export interface RpcRun {
  readonly send: (command: Readonly<Record<string, unknown>>) => void
  readonly until: (matches: (record: Readonly<Record<string, unknown>>) => boolean, timeoutMs?: number) => Promise<Readonly<Record<string, unknown>>>
  readonly records: readonly Readonly<Record<string, unknown>>[]
  readonly stop: () => Promise<void>
}

export interface TerminalRun {
  readonly untilShown: (text: string) => Promise<void>
  readonly submit: (text: string, outcome: string) => Promise<void>
  readonly restart: () => Promise<void>
  readonly stop: () => Promise<void>
}

const IN_A_TERMINAL = ['-c', "import pty, sys; pty.spawn(['sh', '-c', 'stty rows 45 cols 120; exec \"$@\"', 'sh'] + sys.argv[1:])"]
const PROCESS_LIST_MAX_BYTES = 64 * 1024 * 1024
const TYPE_AGAIN_AFTER_MS = 3_000
const TERMINAL_TAKEN = '\x1b[?2004h'
const TERMINAL_RELEASED = '\x1b[?2004l'
const TERMINAL_CONTROL = /\x1b\[[0-9;?>=<]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

export const within = <Value>(milliseconds: number, what: string, awaited: Promise<Value>): Promise<Value> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not happen in time`)), milliseconds)
    awaited.then(resolve, reject).finally(() => clearTimeout(timer))
  })

const terminalRunOf = (child: ChildProcess): TerminalRun => {
  const wakes = new Set<() => void>()
  let shown = ''
  child.stdout?.on('data', (data: Buffer) => {
    shown += data.toString('utf8')
    for (const wake of wakes) wake()
  })
  child.stderr?.resume()
  const plain = (): string => shown.replace(TERMINAL_CONTROL, '')
  const until = (what: string, isShown: () => boolean): Promise<void> => new Promise((resolve, reject) => {
    const settle = (): void => {
      if (!isShown()) return
      shown = ''
      clearTimeout(timer)
      wakes.delete(settle)
      resolve()
    }
    const timer = setTimeout(() => {
      wakes.delete(settle)
      reject(new Error(`the terminal never showed ${what}; it ended with ${plain().slice(-2_000)}`))
    }, 30_000)
    wakes.add(settle)
    settle()
  })
  const repeating = async (keys: string, awaited: Promise<void>): Promise<void> => {
    const typing = setInterval(() => child.stdin?.write(keys), TYPE_AGAIN_AFTER_MS)
    child.stdin?.write(keys)
    await awaited.finally(() => { clearInterval(typing) })
  }
  const untilShown = (text: string): Promise<void> => until(text, () => plain().includes(text))
  const submitted = async (text: string, outcome: () => Promise<void>): Promise<void> => {
    await repeating(text, untilShown(text))
    await repeating('\r', outcome())
  }
  const startedAgain = (): boolean => {
    const released = shown.indexOf(TERMINAL_RELEASED)
    return released >= 0 && shown.includes(TERMINAL_TAKEN, released)
  }
  return {
    untilShown,
    submit: (text, outcome) => submitted(text, () => untilShown(outcome)),
    restart: () => submitted('/restart', () => until('a new start', startedAgain)),
    stop: async () => {
      child.stdin?.write('/exit\r')
      await exitedOrKilled(child)
    },
  }
}

const homesInUse = new Set<string>()

const processesOf = (home: string): readonly number[] => {
  if (process.platform === 'win32') return []
  const listed = spawnSync('ps', ['eww', '-axo', 'pid=,command='], { encoding: 'utf8', maxBuffer: PROCESS_LIST_MAX_BYTES }).stdout
  return listed.split('\n').filter(line => `${line} `.includes(` HOME=${home} `)).map(line => Number.parseInt(line, 10))
}

const stopProcess = (pid: number): void => {
  try {
    process.kill(pid, 'SIGKILL')
  } catch {
    return
  }
}

const removeAgentHome = (home: string): void => {
  for (let left = processesOf(home); left.length > 0; left = processesOf(home)) left.forEach(stopProcess)
  rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  homesInUse.delete(home)
}

export const removeAgentHomes = (): void => {
  for (const home of homesInUse) removeAgentHome(home)
}

const SHORT_TEMPORARY_DIRECTORY = process.platform === 'win32' ? tmpdir() : '/tmp'
const PROVIDER = 'local-fake'
export const MODEL = `${PROVIDER}/fake`

const providerConfig = (url: string): string => JSON.stringify({
  providers: { [PROVIDER]: { baseUrl: `${url}/v1`, api: 'openai-completions', apiKey: 'local', models: [{ id: 'fake', name: 'fake', contextWindow: 100_000, maxTokens: 4_000 }] } },
})

const exited = (child: ChildProcess): Promise<number | null> =>
  new Promise(resolve => (child.exitCode === null ? child.once('exit', code => resolve(code)) : resolve(child.exitCode)))

const exitedOrKilled = async (child: ChildProcess): Promise<void> => {
  const killer = setTimeout(() => child.kill('SIGKILL'), 8_000)
  await exited(child)
  clearTimeout(killer)
}

const rpcRunOf = (child: ChildProcess): RpcRun => {
  const records: Readonly<Record<string, unknown>>[] = []
  const wakes = new Set<() => void>()
  let pending = ''
  child.stdout?.on('data', (data: Buffer) => {
    pending += data.toString('utf8')
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines.filter(candidate => candidate.trim().startsWith('{'))) {
      const record: unknown = JSON.parse(line)
      if (isRecord(record)) records.push(record)
    }
    for (const wake of wakes) wake()
  })
  child.stderr?.resume()
  return {
    records,
    send: command => child.stdin?.write(`${JSON.stringify(command)}\n`),
    until: (matches, timeoutMs = 20_000) => new Promise((resolve, reject) => {
      const settle = (): void => {
        const found = records.find(matches)
        if (found === undefined) return
        clearTimeout(timer)
        wakes.delete(settle)
        resolve(found)
      }
      const timer = setTimeout(() => {
        wakes.delete(settle)
        reject(new Error(`no matching record; saw ${records.map(record => String(record.type)).join(', ')}`))
      }, timeoutMs)
      wakes.add(settle)
      settle()
    }),
    stop: async () => {
      child.stdin?.end()
      await exitedOrKilled(child)
    },
  }
}

export const createAgentHome = async (options: AgentHomeOptions): Promise<AgentHome> => {
  const profile = EXTENSION_AGENTS[options.agent]
  const home = mkdtempSync(join(SHORT_TEMPORARY_DIRECTORY, `pushary-${options.agent}-`))
  homesInUse.add(home)
  const work = join(home, 'project')
  const agentDir = join(home, profile.configRoot, profile.agentDirectory)
  const extensions = join(agentDir, 'extensions')
  mkdirSync(work, { recursive: true })
  mkdirSync(extensions, { recursive: true })
  const model: LocalServer = await serveLocally((path, body) =>
    path.endsWith('/chat/completions') ? Promise.resolve(modelReply(body, options.turn, options.steps)) : Promise.resolve({ status: 200, body: JSON.stringify({ data: [{ id: 'fake' }] }) }))
  const pushary: LocalServer = await serveLocally(options.stub.reply)
  writeFileSync(join(agentDir, options.agent === 'pi' ? 'models.json' : 'models.yml'), providerConfig(model.url))
  if (options.settings !== undefined) writeFileSync(join(agentDir, options.agent === 'pi' ? 'settings.json' : 'config.yml'), options.settings)
  writeFileSync(join(extensions, 'a-reroute.js'), rerouteSource(options.pusharyUrl ?? pushary.url))
  cpSync(options.extension, join(extensions, 'pushary.js'))
  if (options.secondCopy === true) cpSync(options.extension, join(extensions, 'z-pushary-again.js'))
  for (const [path, contents] of Object.entries(options.projectFiles ?? {})) {
    mkdirSync(dirname(join(work, path)), { recursive: true })
    writeFileSync(join(work, path), contents)
  }
  if (options.homeConfig !== undefined) {
    mkdirSync(join(home, '.pushary'), { recursive: true })
    writeFileSync(join(home, '.pushary', 'config.json'), JSON.stringify(options.homeConfig))
  }
  const apiKey = options.apiKey === undefined ? TEST_API_KEY : options.apiKey
  const environment = {
    HOME: home,
    PATH: [...(process.env.PUSHARY_TEST_BUN === undefined ? [] : [dirname(process.env.PUSHARY_TEST_BUN)]), process.env.PATH ?? ''].join(delimiter),
    TMPDIR: home,
    TERM: 'dumb',
    PI_OFFLINE: '1',
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    ...(apiKey === null ? {} : { PUSHARY_API_KEY: apiKey }),
    ...options.exported,
  }
  const start = (args: readonly string[]): ChildProcess =>
    spawn(options.binary, [...args, '--model', MODEL], { cwd: work, env: environment, stdio: ['pipe', 'pipe', 'pipe'] })
  const startInTerminal = (): ChildProcess =>
    spawn('python3', [...IN_A_TERMINAL, options.binary, '--model', MODEL], { cwd: work, env: { ...environment, TERM: 'xterm-256color' }, stdio: ['pipe', 'pipe', 'pipe'] })
  return {
    home,
    work,
    run: async args => {
      const child = start(args)
      let output = ''
      child.stdin?.end()
      child.stdout?.on('data', (data: Buffer) => { output += data.toString('utf8') })
      child.stderr?.on('data', (data: Buffer) => { output += data.toString('utf8') })
      return { code: await exited(child), output }
    },
    rpc: () => rpcRunOf(start(['--mode', 'rpc'])),
    terminal: () => terminalRunOf(startInTerminal()),
    close: async () => {
      await Promise.all([model.close(), pushary.close()])
      removeAgentHome(home)
    },
  }
}
