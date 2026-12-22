export const RUN_OWNER_VARIABLE = 'PUSHARY_EXTENSION_RUN_OWNER'

export type MutableEnvironment = Record<string, string | undefined>

export type IsProcessAlive = (pid: number) => boolean

const processIsAlive: IsProcessAlive = pid => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export const startedByAnotherRun = (
  ownerAtLaunch: string | undefined,
  environment: MutableEnvironment = process.env,
  ownPid: number = process.pid,
  isAlive: IsProcessAlive = processIsAlive,
): boolean => {
  const owner = Number(ownerAtLaunch)
  if (Number.isSafeInteger(owner) && owner > 0 && owner !== ownPid && isAlive(owner)) return true
  environment[RUN_OWNER_VARIABLE] = String(ownPid)
  return false
}
