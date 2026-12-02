import assert from 'node:assert/strict'
import test from 'node:test'

import { NAPI_TARGETS } from '../../../../.pulk/scripts/util/napi-targets.mts'
import { NATIVE_PLATFORM_SPECS } from '../../../../scripts/publish/native-packages.mts'

test('NATIVE_PLATFORM_SPECS aligns with Pulk N-API target matrix across all 8 platforms', () => {
  const exeSlugs = NATIVE_PLATFORM_SPECS.map(spec => spec.slug).toSorted()
  const napiSlugs = NAPI_TARGETS.filter(target => target !== 'wasm32-wasi').toSorted()
  assert.deepEqual(exeSlugs, napiSlugs)
  assert.equal(exeSlugs.length, 8)
})

test('N-API and EXE platform specs enforce consistent os, cpu, and libc constraints', () => {
  for (const spec of NATIVE_PLATFORM_SPECS) {
    assert.ok(spec.os.length > 0, `${spec.slug} missing os`)
    assert.ok(spec.cpu.length > 0, `${spec.slug} missing cpu`)
    if (spec.slug.startsWith('linux-')) {
      assert.ok(
        spec.libc && spec.libc.length > 0,
        `${spec.slug} missing libc`,
      )
    }
    assert.ok(!spec.slug.includes('napi'), `${spec.slug} should be a raw tail`)
  }
})
