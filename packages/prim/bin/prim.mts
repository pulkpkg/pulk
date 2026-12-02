#!/usr/bin/env node
import { runCli } from '../src/cli.mts'

void (async () => {
  try {
    await runCli(process.argv.slice(2))
  } catch (error) {
    console.error(
      'Pulk primordials: ' +
        (error instanceof Error ? error.message : String(error)),
    )
    process.exitCode = 1
  }
})()
