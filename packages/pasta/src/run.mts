// Pulk utility: argument-array subprocesses; never invokes a shell.
import { spawnSync } from 'node:child_process'
import type { SpawnSyncOptionsWithStringEncoding } from 'node:child_process'

export function run(
  command: string,
  args: readonly string[] = [],
  options: Omit<SpawnSyncOptionsWithStringEncoding, 'encoding' | 'shell'> = {},
): string {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    ...options,
    shell: false,
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    throw new Error(
      `${command} failed (${result.signal || result.status}): ${result.stderr || result.stdout || ''}`,
    )
  }
  return result.stdout
}
