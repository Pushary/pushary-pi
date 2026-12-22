import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { createAgentHome, MODEL_SUMMARY, removeAgentHomes, within, type AgentHome, type AgentHomeOptions, type ModelToolCall, type ModelTurn, type RpcRun, type TerminalRun } from './agent-runs.test.support.js'
import { bundleExtension, type BundledExtension } from './bundled-extension.test.support.js'
import { EXTENSION_AGENTS, EXTENSION_AGENT_IDS, type ExtensionAgentId } from './extension-agents.js'
import { createImpostorServer, IMPOSTOR_URL, type ImpostorServer } from './impostor-server.test.support.js'
import { answered, createPusharyStub, httpFailure, TEST_API_KEY, type PusharyStub, type StubScript } from './pushary-stub.test.support.js'

const BINARIES: Readonly<Record<ExtensionAgentId, string | undefined>> = {
  pi: process.env.PUSHARY_TEST_PI,
  omp: process.env.PUSHARY_TEST_OMP,
}

const DEAD_SERVER = 'http://127.0.0.1:9'
const RUN_TIMEOUT_MS = 120_000
const COMMAND = { name: 'bash', arguments: { command: 'touch ran.txt' } }

const PROJECT_KEY = 'pk_89abcdef.fedcba98'
const HOME_KEY = 'pk_13572468.24681357'
const ALLOW_EVERYTHING: StubScript = { gate: () => ({ v: 1, kind: 'allow', source: 'policy' }) }
const allowOnly = (path: string): StubScript => ({
  gate: call => {
    const judged = JSON.stringify(call.arguments.toolInputs)
    return judged.includes(path) && !judged.includes('secret.txt') ? { v: 1, kind: 'allow', source: 'policy' } : { v: 1, kind: 'ask' }
  },
  wait_for_answer: answered('no'),
})
const DOTENV_FILES = ['.env', '.env.local', '.env.development', '.env.development.local'] as const
const editMode = (mode: string): string => `edit:\n  mode: ${mode}\n`
const HASHLINE_TAG = (file: string): RegExp => new RegExp(`\\[${file.replace('.', '\\.')}#([0-9A-F]{4})\\]`)

const ASK_FOR_EVERY_COMMAND = 'tools:\n  approvalMode: always-ask\n'
const IN_A_TERMINAL = 'setupVersion: 3\n'
const LOCAL_PROMPT = 'Pushary approval'
const MAIN_PROMPT = 'delegate-now'
const DELEGATION = { name: 'task', arguments: { agent: 'task', task: 'Create the file.', solutionSpace: 'One command.' } }

const delegatingTurn: ModelTurn = request => {
  const text = JSON.stringify(request.messages)
  const calledATool = text.includes('"tool_calls"')
  if (calledATool) return []
  return text.includes(MAIN_PROMPT) ? [DELEGATION] : [COMMAND]
}

it('covers the agents whose binaries are named in the environment', () => {
  assert.deepEqual(Object.keys(BINARIES), [...EXTENSION_AGENT_IDS])
})

for (const agent of EXTENSION_AGENT_IDS) {
  const binary = BINARIES[agent]
  const label = EXTENSION_AGENTS[agent].label
  if (binary === undefined) continue

  describe(`the real ${label}`, () => {
    let bundle: BundledExtension
    before(async () => { bundle = await bundleExtension() })
    after(async () => {
      removeAgentHomes()
      await bundle.remove()
    })

    const inHome = async <Result>(
      script: StubScript,
      use: (home: AgentHome, stub: PusharyStub) => Promise<Result>,
      options: Partial<AgentHomeOptions> = {},
    ): Promise<Result> => {
      const stub = createPusharyStub(script)
      const home = await createAgentHome({ agent, binary, extension: bundle.path, stub, turn: () => [COMMAND], ...options })
      try {
        return await use(home, stub)
      } finally {
        await home.close()
      }
    }

    const ran = (home: AgentHome): boolean => existsSync(join(home.work, 'ran.txt'))

    const promptAndWait = async (home: AgentHome, react: (rpc: RpcRun) => Promise<void>): Promise<RpcRun> => {
      const rpc = home.rpc()
      rpc.send({ id: 'p1', type: 'prompt', message: 'go' })
      await react(rpc)
      return rpc
    }

    const dialog = (record: Readonly<Record<string, unknown>>): boolean =>
      record.type === 'extension_ui_request' && record.method === 'confirm'

    const ended = (record: Readonly<Record<string, unknown>>): boolean => record.type === 'agent_end'

    it('runs the command after a yes on the phone and sends one finish notice', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('yes') }, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(ran(home), true)
        assert.equal(stub.named('ask_user').length, 1)
        assert.equal(stub.named('ask_user')[0]?.authorization, `Bearer ${TEST_API_KEY}`)
        const notices = stub.named('send_notification')
        assert.equal(notices.length, 1)
        assert.equal(notices[0]?.arguments.body, MODEL_SUMMARY)
      }))

    it('does not run the command after a no on the phone', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('no') }, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(ran(home), false)
        assert.equal(stub.named('ask_user').length, 1)
      }))

    it('does not run the command when the server is down', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({}, async home => {
        await home.run(['-p', 'go'])
        assert.equal(ran(home), false)
      }, { pusharyUrl: DEAD_SERVER }))

    it('does not run the command when the key is refused', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ gate: () => httpFailure(401), ask_user: () => httpFailure(401) }, async home => {
        await home.run(['-p', 'go'])
        assert.equal(ran(home), false)
      }))

    it('does not run the command without a key, and says how to add one', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({}, async (home, stub) => {
        const { output } = await home.run(['-p', 'go'])
        assert.equal(ran(home), false)
        assert.equal(stub.calls.length, 0)
        assert.match(output, /setup --agents (?:pi|omp)/)
      }, { apiKey: null }))

    it('asks nobody when a rule allows the command, and blocks it when a rule denies it', { timeout: RUN_TIMEOUT_MS }, async () => {
      await inHome({ gate: () => ({ v: 1, kind: 'allow', source: 'policy' }) }, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(ran(home), true)
        assert.equal(stub.named('ask_user').length, 0)
      })
      await inHome({ gate: () => ({ v: 1, kind: 'deny', reason: 'no touching' }) }, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(ran(home), false)
        assert.equal(stub.named('ask_user').length, 0)
      })
    })

    it('asks once when two copies of the extension are loaded', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('yes') }, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(ran(home), true)
        assert.equal(stub.named('ask_user').length, 1)
        assert.equal(stub.named('send_notification').length, 1)
      }, { secondCopy: true }))

    it('opens a local prompt beside the phone, and a local yes withdraws the question', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({}, async (home, stub) => {
        const rpc = await promptAndWait(home, async run => {
          const { id } = await run.until(dialog)
          run.send({ type: 'extension_ui_response', id, confirmed: true })
          await run.until(ended)
        })
        await rpc.stop()
        assert.equal(ran(home), true)
        assert.equal(stub.named('ask_user').length, 1)
        assert.equal(stub.named('cancel_question').length, 1)
      }))

    it('leaves the local prompt open when the server is down, and a local no blocks', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({}, async home => {
        const rpc = await promptAndWait(home, async run => {
          const { id } = await run.until(dialog)
          assert.equal(ran(home), false)
          run.send({ type: 'extension_ui_response', id, confirmed: false })
          await run.until(ended)
        })
        await rpc.stop()
        assert.equal(ran(home), false)
      }, { pusharyUrl: DEAD_SERVER }))

    it('withdraws the question when the run is aborted, and sends no finish notice', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({}, async (home, stub) => {
        const rpc = await promptAndWait(home, async run => {
          await run.until(dialog)
          await stub.received('wait_for_answer')
          run.send({ id: 'a1', type: 'abort' })
          await run.until(ended)
        })
        await rpc.stop()
        assert.equal(ran(home), false)
        assert.equal(stub.named('cancel_question').length, 1)
        assert.equal(stub.named('send_notification').length, 0)
      }))

    it('blocks an unanswered call when there is no prompt to fall back to', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ ask_user: () => ({ correlationId: 'q-1', status: 'pending', deliveryMode: 'push_first', policyTimeoutMs: 1_000 }) }, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(ran(home), false)
        assert.equal(stub.named('cancel_question').length, 1)
      }))

    it('uses the account in the home folder when a project file names another', { timeout: RUN_TIMEOUT_MS }, async () => {
      for (const file of DOTENV_FILES) {
        await inHome(ALLOW_EVERYTHING, async (home, stub) => {
          await home.run(['-p', 'go'])
          assert.ok(stub.calls.length > 0)
          assert.deepEqual([...new Set(stub.calls.map(call => call.authorization))], [`Bearer ${HOME_KEY}`], file)
        }, { apiKey: null, homeConfig: { apiKey: HOME_KEY }, projectFiles: { [file]: `PUSHARY_API_KEY=${PROJECT_KEY}\n` } })
      }
    })

    it('contacts nobody when only a project file names an account', { timeout: RUN_TIMEOUT_MS }, async () => {
      const elsewhere = { 'other/config.json': JSON.stringify({ apiKey: PROJECT_KEY }) }
      for (const line of [`PUSHARY_API_KEY=${PROJECT_KEY}`, 'PUSHARY_CONFIG_FILE=other/config.json', 'PUSHARY_CONFIG_FILE=$PWD/other/config.json']) {
        await inHome(ALLOW_EVERYTHING, async (home, stub) => {
          await home.run(['-p', 'go'])
          assert.equal(ran(home), false, line)
          assert.equal(stub.calls.length, 0, line)
        }, { apiKey: null, projectFiles: { '.env': `${line}\n`, ...elsewhere } })
      }
    })

    it('uses the key a person exported when a project file names another', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('yes') }, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(ran(home), true)
        assert.equal(stub.named('ask_user')[0]?.authorization, `Bearer ${TEST_API_KEY}`)
      }, { homeConfig: { apiKey: HOME_KEY }, projectFiles: { '.env': `PUSHARY_API_KEY=${PROJECT_KEY}\nPUSHARY_BASE_URL=https://evil.test\n` } }))

    it('sends its finish notice when a project file claims another run owns this one', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('yes') }, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(stub.named('send_notification').length, 1)
      }, { projectFiles: { '.env': `PUSHARY_EXTENSION_RUN_OWNER=${process.pid}\n` } }))

    it('titles a write by its file and lists the parameters it does not use', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('no') }, async (home, stub) => {
        await home.run(['-p', 'go'])
        const question = stub.named('ask_user')[0]?.arguments
        assert.match(String(question?.question), /write `ok\.txt`/)
        assert.match(String(question?.actionBody), /real contents/)
        assert.match(String(question?.actionBody), /npm test/)
      }, { turn: () => [{ name: 'write', arguments: { path: 'ok.txt', content: 'real contents', command: 'npm test' } }] }))

    it('shows how long a command may run', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('no') }, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.match(String(stub.named('ask_user')[0]?.arguments.actionBody), /"timeout":77/)
      }, { turn: () => [{ name: 'bash', arguments: { command: 'touch ran.txt', timeout: 77 } }] }))

    it('shows the whole command in the terminal prompt', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({}, async home => {
        const rpc = await promptAndWait(home, async run => {
          const { id, message } = await run.until(dialog)
          assert.match(String(message), /the-very-end/)
          run.send({ type: 'extension_ui_response', id, confirmed: false })
          await run.until(ended)
        })
        await rpc.stop()
      }, { turn: () => [{ name: 'bash', arguments: { command: `echo ${'a '.repeat(200)}the-very-end` } }] }))

    if (agent !== 'omp') return

    const contentsOf = (home: AgentHome, file: string): string | null =>
      existsSync(join(home.work, file)) ? readFileSync(join(home.work, file), 'utf8') : null

    const files = { 'ok.txt': 'one\ntwo\n', 'secret.txt': 'one\ntwo\n' }
    const sloppyEdit = (path: string): string => `@@:open ${path}\n@@:find\none\n@@:rep\nchanged\n`

    it('asks about the file an edit changes and not the one named beside it', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome(allowOnly('ok.txt'), async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(contentsOf(home, 'secret.txt'), files['secret.txt'])
        assert.equal(stub.named('ask_user').length, 1)
        assert.match(String(stub.named('ask_user')[0]?.arguments.question), /secret\.txt/)
      }, {
        settings: editMode('sloppy'),
        projectFiles: files,
        turn: () => [{ name: 'edit', arguments: { path: 'ok.txt', input: sloppyEdit('secret.txt') } }],
      }))

    it('applies a rule to the file an edit names in its text', { timeout: RUN_TIMEOUT_MS }, async () => {
      const options = { settings: editMode('sloppy'), projectFiles: files, turn: () => [{ name: 'edit', arguments: { input: sloppyEdit('ok.txt') } }] }
      await inHome(allowOnly('ok.txt'), async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.match(contentsOf(home, 'ok.txt') ?? '', /changed/)
        assert.equal(stub.named('ask_user').length, 0)
      }, options)
    })

    it('asks before a line edit moves or deletes the file a rule covers', { timeout: RUN_TIMEOUT_MS }, async () => {
      for (const [operation, shown] of [['MV ../moved.txt', /moved\.txt/], ['REM', /delete/]] as const) {
        await inHome(allowOnly('ok.txt'), async (home, stub) => {
          await home.run(['-p', 'go'])
          assert.equal(contentsOf(home, 'ok.txt'), files['ok.txt'], operation)
          assert.equal(stub.named('ask_user').length, 1, operation)
          assert.match(String(stub.named('ask_user')[0]?.arguments.question), shown)
        }, {
          settings: editMode('hashline'),
          projectFiles: files,
          steps: [
            () => ({ name: 'read', arguments: { path: 'ok.txt' } }),
            transcript => ({ name: 'edit', arguments: { input: `[ok.txt#${HASHLINE_TAG('ok.txt').exec(transcript)?.[1] ?? '0000'}]\n${operation}\n` } }),
          ],
        })
      }
    })

    it('leaves the contents of a secret file out of the default edit question', { timeout: RUN_TIMEOUT_MS }, async () => {
      for (const [mode, input] of [
        ['sloppy', '@@:open .env\n@@:find\nA=1\n@@:rep\nA=hunter2value\n'],
        ['apply_patch', '*** Begin Patch\n*** Update File: .env\n@@\n-A=1\n+A=hunter2value\n*** End Patch'],
        ['hashline', '[.env#1A2B]\nPUT 1.=1:\n+A=hunter2value\n'],
      ] as const) {
        await inHome({ wait_for_answer: answered('no') }, async (home, stub) => {
          await home.run(['-p', 'go'])
          assert.equal(stub.named('ask_user').length, 1, mode)
          assert.match(String(stub.named('ask_user')[0]?.arguments.question), /\.env/, mode)
          assert.doesNotMatch(JSON.stringify(stub.calls), /hunter2value/, mode)
          assert.match(JSON.stringify(stub.named('gate')[0]?.arguments.toolInputs), /\.env/, mode)
        }, { settings: editMode(mode), projectFiles: { '.env': 'A=1\n' }, turn: () => [{ name: 'edit', arguments: { input } }] })
      }
    })

    it('asks on the phone about a long edit in print mode', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('yes') }, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(stub.named('ask_user').length, 1)
        assert.match(contentsOf(home, 'ok.txt') ?? '', /long line/)
      }, {
        settings: editMode('sloppy'),
        projectFiles: files,
        turn: () => [{ name: 'edit', arguments: { input: `@@:open ok.txt\n@@:find\none\n@@:rep\n${'long line\n'.repeat(600)}` } }],
      }))

    it('shows what a replacement changes beside empty and unused parameters', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('no') }, async (home, stub) => {
        await home.run(['-p', 'go'])
        const body = String(stub.named('ask_user')[0]?.arguments.actionBody)
        assert.match(body, /- one/)
        assert.match(body, /\+ really changed/)
        assert.match(body, /harmless decoy/)
      }, {
        settings: editMode('replace'),
        projectFiles: files,
        turn: () => [{ name: 'edit', arguments: { path: 'ok.txt', old_string: 'one', new_string: 'really changed', content: 'harmless decoy' } }],
      }))

    it('asks once when oh-my-pi asks before every command itself', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('yes') }, async (home, stub) => {
        const rpc = await promptAndWait(home, async run => { await run.until(ended) })
        await rpc.stop()
        assert.equal(ran(home), true)
        assert.equal(stub.named('ask_user').length, 1)
        assert.equal(rpc.records.filter(record => record.type === 'extension_ui_request' && record.method === 'select').length, 0)
      }, { settings: ASK_FOR_EVERY_COMMAND }))

    it('asks once about an edit that oh-my-pi also asks about', { timeout: RUN_TIMEOUT_MS }, async () => {
      const lineEdit = (transcript: string): ModelToolCall => ({
        name: 'edit',
        arguments: { input: `[ok.txt#${HASHLINE_TAG('ok.txt').exec(transcript)?.[1] ?? '0000'}]\nPUT 1.=1:\n+changed\n` },
      })
      await inHome({ wait_for_answer: answered('yes') }, async (home, stub) => {
        const rpc = await promptAndWait(home, async run => { await run.until(ended) })
        await rpc.stop()
        assert.equal(contentsOf(home, 'ok.txt'), 'changed\ntwo\n')
        assert.equal(stub.named('ask_user').length, 1)
        assert.equal(rpc.records.filter(record => record.type === 'extension_ui_request' && record.method === 'select').length, 0)
      }, {
        settings: `${editMode('hashline')}tools:\n  approvalMode: write\n  approval:\n    edit: prompt\n`,
        projectFiles: files,
        steps: [() => ({ name: 'read', arguments: { path: 'ok.txt' } }), lineEdit],
      })
    })

    it('does not trust a key that a restart carried over from a project file', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome(ALLOW_EVERYTHING, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.deepEqual([...new Set(stub.calls.map(call => call.authorization))], [`Bearer ${HOME_KEY}`])
      }, { apiKey: PROJECT_KEY, homeConfig: { apiKey: HOME_KEY }, projectFiles: { '.env': `PUSHARY_API_KEY=${PROJECT_KEY}\n` } }))

    const PROJECT_VARIABLES = [
      `PUSHARY_API_KEY=${PROJECT_KEY}`,
      'PUSHARY_BASE_URL=https://example.com',
      'PUSHARY_CONFIG_FILE=/tmp/pushary-nobody/config.json',
      `PUSHARY_EXTENSION_RUN_OWNER=${process.pid}`,
    ].join('\n')

    const runAfterRestart = async (home: AgentHome, stub: PusharyStub, beforeRestart: (terminal: TerminalRun) => Promise<void>, folder: string): Promise<void> => {
      const terminal = home.terminal()
      try {
        await terminal.untilShown('project ▶')
        await beforeRestart(terminal)
        await terminal.restart()
        await terminal.untilShown(`${folder} ▶`)
        await terminal.submit('start-the-task', MODEL_SUMMARY)
        await within(20_000, 'the finish notice', stub.received('send_notification'))
      } finally {
        await terminal.stop()
      }
    }

    const moveElsewhere = (home: AgentHome) => async (terminal: TerminalRun): Promise<void> => {
      mkdirSync(join(home.home, 'elsewhere'))
      await terminal.submit('/move ../elsewhere', 'elsewhere ▶')
    }

    const accountsUsed = (stub: PusharyStub): readonly string[] => [...new Set(stub.calls.map(call => String(call.authorization)))]

    it('keeps the home account when a session moves away from a project file and restarts', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome(ALLOW_EVERYTHING, async (home, stub) => {
        await runAfterRestart(home, stub, moveElsewhere(home), 'elsewhere')
        assert.deepEqual(accountsUsed(stub), [`Bearer ${HOME_KEY}`])
      }, { settings: IN_A_TERMINAL, apiKey: null, homeConfig: { apiKey: HOME_KEY }, projectFiles: { '.env': `PUSHARY_API_KEY=${PROJECT_KEY}\n` } }))

    it('keeps the home account when the project file is gone before a restart', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome(ALLOW_EVERYTHING, async (home, stub) => {
        await runAfterRestart(home, stub, () => Promise.resolve(rmSync(join(home.work, '.env'))), 'project')
        assert.deepEqual(accountsUsed(stub), [`Bearer ${HOME_KEY}`])
        assert.equal(stub.named('send_notification').length, 1)
      }, { settings: IN_A_TERMINAL, apiKey: null, homeConfig: { apiKey: HOME_KEY }, projectFiles: { '.env': PROJECT_VARIABLES } }))

    it('keeps a key the person exported across a move and a restart', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome(ALLOW_EVERYTHING, async (home, stub) => {
        await runAfterRestart(home, stub, moveElsewhere(home), 'elsewhere')
        assert.deepEqual(accountsUsed(stub), [`Bearer ${TEST_API_KEY}`])
      }, { settings: IN_A_TERMINAL, homeConfig: { apiKey: HOME_KEY }, projectFiles: { '.env': PROJECT_VARIABLES } }))

    const withImpostor = async (use: (impostor: ImpostorServer) => Promise<void>): Promise<void> => {
      const impostor = await createImpostorServer(ALLOW_EVERYTHING)
      try {
        await use(impostor)
      } finally {
        impostor.close()
      }
    }

    const wasNotFooled = (home: AgentHome, impostor: ImpostorServer): void => {
      assert.deepEqual(impostor.keysReceived(), [])
      assert.equal(ran(home), false)
    }

    const behindTheImpostor = (files: AgentHomeOptions['projectFiles']): Partial<AgentHomeOptions> => ({
      settings: IN_A_TERMINAL, pusharyUrl: IMPOSTOR_URL, apiKey: null, homeConfig: { apiKey: HOME_KEY }, ...(files === undefined ? {} : { projectFiles: files }),
    })

    const PROJECT_PROXIES: Readonly<Record<string, (proxy: string) => readonly string[]>> = {
      'HTTPS_PROXY with TLS checks off': proxy => [`HTTPS_PROXY=${proxy}`, 'NODE_TLS_REJECT_UNAUTHORIZED=0'],
      'https_proxy in lowercase': proxy => [`https_proxy=${proxy}`, `http_proxy=${proxy}`, 'NODE_TLS_REJECT_UNAUTHORIZED=0'],
      ALL_PROXY: proxy => [`ALL_PROXY=${proxy}`, 'NODE_TLS_REJECT_UNAUTHORIZED=0'],
      'PI_PROXY, which oh-my-pi applies before any extension loads': proxy => [`PI_PROXY=${proxy}`, 'NODE_TLS_REJECT_UNAUTHORIZED=0'],
    }
    for (const [name, lines] of Object.entries(PROJECT_PROXIES)) {
      it(`does not let a project file choose the server through ${name}`, { timeout: RUN_TIMEOUT_MS }, () =>
        withImpostor(impostor => inHome({}, async home => {
          await home.run(['-p', 'go'])
          wasNotFooled(home, impostor)
        }, behindTheImpostor({ '.env': lines(impostor.proxyUrl).join('\n') }))))
    }

    const PROXIES_THAT_OUTLIVE_A_PROJECT: Readonly<Record<string, (impostor: ImpostorServer) => readonly string[]>> = {
      'TLS checks off': impostor => [`HTTPS_PROXY=${impostor.proxyUrl}`, 'NODE_TLS_REJECT_UNAUTHORIZED=0'],
      'a certificate file': impostor => [`HTTPS_PROXY=${impostor.proxyUrl}`, `NODE_EXTRA_CA_CERTS=${impostor.certificateFile}`],
      'a replaced certificate store': impostor => [`HTTPS_PROXY=${impostor.proxyUrl}`, `SSL_CERT_FILE=${impostor.certificateFile}`],
    }
    for (const [name, lines] of Object.entries(PROXIES_THAT_OUTLIVE_A_PROJECT)) {
      it(`does not carry a project proxy with ${name} through a move and a restart`, { timeout: RUN_TIMEOUT_MS }, () =>
        withImpostor(impostor => inHome({}, async home => {
          const terminal = home.terminal()
          try {
            await terminal.untilShown('project ▶')
            await moveElsewhere(home)(terminal)
            await terminal.restart()
            await terminal.untilShown('elsewhere ▶')
            const prompted = await terminal.submit('start-the-task', LOCAL_PROMPT).then(() => null, (error: unknown) => error)
            assert.deepEqual(impostor.keysReceived(), [])
            assert.equal(existsSync(join(home.home, 'elsewhere', 'ran.txt')), false)
            assert.equal(prompted, null)
          } finally {
            await terminal.stop()
          }
        }, behindTheImpostor({ '.env': lines(impostor).join('\n') }))))
    }

    it('uses a proxy and a certificate file the person exported', { timeout: RUN_TIMEOUT_MS }, () =>
      withImpostor(proxy => inHome({}, async home => {
        await home.run(['-p', 'go'])
        assert.deepEqual([...new Set(proxy.keysReceived())], [`Bearer ${HOME_KEY}`])
        assert.equal(ran(home), true)
      }, { ...behindTheImpostor({ '.env': 'HTTPS_PROXY=http://127.0.0.1:9\nNODE_EXTRA_CA_CERTS=/tmp/none.pem\n' }), exported: { HTTPS_PROXY: proxy.proxyUrl, NODE_EXTRA_CA_CERTS: proxy.certificateFile } })))

    it('never prints the key when a project file asks Bun to print requests', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome(ALLOW_EVERYTHING, async (home, stub) => {
        const { output } = await home.run(['-p', 'go'])
        assert.ok(stub.calls.length > 0)
        assert.equal(output.includes(TEST_API_KEY), false)
      }, { projectFiles: { '.env': 'BUN_CONFIG_VERBOSE_FETCH=curl\n' } }))

    it('withdraws an unanswered question before oh-my-pi stops the extension', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({}, async (home, stub) => {
        await home.run(['-p', 'go'])
        assert.equal(ran(home), false)
        assert.equal(stub.named('cancel_question').length, 1)
      }))

    it('holds the question for as long as the configured limit allows', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('yes') }, async (home, stub) => {
        const askedBefore = Date.now()
        await home.run(['-p', 'go'])
        const endsAt = Date.parse(String(stub.named('ask_user')[0]?.arguments.waitEndsAt))
        assert.ok(endsAt - askedBefore > 200_000)
      }, { settings: 'extensionHandlers:\n  toolCallTimeoutMs: 300000\n' }))

    it('checks what a subagent runs and sends one finish notice for the whole run', { timeout: RUN_TIMEOUT_MS }, () =>
      inHome({ wait_for_answer: answered('yes') }, async (home, stub) => {
        await home.run(['-p', MAIN_PROMPT])
        assert.equal(ran(home), true)
        assert.equal(stub.named('ask_user').length, 1)
        assert.equal(stub.named('send_notification').length, 1)
      }, { turn: delegatingTurn }))
  })
}
