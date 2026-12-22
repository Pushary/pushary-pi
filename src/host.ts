import { EXTENSION_AGENTS, type ExtensionAgentProfile } from './extension-agents.js'
import type { ExtensionHost } from './host-api.js'
import { isRecord } from './json-record.js'

export const profileOf = (host: ExtensionHost): ExtensionAgentProfile =>
  isRecord(host.pi) ? EXTENSION_AGENTS.omp : EXTENSION_AGENTS.pi

const valueAt = (layer: unknown, dottedName: string): unknown =>
  dottedName.split('.').reduce<unknown>((value, name) => (isRecord(value) ? value[name] : undefined), layer)

const settingsLayer = (settings: Readonly<Record<string, unknown>>, reader: string): unknown => {
  const read = settings[reader]
  try {
    return typeof read === 'function' ? read.call(settings) : undefined
  } catch {
    return undefined
  }
}

const configuredValue = (host: ExtensionHost, dottedName: string): unknown => {
  const settings = isRecord(host.pi) ? host.pi.settings : undefined
  if (!isRecord(settings)) return undefined
  return valueAt(settingsLayer(settings, 'getProjectSettings'), dottedName) ?? valueAt(settingsLayer(settings, 'getGlobalSettings'), dottedName)
}

export const handlerBudgetMsOf = (host: ExtensionHost, profile: ExtensionAgentProfile): number | null => {
  if (profile.handlerBudgetMs === null || profile.handlerBudgetSetting === null) return null
  const configured = configuredValue(host, profile.handlerBudgetSetting)
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0 ? configured : profile.handlerBudgetMs
}
