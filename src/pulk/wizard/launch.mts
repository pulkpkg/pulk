import { spawnSync } from 'node:child_process'
import { join, basename } from 'node:path'
import { SOURCE } from '../catalog.mts'
import { resolveRuntimeSetupExecutable } from '../runtime/target.mts'
export function launchSetup(current: string[], spawn = spawnSync) {
  const entry = setupEntry(SOURCE)
  const result = spawn(
    resolveRuntimeSetupExecutable(),
    ['--experimental-ffi', entry, JSON.stringify(current)],
    {
      stdio: ['inherit', 'inherit', 'inherit', 'pipe'],
      encoding: 'utf8',
    },
  )
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    throw new Error(
      'Visual setup failed. Run again with PULK_PLAIN=1 for text prompts.',
    )
  }
  return JSON.parse(result.output[3] || 'null')
}

export function setupEntry(source: string) {
  return basename(source) === 'dist'
    ? join(source, 'bin/pulk-setup.cjs')
    : join(source, 'src/pulk/wizard/entry.mts')
}
