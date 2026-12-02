#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import process from 'node:process'
import { main } from '../src/pulk/cli.mts'
import { resolveCliNativeBinary } from '../src/pulk/runtime/resolve-cli.mts'

const nativeBinary = resolveCliNativeBinary()
if (nativeBinary) {
  const result = spawnSync(nativeBinary, process.argv.slice(2), {
    stdio: 'inherit',
  })
  if (result.error) {
    console.error(`Pulk: ${result.error.message}`)
    process.exitCode = 1
  } else if (result.signal) {
    process.kill(process.pid, result.signal)
  } else {
    process.exitCode = result.status ?? 1
  }
} else {
  void (async () => {
    try {
      await main()
    } catch (error) {
      console.error(
        `Pulk: ${error instanceof Error ? error.message : String(error)}`,
      )
      process.exitCode = 1
    }
  })()
}
