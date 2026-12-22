import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const PLAIN_PATH = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u
const WINDOWS_DRIVE = /^[a-z]:(?=[/\\])/i
const REREAD_START = /^(?:[@*"'`[]|~(?![/\\])|\/+$)/
const REREAD_ANYWHERE = /[:\u00A0\u2000-\u200A\u202F\u205F\u3000]/
const BACKSLASH = /\\/
const WINDOWS_ALIAS = /^[/\\](?![/\\])/
const HOME_PREFIX = /^~(?=$|[/\\])/

export type RealPath = (path: string) => string

const realPathOnDisk: RealPath = path => realpathSync.native(path)

const throughLinks = (path: string, realPath: RealPath): string => {
  try {
    return realPath(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(throughLinks(parent, realPath), basename(path))
  }
}

export const isPlainPath = (path: string, platform: NodeJS.Platform = process.platform): boolean => {
  const rooted = platform === 'win32' ? path.replace(WINDOWS_DRIVE, '') : path
  return PLAIN_PATH.test(path)
    && path === path.trim()
    && !REREAD_START.test(rooted)
    && !REREAD_ANYWHERE.test(rooted)
    && !(platform === 'win32' ? WINDOWS_ALIAS : BACKSLASH).test(path)
}

export const nameOnDisk = (path: string, cwd: string): string => throughLinks(absolutePathOf(path, cwd), realPathOnDisk)

const absolutePathOf = (path: string, cwd: string, home: string = homedir()): string =>
  resolve(cwd, path.replace(/^@/, '').replace(HOME_PREFIX, () => home))

const isOnDisk = (look: (path: string) => unknown, path: string): boolean => {
  try {
    look(path)
    return true
  } catch {
    return false
  }
}

export const existsAsWritten = (path: string, cwd: string): boolean => isOnDisk(lstatSync, absolutePathOf(path, cwd))

export const linksToNothing = (path: string, cwd: string): boolean => {
  const named = absolutePathOf(path, cwd)
  return isOnDisk(lstatSync, named) && !isOnDisk(realPathOnDisk, named)
}

export const absoluteSpellingsOf = (path: string, cwd: string, home: string = homedir(), realPath: RealPath = realPathOnDisk): readonly string[] => {
  const named = absolutePathOf(path, cwd, home)
  return [...new Set([named, throughLinks(named, realPath)])]
}
