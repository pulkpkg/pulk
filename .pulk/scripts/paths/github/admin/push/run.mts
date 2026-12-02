import crypto from 'node:crypto'
import path from 'node:path'

import { getPulkDir } from '../../../runtime.mts'

const ADMIN_PUSH_LOCK_DIR = path.join(getPulkDir(), 'run', 'admin-push')

export function adminPushLockPath(config: {
  host: string
  owner: string
  repo: string
}): string {
  const key = `${config.host.toLowerCase()}/${config.owner.toLowerCase()}/${config.repo.toLowerCase()}`
  const digest = crypto.createHash('sha256').update(key).digest('hex')
  return path.join(ADMIN_PUSH_LOCK_DIR, `${digest}.lock`)
}
