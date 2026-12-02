#!/usr/bin/env node
import { serveDaemon } from '../src/pulk/daemon.mts'

void (async () => {
  try {
    const args = process.argv.slice(2)
    let home
    if (args.length === 2 && args[0] === '--home' && args[1]) {
      home = args[1]
    } else if (args.length !== 0) {
      throw new Error('Usage: pulk-daemon [--home <private-pulk-directory>]')
    }
    await serveDaemon(home)
  } catch (error) {
    console.error('Pulk daemon: ' + error.message)
    process.exitCode = 1
  }
})()
