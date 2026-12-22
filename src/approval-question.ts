import type { ChangedFile } from './edit-text.js'
import type { ExtensionAgentProfile } from './extension-agents.js'
import { fileChangeOf, pathsIn, type ChangedText, type FileChange } from './file-change.js'
import type { ToolCallEvent } from './host-api.js'
import { serializedWithCredentialsRedacted } from './parameter-redaction.js'
import { redactSecretsDeep, redactSecretsForDisplay } from './redaction.js'
import { withHiddenCharactersShown } from './visible-text.js'
import { isPlainPath, nameOnDisk } from './written-paths.js'

export const QUESTION_SUMMARY_MAX = 160
export const CONTEXT_MAX = 500
export const ACTION_MAX = 500
export const ACTION_BODY_MAX = 4_000
export const TOOL_TARGET_MAX = 80
export const TOOL_NAME_MAX = 100

export interface ApprovalQuestion {
  readonly question: string
  readonly context: string
  readonly toolName: string
  readonly toolTarget: string | undefined
  readonly action: string
  readonly actionBody: string
}

export type ApprovalPreview =
  | { readonly kind: 'reviewable'; readonly question: ApprovalQuestion; readonly fullBody: string }
  | { readonly kind: 'too_long'; readonly question: ApprovalQuestion; readonly fullBody: string; readonly length: number }

interface CallDescription {
  readonly asked: string
  readonly action: string
  readonly body: string
  readonly saysEverything: boolean
  readonly target: string | undefined
  readonly mayBeShortened: boolean
}

const ELLIPSIS = '…'
const TARGET_WORDS = 2
const FILE_LIST_MAX = 2_000
const EDIT_TEXT_PARAMETERS: ReadonlySet<string> = new Set(['input', '_input'])
const COMMAND_PARAMETER_BY_TOOL: Readonly<Record<string, string>> = { bash: 'command', powershell: 'command', eval: 'code' }
const FILES_NOT_NAMED = 'files Pushary cannot name for certain'
const SECRET_FILE = /(^|[/\\])(\.env(\.[^/\\]*)?|[^/\\]*\.env|\.netrc|\.npmrc|\.pypirc|id_[a-z0-9]+|credentials|auth\.json|[^/\\]*\.(pem|key|p12|pfx))$/i
const SECRETS_LEFT_OUT = 'The contents are not shown here because this file can hold secrets.'
const UNREAD_LEFT_OUT = 'Pushary cannot tell every file this call changes, so the contents are not shown here. Approve only if you know what it changes.'

const collapsed = (text: string): string => text.split(/\s+/).filter(Boolean).join(' ')

export const truncated = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max - ELLIPSIS.length)}${ELLIPSIS}`

const characterCount = (length: number): string => length.toLocaleString('en-US')

const displayed = (text: string): string => redactSecretsForDisplay(withHiddenCharactersShown(text))

const wholeText = (text: string): string => redactSecretsDeep(withHiddenCharactersShown(text))

const parametersText = (parameters: Readonly<Record<string, unknown>>): string =>
  wholeText(serializedWithCredentialsRedacted(parameters))

const without = (input: Readonly<Record<string, unknown>>, names: ReadonlySet<string>): Readonly<Record<string, unknown>> =>
  Object.fromEntries(Object.entries(input).filter(([name]) => !names.has(name)))

const otherParametersText = (parameters: Readonly<Record<string, unknown>>): readonly string[] =>
  Object.keys(parameters).length === 0 ? [] : [`Other parameters: ${parametersText(parameters)}`]

const commandOf = (event: ToolCallEvent): { readonly name: string; readonly text: string } | null => {
  const name = COMMAND_PARAMETER_BY_TOOL[event.toolName]
  const text = name === undefined ? undefined : event.input[name]
  return name !== undefined && typeof text === 'string' && text.trim().length > 0 ? { name, text } : null
}

const describedCommand = (event: ToolCallEvent, name: string, command: string): CallDescription => {
  const others = otherParametersText(without(event.input, new Set([name])))
  const line = collapsed(displayed(command))
  return {
    asked: `run \`${truncated(line, QUESTION_SUMMARY_MAX)}\``,
    action: line,
    body: [wholeText(command), ...others].join('\n\n'),
    saysEverything: others.length === 0,
    target: truncated(line.split(' ').slice(0, TARGET_WORDS).join(' '), TOOL_TARGET_MAX),
    mayBeShortened: false,
  }
}

export const mayHoldSecrets = (path: string, cwd: string): boolean =>
  !isPlainPath(path) || SECRET_FILE.test(path) || SECRET_FILE.test(nameOnDisk(path, cwd))

const marked = (mark: string, text: string): string => wholeText(text).split('\n').map(line => `${mark} ${line}`).join('\n')

const changedText = (change: ChangedText): string => {
  if (change.kind === 'whole') return wholeText(change.text)
  const replaced = `${marked('-', change.before)}\n${marked('+', change.after)}`
  return change.everyMatch ? `Every match is replaced:\n${replaced}` : replaced
}

const nameOf = (path: string): string => collapsed(displayed(path))

const fileLine = (file: ChangedFile, quote: string): string => {
  const name = `${quote}${nameOf(file.path)}${quote}`
  if (file.kind === 'delete') return `${name} (deletes the file)`
  if (file.kind === 'move') return `${name} (moves it to ${quote}${nameOf(file.destination ?? '')}${quote})`
  return file.kind === 'create' ? `${name} (creates the file)` : name
}

const notShown = (reason: string, change: FileChange): string => {
  const names = [...change.shownParameters, ...Object.keys(change.otherParameters)].map(displayed)
  return names.length === 0 ? reason : `${reason} Not shown: ${names.join(', ')}.`
}

const contentsOf = (change: FileChange, cwd: string): readonly string[] => {
  if (!change.namesEveryFile && change.shownParameters.some(name => EDIT_TEXT_PARAMETERS.has(name))) return [notShown(UNREAD_LEFT_OUT, change)]
  if (change.files.length === 0) return [notShown(UNREAD_LEFT_OUT, change)]
  if (pathsIn(change).some(path => mayHoldSecrets(path, cwd))) return [notShown(SECRETS_LEFT_OUT, change)]
  return [...otherParametersText(change.otherParameters), ...change.texts.map(changedText)]
}

const describedFileChange = (event: ToolCallEvent, change: FileChange, cwd: string): CallDescription => {
  const unnamed = change.namesEveryFile ? [] : [FILES_NOT_NAMED]
  const summary = (quote: string): string => [...change.files.map(file => fileLine(file, quote)), ...unnamed].join(', ')
  const list = [...change.files.map(file => fileLine(file, '')), ...unnamed].join('\n')
  return {
    asked: `${event.toolName} ${truncated(summary('`'), QUESTION_SUMMARY_MAX)}`,
    action: `${event.toolName} ${summary('')}`,
    body: [list, ...contentsOf(change, cwd)].join('\n\n'),
    saysEverything: Object.keys(change.otherParameters).length === 0,
    target: undefined,
    mayBeShortened: change.namesEveryFile && Object.keys(change.otherParameters).length === 0 && list.length <= FILE_LIST_MAX,
  }
}

const describedParameters = (event: ToolCallEvent): CallDescription => {
  const text = parametersText(event.input)
  return {
    asked: `use ${displayed(event.toolName)}: \`${truncated(collapsed(text), QUESTION_SUMMARY_MAX)}\``,
    action: `${displayed(event.toolName)} ${collapsed(text)}`,
    body: text,
    saysEverything: true,
    target: undefined,
    mayBeShortened: false,
  }
}

const describedCall = (event: ToolCallEvent, cwd: string): CallDescription => {
  const command = commandOf(event)
  if (command !== null) return describedCommand(event, command.name, command.text)
  const change = fileChangeOf(event)
  return change === null ? describedParameters(event) : describedFileChange(event, change, cwd)
}

const shortenedBody = (body: string): string => {
  const note = `\n\nShortened: the whole change is ${characterCount(body.length)} characters.`
  return `${body.slice(0, ACTION_BODY_MAX - note.length)}${note}`
}

export const approvalPreviewFor = (profile: ExtensionAgentProfile, event: ToolCallEvent, cwd: string): ApprovalPreview => {
  const description = describedCall(event, cwd)
  const tooLong = description.body.length > ACTION_BODY_MAX
  const readIt = tooLong || !description.saysEverything || description.asked.includes(ELLIPSIS) ? ' Read the full request before you answer.' : ''
  const question: ApprovalQuestion = {
    question: `Allow ${profile.label} to ${description.asked}?${readIt}`,
    context: truncated(displayed(`Working directory: ${cwd}`), CONTEXT_MAX),
    toolName: truncated(displayed(event.toolName), TOOL_NAME_MAX),
    toolTarget: description.target === '' ? undefined : description.target,
    action: truncated(description.action, ACTION_MAX),
    actionBody: tooLong ? shortenedBody(description.body) : description.body,
  }
  return tooLong && !description.mayBeShortened
    ? { kind: 'too_long', question, fullBody: description.body, length: description.body.length }
    : { kind: 'reviewable', question, fullBody: description.body }
}
