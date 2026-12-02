import assert from 'node:assert/strict'
import test from 'node:test'
import {
  COMMAND_GROUP_METADATA_PATH,
  COMMAND_OPERATIONS,
} from '../../../../.pulk/scripts/commands/types.mts'
import type {
  CommandDomain,
  CommandGroup,
  CommandGroups,
  CommandOperation,
} from '../../../../.pulk/scripts/commands/types.mts'

test('exports canonical metadata path and command operations', () => {
  assert.equal(
    COMMAND_GROUP_METADATA_PATH,
    '.config/command-groups.generated.json',
  )
  assert.deepEqual(COMMAND_OPERATIONS, ['check', 'fix', 'test', 'update'])

  const op: CommandOperation = COMMAND_OPERATIONS[0]
  const domain: CommandDomain = 'build'
  const group: CommandGroup = {
    commands: {
      check: 'build:check',
      fix: 'build:fix',
      test: 'build:test',
      update: 'build:update',
    },
    sources: ['scripts/pulk/build'],
    packages: ['typescript'],
    externalTools: [],
    tests: ['test/pulk/build/build.test.mts'],
    requires: ['cargo'],
    actions: false,
  }
  const partialGroups: Pick<CommandGroups, typeof domain> = {
    build: group,
  }
  assert.equal(op, 'check')
  assert.equal(partialGroups.build.commands.fix, 'build:fix')
})
