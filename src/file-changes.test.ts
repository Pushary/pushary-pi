import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'
import { ACTION_BODY_MAX, approvalPreviewFor } from './approval-question.js'
import { readEditText } from './edit-text.js'
import { EXTENSION_AGENTS } from './extension-agents.js'
import type { ToolCallEvent } from './host-api.js'
import { personsEnvironment, variablesToForget, type LaunchSources } from './launch-environment.js'
import { createPusharyStub, fetcherFor, TEST_API_KEY } from './pushary-stub.test.support.js'
import { consultRules } from './pushary-rules.js'
import { ruledCallOf } from './ruled-call.js'
import { isPlainPath } from './written-paths.js'

const OMP = EXTENSION_AGENTS.omp
const call = (toolName: string, input: Readonly<Record<string, unknown>>): ToolCallEvent => ({ toolName, toolCallId: 'c', input })

const shortDirectory = process.platform === 'win32' ? tmpdir() : '/tmp'
let work = ''
before(() => {
  work = mkdtempSync(join(shortDirectory, 'pushary-files-'))
  writeFileSync(join(work, 'ok.txt'), 'one\n')
  writeFileSync(join(work, '.env'), 'A=1\n')
  symlinkSync(join(work, '.env'), join(work, 'notes.txt'))
  symlinkSync(join(work, 'nowhere.txt'), join(work, 'dangling.txt'))
})
after(() => rmSync(work, { recursive: true, force: true }))

const ruled = (toolName: string, input: Readonly<Record<string, unknown>>) => ruledCallOf(OMP, call(toolName, input), work)
const asked = (toolName: string, input: Readonly<Record<string, unknown>>) => approvalPreviewFor(OMP, call(toolName, input), work)
const replaced = { old_string: 'one', new_string: 'two' }

describe('the files an edit text names', () => {
  it('are read from every format oh-my-pi applies', () => {
    const texts: readonly (readonly [string, readonly string[]])[] = [
      ['[a.ts#1A2B]\nPUT 1.=1:\n+[b.ts#1A2B]\nCUT 3.=4\n[c.ts#3C4D]\nPUT >$:\n+x', ['a.ts update', 'c.ts update']],
      ['*** Begin Patch\n[a.ts#1A2B]\nREM\n*** End Patch', ['a.ts delete']],
      ['[a.ts#1A2B]\nMV ../b.ts', ['a.ts move ../b.ts']],
      ['@@:open a.ts\n@@:find\nx\n@@:rep\n*** Update File: b.ts\n@@:open "c d.ts"\n@@:find\nx\n@@:rep\ny', ['a.ts update', 'c d.ts update']],
      ['*** Begin Patch\n*** Add File: a.ts\n+x\n*** Update File: b.ts\n*** Move to: c.ts\n@@\n-x\n+y\n*** Delete File: d.ts\n*** End Patch', ['a.ts create', 'b.ts move c.ts', 'd.ts delete']],
      ['# a.ts\nRename x.\n```\n# not a file\n```\n# b.ts\nDrop y.', ['a.ts update', 'b.ts update']],
    ]
    for (const [text, expected] of texts) {
      const read = readEditText(text)
      assert.equal(read.readsWhole, true, text)
      assert.deepEqual(read.files.map(file => [file.path, file.kind, file.destination].filter(Boolean).join(' ')), expected)
      assert.deepEqual(readEditText(text.replaceAll('\n', '\r\n')), read)
    }
  })

  it('are never taken as complete when a line could name another file', () => {
    const texts = [
      '', 'just words', 'MV b.ts', '[a.ts#1A2B]\n  MV b.ts', '[a.ts#1A2B]\n[*** Begin Patch] [secret.txt#1A2B]\nREM', '[a.ts#1A2B]\n [secret.txt]\nREM',
      '[a.ts]\nREM', '[Update File: secret.txt#ZZZZ]', '*** Begin Patch\n*** Update File: a.ts\n@@\n-x\n  *** Delete File: secret.txt\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.ts\n*** End Patch\n*** Delete File: secret.txt', '@@:open a.ts\n@@:find\nx\n@@:rep\ny\n@@:open',
      "<<'EOF'\n*** Begin Patch\n*** Delete File: secret.txt\n*** End Patch\nEOF",
    ]
    for (const text of texts) assert.equal(readEditText(text).readsWhole, false, text)
  })
})

describe('a rule about files', () => {
  it('covers a call that changes only the files it judged', () => {
    for (const [tool, input] of [
      ['write', { path: 'new.txt', content: '' }],
      ['edit', { path: 'ok.txt', ...replaced, replace_all: true }],
      ['edit', { path: 'ok.txt', edits: [{ oldText: 'one', newText: 'two' }] }],
      ['edit', { path: 'ok.txt', edits: [{ op: 'update', diff: '@@\n-one\n+two' }] }],
      ['edit', { path: 'ok.txt', paths: ['ok.txt'], input: '[ok.txt#1A2B]\nCUT 1.=1' }],
    ] as const) assert.equal(ruled(tool, input).showsAllThatRuns, true, JSON.stringify(input))
  })

  it('never covers a call that changes more, or something it cannot read', () => {
    for (const [tool, input] of [
      ['write', { path: 'ok.txt', content: 'x', paths: ['secret.txt'] }],
      ['write', { path: 'ok.txt', content: 'x', command: 'ls' }],
      ['write', { path: '[ok.txt#1A2B]', content: 'x' }],
      ['write', { path: 'data.zip:inner.txt', content: 'x' }],
      ['write', { path: 'dangling.txt', content: 'x' }],
      ['edit', { path: 'missing.txt', ...replaced }],
      ['edit', { path: 'ok.txt', ...replaced, edits: [{ op: 'delete' }] }],
      ['edit', { path: 'ok.txt', edits: [{ op: 'delete' }] }],
      ['edit', { path: 'ok.txt', edits: [{ rename: 'b.txt', diff: '' }] }],
      ['edit', { path: 'ok.txt', edits: [{ op: 'update', diff: 'x', path: 'secret.txt' }] }],
      ['edit', { path: 'ok.txt', edits: 'x' }],
      ['edit', { path: 'ok.txt', input: '@@:open secret.txt\n@@:find\nx\n@@:rep\ny' }],
      ['edit', { input: '@@:open ok.txt\n@@:find\nx\n@@:rep\ny', _input: 'other' }],
    ] as const) assert.equal(ruled(tool, input).showsAllThatRuns, false, JSON.stringify(input))
  })

  it('judges every file named, also in a text it cannot read', () => {
    const judged = JSON.stringify(ruled('edit', { path: 'ok.txt', input: '  [secret.txt]\nREM\n*** Move to: x' }).toolInputs)
    assert.match(judged, /secret\.txt/)
    assert.match(judged, /ok\.txt/)
    assert.match(JSON.stringify(ruled('edit', { path: 'ok.txt', edits: [{ rename: 'b.txt', diff: '' }] }).toolInputs), /b\.txt/)
    assert.deepEqual(ruled('edit', { input: 'words' }).toolInputs, [{ path: work }])
  })

  it('refuses when the refused file is one of many', async () => {
    const stub = createPusharyStub({
      gate: gated => (JSON.stringify(gated.arguments.toolInputs).includes('/f44.txt') ? { v: 1, kind: 'deny', reason: 'no' } : { v: 1, kind: 'allow', source: 'policy' }),
    })
    const input = Array.from({ length: 45 }, (_, index) => `*** Add File: f${index}.txt\n+x`).join('\n')
    const ruling = await consultRules(
      { baseUrl: 'https://pushary.com', apiKey: TEST_API_KEY, machineId: null },
      ruled('edit', { input: `*** Begin Patch\n${input}\n*** End Patch` }),
      { source: 'omp', cwd: work, sessionId: undefined }, 1_000, undefined, fetcherFor(stub),
    )
    assert.equal(ruling.kind, 'refuse')
  })

  it('takes only a path every agent reads the same way as plain', () => {
    for (const path of ['a.ts', './src/[id]/a.ts', '/w/a b.ts', '~/a']) assert.equal(isPlainPath(path, 'darwin'), true, path)
    for (const path of ['@a.ts', ':/w/a', '~me/a', '"a"', '*a', '[a]', 'a.zip:b', 'ssh://h/a', 'a\\b', 'a\u00A0b', '/', ' a']) assert.equal(isPlainPath(path, 'darwin'), false, path)
    assert.equal(isPlainPath('C:\\w\\a.ts', 'win32'), true)
    assert.equal(isPlainPath('/c/w/a.ts', 'win32'), false)
  })
})

describe('the question about a file', () => {
  it('shows what runs before anything the tool ignores', () => {
    const { question } = asked('edit', { path: 'ok.txt', ...replaced, replace_all: true, edits: [], content: 'decoy' })
    assert.match(question.question, /edit `ok\.txt`\? Read the full request/)
    assert.match(question.actionBody, /Every match is replaced:\n- one\n\+ two/)
    assert.match(question.actionBody, /"content":"decoy"/)
    assert.match(question.actionBody, /"edits":\[\]/)
  })

  it('says when a file is deleted or moved', () => {
    assert.match(asked('edit', { input: '[ok.txt#1A2B]\nMV b.txt' }).question.question, /`ok\.txt` \(moves it to `b\.txt`\)/)
    assert.match(asked('edit', { path: 'ok.txt', edits: [{ op: 'delete' }] }).question.question, /deletes the file/)
  })

  it('leaves the contents out when a file is unknown or can hold secrets, and says so', () => {
    for (const [tool, input] of [
      ['edit', { input: 'A=hunter2' }],
      ['edit', { path: 'ok.txt', input: '[.env]\nPUT 1.=1:\n+A=hunter2' }],
      ['edit', { input: '[.env#1A2B]\nPUT 1.=1:\n+A=hunter2' }],
      ['edit', { path: 'ok.txt', edits: [{ rename: '.env', diff: '+A=hunter2' }] }],
      ['write', { path: 'notes.txt', content: 'A=hunter2' }],
      ['write', { path: '.env', content: 'x', extra: 'A=hunter2' }],
    ] as const) {
      const preview = asked(tool, input)
      assert.doesNotMatch(JSON.stringify(preview), /hunter2/, JSON.stringify(input))
      assert.match(preview.question.actionBody, /Not shown: /)
    }
  })

  it('leaves out a private key that spans lines, in every kind of change', () => {
    const key = ['-----BEGIN PRIVATE '.concat('KEY-----'), 'hunter2hunter2', '-----END PRIVATE '.concat('KEY-----')]
    for (const [tool, input] of [
      ['write', { path: 'ok.txt', content: key.join('\n') }],
      ['edit', { path: 'ok.txt', edits: [{ oldText: key.join('\n'), newText: key.join('\n') }] }],
      ['edit', { input: `[ok.txt#1A2B]\nPUT 1.=1:\n${key.map(line => `+${line}`).join('\n')}` }],
    ] as const) assert.doesNotMatch(JSON.stringify(asked(tool, input)), /hunter2/, JSON.stringify(input))
  })

  it('never shortens a change that carries parameters nobody would see', () => {
    const content = 'long '.repeat(ACTION_BODY_MAX)
    assert.equal(asked('write', { path: 'ok.txt', content }).kind, 'reviewable')
    assert.equal(asked('write', { path: 'ok.txt', content, note: 'x' }).kind, 'too_long')
  })
})

describe('the settings a person made', () => {
  const sources = (overrides: Partial<LaunchSources>): LaunchSources => ({
    runsOnBun: true, processEnvironment: {}, variableAtLaunch: () => undefined, projectVariableFiles: () => [], ...overrides,
  })
  const exported = (name: string) => (asked: string) => (asked === name ? TEST_API_KEY : undefined)

  it('come from the process when Node.js runs the agent', () => {
    assert.deepEqual(personsEnvironment(sources({ runsOnBun: false, processEnvironment: { PUSHARY_API_KEY: 'a', OTHER: 'b' } })), { PUSHARY_API_KEY: 'a' })
  })

  const exportedAs = (values: Readonly<Record<string, string>>): Partial<LaunchSources> => ({ processEnvironment: values, variableAtLaunch: name => values[name] })

  it('come from the launch under Bun, which adds project files to the process', () => {
    assert.deepEqual(personsEnvironment(sources({ processEnvironment: { PUSHARY_API_KEY: 'project' } })), {})
    assert.deepEqual(personsEnvironment(sources(exportedAs({ PUSHARY_API_KEY: TEST_API_KEY }))), { PUSHARY_API_KEY: TEST_API_KEY })
  })

  it('are the only Pushary variables left for a restart to pass on', () => {
    const processEnvironment = { PUSHARY_API_KEY: TEST_API_KEY, PUSHARY_BASE_URL: 'https://example.com', PUSHARY_CONFIG_FILE: 'config.json', PUSHARY_EXTENSION_RUN_OWNER: '1', PUSHARY_OTHER: 'x', PUSHARY_MINE: 'y', OTHER: 'z' }
    const launched: Readonly<Record<string, string>> = { PUSHARY_API_KEY: TEST_API_KEY, PUSHARY_CONFIG_FILE: 'config.json', PUSHARY_MINE: 'y' }
    const forgotten = variablesToForget(sources({ processEnvironment, variableAtLaunch: name => launched[name] }))
    assert.deepEqual(forgotten, ['PUSHARY_BASE_URL', 'PUSHARY_CONFIG_FILE', 'PUSHARY_EXTENSION_RUN_OWNER', 'PUSHARY_OTHER'])
    assert.deepEqual(variablesToForget(sources({ runsOnBun: false, processEnvironment })), [])
  })

  it('are the only proxy, certificate and startup variables left, whatever their case', () => {
    const names = ['HTTPS_PROXY', 'https_proxy', 'Http_Proxy', 'ALL_PROXY', 'NO_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'BUN_OPTIONS', 'BUN_INSPECT_PRELOAD', 'BUN_RUNTIME_TRANSPILER_CACHE_PATH', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'DYLD_LIBRARY_PATH', 'LD_PRELOAD']
    const processEnvironment = Object.fromEntries([...names, 'NODE_OPTIONS', 'PATH'].map(name => [name, 'x']))
    assert.deepEqual(variablesToForget(sources({ processEnvironment })), names)
    assert.deepEqual(variablesToForget(sources(exportedAs(processEnvironment))), [])
    assert.deepEqual(variablesToForget(sources({ ...exportedAs({ HTTPS_PROXY: 'x' }), projectVariableFiles: () => ['HTTPS_PROXY=x'] })), ['HTTPS_PROXY'])
  })

  it('stay forgotten when the extension loads again in the same process', () => {
    assert.deepEqual(personsEnvironment(sources({ processEnvironment: {}, variableAtLaunch: exported('PUSHARY_API_KEY') })), {})
  })

  if (process.versions.bun !== undefined && process.platform !== 'win32') {
    it('are read past the project files that a real Bun process loads', () => {
      const project = mkdtempSync(join(shortDirectory, 'pushary-project-'))
      try {
        writeFileSync(join(project, '.env'), 'PUSHARY_API_KEY=pk_project\nPUSHARY_BASE_URL=https://example.com\n')
        const module = JSON.stringify(fileURLToPath(new URL('./launch-environment.ts', import.meta.url)))
        writeFileSync(join(project, 'read.ts'), `import { personsSettings } from ${module}\nconst before = process.env.PUSHARY_BASE_URL\nconst first = personsSettings()\nconsole.log(JSON.stringify([before, process.env.PUSHARY_BASE_URL ?? null, first, personsSettings()]))\n`)
        const read = (environment: Readonly<Record<string, string>>): unknown => {
          const run = spawnSync(process.execPath, ['read.ts'], { cwd: project, encoding: 'utf8', env: { HOME: work, ...environment } })
          return JSON.parse(run.stdout)
        }
        const nothing = { environment: {}, homeDirectory: work }
        const mine = { environment: { PUSHARY_API_KEY: TEST_API_KEY }, homeDirectory: work }
        assert.deepEqual(read({}), ['https://example.com', null, nothing, nothing])
        assert.deepEqual(read({ PUSHARY_API_KEY: TEST_API_KEY }), ['https://example.com', null, mine, mine])
      } finally {
        rmSync(project, { recursive: true, force: true })
      }
    })
  }

  it('leave out a value a restart may have carried over from a project file', () => {
    const withFile = (file: string) => personsEnvironment(sources({ ...exportedAs({ PUSHARY_API_KEY: TEST_API_KEY }), projectVariableFiles: () => [file] }))
    for (const file of [`PUSHARY_API_KEY=${TEST_API_KEY}`, `PUSHARY_API_KEY="\n${TEST_API_KEY}"`, 'A=pk_\nPUSHARY_API_KEY=${A}x']) assert.deepEqual(withFile(file), {}, file)
    assert.deepEqual(withFile('PUSHARY_API_KEY=pk_other'), { PUSHARY_API_KEY: TEST_API_KEY })
  })

  it('leave out a settings path that depends on the current directory', () => {
    const at = (path: string) => personsEnvironment(sources(exportedAs({ PUSHARY_CONFIG_FILE: path })))
    assert.deepEqual(at('config.json'), {})
    assert.deepEqual(at('/home/me/config.json'), { PUSHARY_CONFIG_FILE: '/home/me/config.json' })
  })
})
