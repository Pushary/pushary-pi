import { readdirSync, readFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { API_KEY_VARIABLE, BASE_URL_VARIABLE, CONFIG_FILE_VARIABLE, type Environment } from './connection.js'
import { isRecord } from './json-record.js'
import { RUN_OWNER_VARIABLE } from './run-owner.js'

export interface LaunchSources {
  readonly runsOnBun: boolean
  readonly processEnvironment: Environment
  readonly variableAtLaunch: (name: string) => string | undefined
  readonly projectVariableFiles: () => readonly string[]
}

const READ_VARIABLES = [API_KEY_VARIABLE, BASE_URL_VARIABLE, CONFIG_FILE_VARIABLE, RUN_OWNER_VARIABLE] as const
const PUSHARY_PREFIX = /^PUSHARY_/i
const VARIABLES_THAT_CHOOSE_THE_SERVER_OR_LOAD_CODE: ReadonlySet<string> = new Set([
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'node_tls_reject_unauthorized',
  'node_extra_ca_certs',
  'node_use_system_ca',
  'ssl_cert_file',
  'ssl_cert_dir',
  'bun_config_verbose_fetch',
  'bun_options',
  'bun_inspect',
  'bun_inspect_connect_to',
  'bun_inspect_preload',
  'bun_runtime_transpiler_cache_path',
  'ld_preload',
  'ld_library_path',
  'ld_audit',
  'dyld_insert_libraries',
  'dyld_library_path',
])
const HOME_VARIABLE = 'HOME'
const VARIABLE_FILE = /^\.env/i
const EXPANDED_TEXT = /[$\\]/
const LINUX_LAUNCH_ENVIRONMENT = '/proc/self/environ'
const MACOS_C_LIBRARY = 'libSystem.B.dylib'
const FOREIGN_FUNCTIONS = 'bun:ffi'

const couldComeFrom = (file: string, name: string, value: string): boolean =>
  file.includes(name) && (file.includes(value.trim()) || EXPANDED_TEXT.test(file))

const isThePersons = (name: string, sources: LaunchSources, files: readonly string[]): boolean => {
  const value = sources.processEnvironment[name]
  if (value === undefined || value.trim().length === 0) return false
  if (sources.runsOnBun && sources.variableAtLaunch(name) !== value) return false
  return !files.some(file => couldComeFrom(file, name, value))
}

const filesThatMaySetVariables = (sources: LaunchSources): readonly string[] => (sources.runsOnBun ? sources.projectVariableFiles() : [])

export const personsEnvironment = (sources: LaunchSources): Environment => {
  const files = filesThatMaySetVariables(sources)
  return Object.fromEntries(READ_VARIABLES.flatMap(name => {
    const value = sources.processEnvironment[name]
    if (value === undefined || !isThePersons(name, sources, files)) return []
    return name === CONFIG_FILE_VARIABLE && !isAbsolute(value.trim()) ? [] : [[name, value]]
  }))
}

const mustBeThePersons = (name: string): boolean =>
  PUSHARY_PREFIX.test(name) || VARIABLES_THAT_CHOOSE_THE_SERVER_OR_LOAD_CODE.has(name.toLowerCase())

export const variablesToForget = (sources: LaunchSources): readonly string[] => {
  if (!sources.runsOnBun) return []
  const files = filesThatMaySetVariables(sources)
  const accepted = personsEnvironment(sources)
  const isRead = (name: string): boolean => READ_VARIABLES.some(read => read === name)
  return Object.keys(sources.processEnvironment)
    .filter(mustBeThePersons)
    .filter(name => (isRead(name) ? accepted[name] === undefined : !isThePersons(name, sources, files)))
}

const textOr = (fallback: string, read: () => string): string => {
  try {
    return read()
  } catch {
    return fallback
  }
}

const projectVariableFilesIn = (directory: string): readonly string[] => {
  try {
    return readdirSync(directory)
      .filter(name => VARIABLE_FILE.test(name))
      .map(name => textOr('', () => readFileSync(join(directory, name), 'utf8')))
  } catch {
    return []
  }
}

const linuxLaunchVariable = (name: string): string | undefined =>
  textOr('', () => readFileSync(LINUX_LAUNCH_ENVIRONMENT, 'utf8'))
    .split('\0')
    .find(entry => entry.startsWith(`${name}=`))
    ?.slice(name.length + 1)

const macosLaunchVariable = (name: string): string | undefined => {
  try {
    const foreign: unknown = process.getBuiltinModule(FOREIGN_FUNCTIONS)
    if (!isRecord(foreign) || typeof foreign.dlopen !== 'function') return undefined
    const library: unknown = foreign.dlopen(MACOS_C_LIBRARY, { getenv: { args: ['cstring'], returns: 'cstring' } })
    if (!isRecord(library) || !isRecord(library.symbols) || typeof library.symbols.getenv !== 'function') return undefined
    const value: unknown = library.symbols.getenv(Buffer.from(`${name}\0`))
    return value === null || value === undefined ? undefined : String(value)
  } catch {
    return undefined
  }
}

const launchVariableOn = (platform: NodeJS.Platform): ((name: string) => string | undefined) => {
  if (platform === 'linux') return linuxLaunchVariable
  return platform === 'darwin' ? macosLaunchVariable : () => undefined
}

const homeOfTheAccount = (): string => textOr(homedir(), () => userInfo().homedir)

export interface PersonsSettings {
  readonly environment: Environment
  readonly homeDirectory: string
}

export const personsSettings = (): PersonsSettings => {
  const runsOnBun = process.versions.bun !== undefined
  const variableAtLaunch = launchVariableOn(process.platform)
  const sources: LaunchSources = {
    runsOnBun,
    processEnvironment: process.env,
    variableAtLaunch,
    projectVariableFiles: () => projectVariableFilesIn(process.cwd()),
  }
  const environment = personsEnvironment(sources)
  for (const name of variablesToForget(sources)) delete process.env[name]
  const homeDirectory = runsOnBun && process.platform !== 'win32' ? variableAtLaunch(HOME_VARIABLE) ?? homeOfTheAccount() : homedir()
  return { environment, homeDirectory }
}
