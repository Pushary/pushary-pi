import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ExtensionEnvironment } from './approval-gate.js'
import { processConnectionSources, readPusharyConnection } from './connection.js'
import { registerPushary } from './extension.js'
import { RUN_OWNER_VARIABLE } from './run-owner.js'
import type { ExtensionHost } from './host-api.js'
import { personsSettings, type PersonsSettings } from './launch-environment.js'

const sleepUnlessAborted = async (ms: number, signal: AbortSignal | undefined): Promise<void> => {
  try {
    await delay(ms, undefined, signal === undefined ? undefined : { signal })
  } catch {
    return
  }
}

const WITHOUT_PRINTING_THE_KEY = { verbose: false } as const

const processEnvironment = (settings: PersonsSettings): ExtensionEnvironment => ({
  readConnection: () => readPusharyConnection({ ...processConnectionSources(), ...settings }),
  fetcher: (input, init) => fetch(input, { ...init, ...WITHOUT_PRINTING_THE_KEY }),
  clock: { monotonicMs: () => performance.now(), wallMs: () => Date.now(), sleep: sleepUnlessAborted },
  newRequestId: randomUUID,
  ownerAtLaunch: settings.environment[RUN_OWNER_VARIABLE],
})

const pusharyExtension = (host: ExtensionHost): void => registerPushary(host, processEnvironment(personsSettings()))

export default pusharyExtension
