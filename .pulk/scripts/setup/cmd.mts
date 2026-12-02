import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..')
const releaseBin = path.join(repoRoot, 'packages/cmd/target/release/pulk-cmd')
const cmdBin = existsSync(releaseBin) ? releaseBin : 'pulk-cmd'

const res = spawnSync(cmdBin, ['setup'], { stdio: 'inherit' })
if (res.error) {
  console.error(`pulk-cmd setup skipped (${res.error.message})`)
  process.exit(0)
}
process.exit(res.status ?? 1)
