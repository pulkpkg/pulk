import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import path from 'node:path'
import { test } from 'node:test'

import { adminPushLockPath } from '../../../../../../../.pulk/scripts/paths/github/admin/push/run.mts'
import { getPulkDir } from '../../../../../../../.pulk/scripts/paths/runtime.mts'

test('adminPushLockPath hashes normalized lowercase host/owner/repo', () => {
  const expectedDigest = crypto
    .createHash('sha256')
    .update('github.com/octocat/hello-world')
    .digest('hex')
  const expectedPath = path.join(
    getPulkDir(),
    'run',
    'admin-push',
    `${expectedDigest}.lock`,
  )

  assert.equal(
    adminPushLockPath({
      host: 'GitHub.COM',
      owner: 'OctoCat',
      repo: 'Hello-World',
    }),
    expectedPath,
  )
  assert.equal(
    adminPushLockPath({
      host: 'github.com',
      owner: 'octocat',
      repo: 'hello-world',
    }),
    expectedPath,
  )
})
