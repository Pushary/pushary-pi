import { readEditText, type ChangedFile, type FileChangeKind } from './edit-text.js'
import type { ToolCallEvent } from './host-api.js'
import { isRecord } from './json-record.js'

type Parameters = Readonly<Record<string, unknown>>

export type ChangedText =
  | { readonly kind: 'whole'; readonly text: string }
  | { readonly kind: 'replaced'; readonly before: string; readonly after: string; readonly everyMatch: boolean }

export interface FileChange {
  readonly files: readonly ChangedFile[]
  readonly namesEveryFile: boolean
  readonly texts: readonly ChangedText[]
  readonly shownParameters: readonly string[]
  readonly otherParameters: Parameters
}

const WRITE_TOOL = 'write'
const EDIT_TOOL = 'edit'
const PATH_PARAMETERS: ReadonlySet<string> = new Set(['path', 'paths'])
const REPLACEMENT_NAMES = [['old_string', 'new_string'], ['oldText', 'newText']] as const
const REPLACE_ALL = 'replace_all'
const EDIT_TEXT_NAMES = ['input', '_input'] as const
const OPERATIONS: Readonly<Record<string, FileChangeKind>> = { create: 'create', update: 'update', delete: 'delete' }

interface ReadPart {
  readonly texts: readonly ChangedText[]
  readonly names: readonly string[]
}

const NOTHING_READ: ReadPart = { texts: [], names: [] }

const without = (parameters: Parameters, names: ReadonlySet<string>): Parameters =>
  Object.fromEntries(Object.entries(parameters).filter(([name]) => !names.has(name)))

const textsIn = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []

const pathsBeside = (input: Parameters): readonly string[] =>
  [...new Set([...(typeof input.path === 'string' ? [input.path] : []), ...textsIn(input.paths)])]

const replacementIn = (parameters: Parameters): ReadPart => {
  for (const [beforeName, afterName] of REPLACEMENT_NAMES) {
    const before = parameters[beforeName]
    const after = parameters[afterName]
    if (typeof before !== 'string' || typeof after !== 'string') continue
    const everyMatch = parameters[REPLACE_ALL]
    return {
      texts: [{ kind: 'replaced', before, after, everyMatch: everyMatch === true }],
      names: [beforeName, afterName, ...(typeof everyMatch === 'boolean' ? [REPLACE_ALL] : [])],
    }
  }
  return NOTHING_READ
}

interface ReadEntry {
  readonly file: ChangedFile
  readonly texts: readonly ChangedText[]
  readonly whole: boolean
}

const readEntry = (path: string, entry: unknown): ReadEntry => {
  const unread: ReadEntry = { file: { path, kind: 'update' }, texts: [{ kind: 'whole', text: JSON.stringify(entry) ?? '' }], whole: false }
  if (!isRecord(entry)) return unread
  const replacement = replacementIn(entry)
  if (replacement.names.length > 0) {
    const leftOver = Object.keys(without(entry, new Set(replacement.names)))
    return leftOver.length === 0 ? { file: { path, kind: 'update' }, texts: replacement.texts, whole: true } : unread
  }
  const { op = 'update', rename, diff, ...others } = entry
  const kind = typeof op === 'string' ? OPERATIONS[op] : undefined
  const renamed = typeof rename === 'string'
  if (kind === undefined || Object.keys(others).length > 0 || (rename !== undefined && !renamed) || (diff !== undefined && typeof diff !== 'string')) {
    return renamed ? { ...unread, file: { path, kind: 'move', destination: rename } } : unread
  }
  return {
    file: renamed ? { path, kind: 'move', destination: rename } : { path, kind },
    texts: typeof diff === 'string' ? [{ kind: 'whole', text: diff }] : [],
    whole: true,
  }
}

const updated = (path: string): ChangedFile => ({ path, kind: 'update' })

const writtenFile = (input: Parameters): FileChange => {
  const files = pathsBeside(input).map(updated)
  const { content } = input
  return {
    files,
    namesEveryFile: typeof input.path === 'string' && files.length === 1,
    texts: typeof content === 'string' ? [{ kind: 'whole', text: content }] : [],
    shownParameters: typeof content === 'string' ? ['content'] : [],
    otherParameters: without(input, new Set([...PATH_PARAMETERS, ...(typeof content === 'string' ? ['content'] : [])])),
  }
}

const uniqueFiles = (files: readonly ChangedFile[]): readonly ChangedFile[] =>
  [...new Map(files.map(file => [JSON.stringify([file.path, file.kind, file.destination]), file])).values()]

const editedByText = (input: Parameters, name: string, text: string): FileChange => {
  const read = readEditText(text)
  const beside = pathsBeside(input)
  const unnamed = beside.filter(path => !read.files.some(file => file.path === path))
  return {
    files: uniqueFiles([...read.files, ...unnamed.map(updated)]),
    namesEveryFile: read.readsWhole && unnamed.length === 0,
    texts: [{ kind: 'whole', text }],
    shownParameters: [name],
    otherParameters: without(input, new Set([...PATH_PARAMETERS, name])),
  }
}

const editedByParameters = (input: Parameters): FileChange => {
  const beside = pathsBeside(input)
  const { path, edits } = input
  const entries = typeof path === 'string' && Array.isArray(edits) && edits.length > 0 ? edits.map(entry => readEntry(path, entry)) : []
  const replacement = replacementIn(input)
  const names = [...replacement.names, ...(entries.length > 0 ? ['edits'] : [])]
  return {
    files: uniqueFiles([...entries.map(entry => entry.file), ...(entries.length === 0 ? beside : beside.filter(other => other !== path)).map(updated)]),
    namesEveryFile: typeof path === 'string' && beside.length === 1 && entries.every(entry => entry.whole) && (entries.length > 0) !== (replacement.names.length > 0),
    texts: [...replacement.texts, ...entries.flatMap(entry => entry.texts)],
    shownParameters: names,
    otherParameters: without(input, new Set([...PATH_PARAMETERS, ...names])),
  }
}

const editedFiles = (input: Parameters): FileChange => {
  const name = EDIT_TEXT_NAMES.find(candidate => typeof input[candidate] === 'string')
  const text = name === undefined ? undefined : input[name]
  return name !== undefined && typeof text === 'string' ? editedByText(input, name, text) : editedByParameters(input)
}

export const fileChangeOf = (event: ToolCallEvent): FileChange | null => {
  if (event.toolName === WRITE_TOOL) return writtenFile(event.input)
  return event.toolName === EDIT_TOOL ? editedFiles(event.input) : null
}

export const pathsIn = (change: FileChange): readonly string[] =>
  [...new Set(change.files.flatMap(file => (file.destination === undefined ? [file.path] : [file.path, file.destination])))]
