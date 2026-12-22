export type FileChangeKind = 'update' | 'create' | 'delete' | 'move'

export interface ChangedFile {
  readonly path: string
  readonly kind: FileChangeKind
  readonly destination?: string
}

export interface EditText {
  readonly files: readonly ChangedFile[]
  readonly readsWhole: boolean
}

type LineReading =
  | { readonly kind: 'file'; readonly file: ChangedFile }
  | { readonly kind: 'move'; readonly destination: string }
  | { readonly kind: 'delete' }
  | { readonly kind: 'text' }
  | { readonly kind: 'end' }
  | { readonly kind: 'unreadable'; readonly path?: string }

type LineReader = (line: string) => LineReading

const BEGIN_PATCH = '*** Begin Patch'
const END_PATCH = '*** End Patch'
const END_OF_FILE = '*** End of File'
const TEXT: LineReading = { kind: 'text' }
const UNREADABLE: LineReading = { kind: 'unreadable' }

const LINE_EDIT_HEADER = /^\[([^[\]#]+)#[0-9A-Fa-f]{4}\]$/
const LOOSE_LINE_EDIT_HEADER = /^\s*\[+([^\]#]+)/
const LINE_EDIT_OPERATION = /^(?:PUT|CUT) /
const LINE_EDIT_MOVE = /^MV (\S.*)$/
const LINE_EDIT_DELETE = 'REM'
const OPEN_FILE = '@@:open'
const PATCH_FILE = /^\*\*\* (Add|Update|Delete) File: (\S.*)$/
const LOOSE_PATCH_FILE = /^\s*\*\*\*[^:]*:\s*(\S.*)$/
const PATCH_MOVE = /^\*\*\* Move to: (\S.*)$/
const DESCRIBED_FILE = /^# +(\S.*?)\s*$/
const CODE_FENCE = /^\s*```/

const PATCH_KINDS: Readonly<Record<string, FileChangeKind>> = { Add: 'create', Update: 'update', Delete: 'delete' }

const update = (path: string): LineReading => ({ kind: 'file', file: { path, kind: 'update' } })

const readLineEdit: LineReader = line => {
  const header = LINE_EDIT_HEADER.exec(line)?.[1]
  if (header !== undefined) return update(header)
  if (line.trim().length === 0 || line.startsWith('+') || LINE_EDIT_OPERATION.test(line)) return TEXT
  if (line === LINE_EDIT_DELETE) return { kind: 'delete' }
  if (line === END_PATCH) return { kind: 'end' }
  const destination = LINE_EDIT_MOVE.exec(line)?.[1]
  if (destination !== undefined) return { kind: 'move', destination }
  const path = LOOSE_LINE_EDIT_HEADER.exec(line)?.[1]
  return path === undefined ? UNREADABLE : { kind: 'unreadable', path }
}

const jsonText = (text: string): string | undefined => {
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'string' && value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

const readOpenedFile: LineReader = line => {
  if (!line.startsWith(OPEN_FILE)) return TEXT
  const rest = line.slice(OPEN_FILE.length)
  const named = rest.trim()
  if (!rest.startsWith(' ') && named.length > 0) return TEXT
  const path = named.startsWith('"') ? jsonText(named) : named
  return path === undefined || path.length === 0 ? UNREADABLE : update(path)
}

const readPatch: LineReader = line => {
  const file = PATCH_FILE.exec(line)
  const kind = PATCH_KINDS[file?.[1] ?? '']
  if (file?.[2] !== undefined && kind !== undefined) return { kind: 'file', file: { path: file[2], kind } }
  const destination = PATCH_MOVE.exec(line)?.[1]
  if (destination !== undefined) return { kind: 'move', destination }
  if (line.trimEnd() === END_PATCH) return { kind: 'end' }
  if (!line.trimStart().startsWith('***') || line === END_OF_FILE) return TEXT
  const path = LOOSE_PATCH_FILE.exec(line)?.[1]
  return path === undefined ? UNREADABLE : { kind: 'unreadable', path }
}

const describedFileReader = (): LineReader => {
  let insideCode = false
  return line => {
    const path = insideCode ? undefined : DESCRIBED_FILE.exec(line)?.[1]
    if (path !== undefined) return update(path)
    if (CODE_FENCE.test(line)) insideCode = !insideCode
    return TEXT
  }
}

const readerFor = (firstLine: string): LineReader | null => {
  if (firstLine.startsWith('[')) return readLineEdit
  if (firstLine.startsWith(OPEN_FILE)) return readOpenedFile
  if (firstLine.startsWith('***')) return readPatch
  return DESCRIBED_FILE.test(firstLine) ? describedFileReader() : null
}

const looselyNamed = (lines: readonly string[]): readonly ChangedFile[] =>
  lines.flatMap(line => [readLineEdit(line), readOpenedFile(line), readPatch(line)].flatMap(reading => {
    if (reading.kind === 'file') return [reading.file]
    return reading.kind === 'unreadable' && reading.path !== undefined ? [{ path: reading.path, kind: 'update' as const }] : []
  }))

const withLast = (files: readonly ChangedFile[], change: (file: ChangedFile) => ChangedFile): readonly ChangedFile[] | null => {
  const last = files.at(-1)
  return last === undefined ? null : [...files.slice(0, -1), change(last)]
}

const changedBy = (reading: LineReading, files: readonly ChangedFile[]): readonly ChangedFile[] | null => {
  switch (reading.kind) {
    case 'text':
    case 'end':
      return files
    case 'file':
      return [...files, reading.file]
    case 'delete':
      return withLast(files, file => ({ ...file, kind: 'delete' }))
    case 'move':
      return withLast(files, file => ({ path: file.path, kind: 'move', destination: reading.destination }))
    case 'unreadable':
      return null
  }
}

export const readEditText = (text: string): EditText => {
  const lines = text.split('\n').map(line => line.replace(/\r$/, ''))
  const written = lines.filter(line => line.trim().length > 0)
  const body = written[0] === BEGIN_PATCH ? written.slice(1) : written
  const read = readerFor(body[0] ?? '')
  const unread: EditText = { files: looselyNamed(lines), readsWhole: false }
  if (read === null) return unread
  let files: readonly ChangedFile[] = []
  for (const [index, line] of body.entries()) {
    const reading = read(line)
    if (reading.kind === 'end' && index !== body.length - 1) return unread
    const next = changedBy(reading, files)
    if (next === null) return unread
    files = next
  }
  return files.length === 0 ? unread : { files, readsWhole: true }
}
