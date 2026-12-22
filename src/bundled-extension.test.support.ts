import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

export interface BundledExtension {
  readonly path: string
  readonly remove: () => Promise<void>
}

export const bundleExtension = async (): Promise<BundledExtension> => {
  const directory = await mkdtemp(join(tmpdir(), 'pushary-extension-'))
  const path = join(directory, 'pushary.js')
  const prebuilt = process.env.PUSHARY_TEST_EXTENSION_FILE
  if (prebuilt) await copyFile(prebuilt, path)
  else await build({ entryPoints: [fileURLToPath(new URL('./index.ts', import.meta.url))], outfile: path, bundle: true, format: 'esm', platform: 'node', target: 'node20', logLevel: 'silent' })
  return { path, remove: () => rm(directory, { recursive: true, force: true }) }
}
