import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { ACTION_BODY_MAX, approvalPreviewFor } from './approval-question.js'
import { EXTENSION_AGENTS } from './extension-agents.js'
import type { ToolCallEvent } from './host-api.js'
import { handlerBudgetMsOf, profileOf } from './host.js'
import { RUN_OWNER_VARIABLE, startedByAnotherRun, type MutableEnvironment } from './run-owner.js'
import { absoluteSpellingsOf } from './written-paths.js'

const call = (toolName: string, input: Readonly<Record<string, unknown>>): ToolCallEvent => ({ toolName, toolCallId: 'c', input })
const PI = EXTENSION_AGENTS.pi
const OMP = EXTENSION_AGENTS.omp

describe('the question', () => {
  it('shows the whole command and marks one that is too long to read', () => {
    const short = approvalPreviewFor(PI, call('bash', { command: 'rm -rf build' }), '/w')
    assert.equal(short.kind, 'reviewable')
    assert.equal(short.question.question, 'Allow Pi to run `rm -rf build`?')
    assert.equal(approvalPreviewFor(PI, call('bash', { command: `echo ${'x '.repeat(ACTION_BODY_MAX)}` }), '/w').kind, 'too_long')
  })

  it('shows what an edit removes and adds', () => {
    const { question } = approvalPreviewFor(PI, call('edit', { path: 'a.ts', edits: [{ oldText: 'one', newText: 'two' }] }), '/w')
    assert.match(question.actionBody, /- one\n\+ two/)
  })

  it('leaves out the contents of a file that can hold secrets', () => {
    for (const path of ['.env', 'deploy/prod.env', '~/.npmrc', 'keys/server.pem', '.env ', 'file:///w/.env']) {
      const { question } = approvalPreviewFor(PI, call('write', { path, content: 'TOKEN=hunter2hunter2' }), '/w')
      assert.doesNotMatch(JSON.stringify(question), /hunter2/, path)
    }
  })

  it('shows hidden characters and the parameters beside a command', () => {
    const { question } = approvalPreviewFor(OMP, call('bash', { command: 'ls \u202Ex', env: { A: '1' } }), '/w')
    assert.match(question.actionBody, /\\u\{202E\}/)
    assert.match(question.actionBody, /Other parameters: .*"A"/)
  })
})

describe('the host', () => {
  const omp = (settings: unknown) => ({ on: () => undefined, pi: { settings } })

  it('is oh-my-pi only when it hands over its own module', () => {
    assert.equal(profileOf({ on: () => undefined }).id, 'pi')
    assert.equal(profileOf(omp({})).id, 'omp')
  })

  it('reads the time oh-my-pi gives a handler, and falls back to its default', () => {
    const configured = { getProjectSettings: () => ({}), getGlobalSettings: () => ({ extensionHandlers: { toolCallTimeoutMs: 600_000 } }) }
    assert.equal(handlerBudgetMsOf(omp(configured), OMP), 600_000)
    const failing = { getProjectSettings: () => { throw new Error('not ready') }, getGlobalSettings: () => ({ extensionHandlers: { toolCallTimeoutMs: 'long' } }) }
    assert.equal(handlerBudgetMsOf(omp(failing), OMP), 30_000)
    assert.equal(handlerBudgetMsOf({ on: () => undefined }, PI), null)
  })
})

describe('a run started by another run', () => {
  it('is recognised while the first one is alive', () => {
    const environment: MutableEnvironment = {}
    assert.equal(startedByAnotherRun(environment[RUN_OWNER_VARIABLE], environment, 10, () => true), false)
    assert.equal(environment[RUN_OWNER_VARIABLE], '10')
    assert.equal(startedByAnotherRun(environment[RUN_OWNER_VARIABLE], environment, 10, () => true), false)
    assert.equal(startedByAnotherRun(environment[RUN_OWNER_VARIABLE], environment, 11, () => true), true)
    assert.equal(startedByAnotherRun(environment[RUN_OWNER_VARIABLE], environment, 12, () => false), false)
  })
})

describe('the paths a rule judges', () => {
  it('include where a link leads', () => {
    const realPath = (path: string): string => {
      if (path === '/w/link') return '/home/me/.pi'
      throw new Error('missing')
    }
    assert.deepEqual(absoluteSpellingsOf('link/x', '/w', '/home/me', path => (path === '/' ? '/' : realPath(path))), ['/w/link/x', '/home/me/.pi/x'])
    assert.deepEqual(absoluteSpellingsOf('~/a', '/w', '/home/me', () => { throw new Error('missing') }), ['/home/me/a'])
  })
})
