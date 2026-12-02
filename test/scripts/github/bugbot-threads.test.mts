import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  SCRIPT_META,
  runBugbotThreadsCli,
} from '../../../scripts/github/bugbot-threads.mts'

test('bugbot-threads SCRIPT_META declares native json, intents, replaces, and recipes', () => {
  assert.equal(SCRIPT_META.json, 'native')
  assert.ok(SCRIPT_META.intents && SCRIPT_META.intents.length >= 3)
  assert.ok(SCRIPT_META.replaces?.includes('gh api graphql'))
  assert.ok(SCRIPT_META.recipes && SCRIPT_META.recipes.length >= 2)
})

test('runBugbotThreadsCli rejects invalid subcommands, PR numbers, and states', async () => {
  assert.equal(await runBugbotThreadsCli([]), 1)
  assert.equal(await runBugbotThreadsCli(['inventory', 'abc']), 1)
  assert.equal(await runBugbotThreadsCli(['inventory', '123abc']), 1)
  assert.equal(await runBugbotThreadsCli(['already-fixed', '0']), 1)
  assert.equal(await runBugbotThreadsCli(['resolve', '-5']), 1)
  assert.equal(await runBugbotThreadsCli(['reply', '123', 'bad-state']), 1)
  assert.equal(await runBugbotThreadsCli(['reply', '123xyz', 'fixed']), 1)
  assert.equal(await runBugbotThreadsCli(['reply', 'nope', 'fixed']), 1)
})
