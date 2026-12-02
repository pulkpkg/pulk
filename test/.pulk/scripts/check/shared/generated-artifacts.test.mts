import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  GENERATED_ARTIFACTS,
  artifactsForTier,
  findGeneratedArtifact,
} from '../../../../../.pulk/scripts/check/shared/generated-artifacts.mts'

describe('generated artifacts registry', () => {
  it('defines well-formed artifact entries', () => {
    assert.ok(GENERATED_ARTIFACTS.length > 0)
    for (const artifact of GENERATED_ARTIFACTS) {
      assert.ok(artifact.id.length > 0)
      assert.ok(artifact.script.length > 0)
      assert.ok(artifact.outputs.length > 0)
      assert.equal(artifact.tier, 'pulk')
      assert.ok(artifact.consequence.length > 0)
    }
  })

  it('returns matching artifacts for pulk and member tiers', () => {
    assert.equal(artifactsForTier(true), GENERATED_ARTIFACTS)
    assert.deepEqual(artifactsForTier(false), GENERATED_ARTIFACTS)
  })

  it('looks up artifacts by id and returns undefined for unknown ids', () => {
    const found = findGeneratedArtifact('pulk-files')
    assert.equal(found?.id, 'pulk-files')
    assert.equal(
      found?.script,
      'scripts/repo/commit-sync/manifest/emit-pulk-files.mts',
    )
    assert.equal(findGeneratedArtifact('does-not-exist'), undefined)
  })
})
