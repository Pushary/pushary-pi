import type { ChangedFile, FileChangeKind } from './edit-text.js'
import type { ExtensionAgentProfile } from './extension-agents.js'
import { fileChangeOf, pathsIn, type FileChange } from './file-change.js'
import type { ToolCallEvent } from './host-api.js'
import { redactSecretsDeep } from './redaction.js'
import { withHiddenCharactersShown } from './visible-text.js'
import { absoluteSpellingsOf, existsAsWritten, isPlainPath, linksToNothing } from './written-paths.js'

export const TOOL_INPUT_MAX_CHARACTERS = 32_000
export const RULED_PATHS_MAX = 100

export interface RuledCall {
  readonly toolName: string
  readonly toolInputs: readonly Readonly<Record<string, string>>[]
  readonly showsAllThatRuns: boolean
}

const COMMAND_PARAMETER = 'command'
const COMMAND_PARAMETERS_THAT_KEEP_THE_COMMAND: ReadonlySet<string> = new Set([COMMAND_PARAMETER, 'timeout', 'pty', 'notify'])
const RULED_FILE_KINDS: ReadonlySet<FileChangeKind> = new Set(['update', 'create'])

const withoutSecrets = (text: string): string => withHiddenCharactersShown(redactSecretsDeep(text))

const judgedByNameAlone = (toolName: string, showsAllThatRuns: boolean): RuledCall => ({ toolName, toolInputs: [{}], showsAllThatRuns })

const commandCall = (event: ToolCallEvent): RuledCall => {
  const command = event.input[COMMAND_PARAMETER]
  if (typeof command !== 'string' || command.length === 0 || command.length > TOOL_INPUT_MAX_CHARACTERS) return judgedByNameAlone(event.toolName, false)
  const shown = withoutSecrets(command)
  const keepsTheCommand = Object.keys(event.input).every(name => COMMAND_PARAMETERS_THAT_KEEP_THE_COMMAND.has(name))
  return { toolName: event.toolName, toolInputs: [{ command: shown }], showsAllThatRuns: shown === command && keepsTheCommand }
}

const isWhereItSays = (file: ChangedFile, event: ToolCallEvent, cwd: string): boolean =>
  !linksToNothing(file.path, cwd) && (event.toolName === 'write' || file.kind === 'create' || existsAsWritten(file.path, cwd))

const ruleMayCover = (change: FileChange, event: ToolCallEvent, cwd: string): boolean =>
  change.namesEveryFile
  && Object.keys(change.otherParameters).length === 0
  && change.texts.length > 0
  && change.files.every(file => RULED_FILE_KINDS.has(file.kind) && isPlainPath(file.path) && isWhereItSays(file, event, cwd))

const fileCall = (event: ToolCallEvent, change: FileChange, cwd: string): RuledCall => {
  const named = pathsIn(change)
  const paths = [...new Set(named.flatMap(path => absoluteSpellingsOf(path, cwd)))]
  const judged = paths.length === 0 ? [cwd] : paths.slice(0, RULED_PATHS_MAX)
  return {
    toolName: event.toolName,
    toolInputs: judged.map(path => ({ path: withoutSecrets(path) })),
    showsAllThatRuns: ruleMayCover(change, event, cwd) && judged.length === paths.length && judged.every(path => withoutSecrets(path) === path),
  }
}

export const ruledCallOf = (profile: ExtensionAgentProfile, event: ToolCallEvent, cwd: string): RuledCall => {
  const canonical = profile.canonicalToolNames[event.toolName]
  if (canonical === undefined) return judgedByNameAlone(event.toolName, true)
  if (canonical === 'Bash') return commandCall(event)
  const change = fileChangeOf(event)
  return change === null ? judgedByNameAlone(event.toolName, false) : fileCall(event, change, cwd)
}
