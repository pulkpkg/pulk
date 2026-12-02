#!/usr/bin/env node
import { main } from '../src/pulk/cli.mts'

void (async () => {
  try {
    await main()
  } catch (error) {
    console.error(`Pulk: ${error.message}`)
    process.exitCode = 1
  }
})()
