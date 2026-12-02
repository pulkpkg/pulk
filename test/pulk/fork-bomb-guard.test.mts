import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { checkSourceHygieneText } from '../../packages/check/codify/checks/code-hygiene.mts'
import { checkForkBombText } from '../../packages/check/codify/checks/fork-bomb.mts'
import {
  evaluateFileWrite,
  evaluateShellCommand,
} from '../../packages/check/codify/hook/shell.mts'
import {
  FORK_DEPTH_ENV,
  assertForkDepth,
  clampSafeWorkerCount,
  createChildForkEnv,
  readForkDepth,
} from '../../template/base/universal/.pulk/scripts/process/fork-guard.mts'

describe('fork-bomb guards (shell hook, write hook, code-hygiene, runtime)', () => {
  it('blocks shell fork bombs, background spawn loops, and unbounded xargs/parallel', () => {
    for (const badCmd of [
      ':(){ :|:& };:',
      'bomb() { bomb | bomb & }; bomb',
      'while true; do node worker.mjs & done',
      'find . -name "*.js" | xargs -P 0 node',
      'find . -name "*.js" | xargs -P 16 node',
      'parallel -j 0 node ::: a.mjs b.mjs',
    ]) {
      const res = evaluateShellCommand(badCmd)
      assert.equal(res.decision, 'block', `expected block for: ${badCmd}`)
      assert.equal(
        res.violations.some(
          v =>
            v.rule === 'forbidden-fork-bomb' ||
            v.rule === 'forbidden-unbounded-parallel-xargs',
        ),
        true,
      )
    }
  })

  it('blocks self-forking modules and excessive worker caps at write-hook and code-hygiene layers', () => {
    for (const badSrc of [
      "import { fork } from 'node:child_process'\nfork(new URL(import.meta.url).pathname)\n",
      "import { Worker } from 'node:worker_threads'\nnew Worker(new URL(import.meta.url))\n",
      "import os from 'node:os'\nexport const n = Math.min(os.availableParallelism(), 12)\n",
    ]) {
      assert.equal(
        checkForkBombText('scripts/run.mts', badSrc).length > 0,
        true,
      )
      assert.equal(
        checkSourceHygieneText('scripts/run.mts', badSrc).length > 0,
        true,
      )
      const writeRes = evaluateFileWrite('scripts/run.mts', {
        content: badSrc,
        skipCodeChecks: false,
      })
      assert.equal(writeRes.decision, 'block')
      assert.equal(
        writeRes.violations.some(v => v.rule === 'fork-bomb-hazard'),
        true,
      )
    }
  })

  it('enforces runtime PULK_FORK_DEPTH circuit breaker and safe worker clamping', () => {
    assert.equal(readForkDepth({}), 0)
    const childEnv = createChildForkEnv({}, 1)
    assert.equal(childEnv[FORK_DEPTH_ENV], '1')
    assert.equal(assertForkDepth(1, childEnv), 1)
    assert.throws(() => createChildForkEnv(childEnv, 1), /circuit breaker/u)
    assert.throws(
      () => assertForkDepth(1, { [FORK_DEPTH_ENV]: '2' }),
      /circuit breaker/u,
    )
    assert.equal(clampSafeWorkerCount(), 2)
    assert.equal(clampSafeWorkerCount(16), 4)
  })
})
