import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SKILL_FAMILIES,
  SKILL_HANDOFFS,
  PULK_ONLY_SKILLS,
  PULK_SKILL_CATALOG,
} from '../../../../.pulk/scripts/lib/skill-system.mts'

test('PULK_SKILL_CATALOG assigns every skill a valid family and mode', () => {
  const families = new Set<string>(SKILL_FAMILIES)
  const validModes = new Set(['read-only', 'mutating', 'mixed'])

  const entries = Object.entries(PULK_SKILL_CATALOG)
  assert.ok(entries.length > 0)

  for (const [skill, def] of entries) {
    assert.ok(skill.length > 0)
    assert.ok(
      families.has(def.family),
      `invalid family for ${skill}: ${def.family}`,
    )
    assert.ok(
      validModes.has(def.mode),
      `invalid mode for ${skill}: ${def.mode}`,
    )
  }
})

test('PULK_ONLY_SKILLS entries are present in PULK_SKILL_CATALOG and belong to pulk family', () => {
  assert.ok(PULK_ONLY_SKILLS.length > 0)
  for (const skill of PULK_ONLY_SKILLS) {
    const def = PULK_SKILL_CATALOG[skill]
    assert.ok(def, `missing catalog entry for pulk-only skill ${skill}`)
    assert.equal(def.family, 'pulk')
  }
})

test('SKILL_HANDOFFS sources and targets are defined in PULK_SKILL_CATALOG without self-loops', () => {
  for (const [source, targets] of Object.entries(SKILL_HANDOFFS)) {
    assert.ok(
      Object.hasOwn(PULK_SKILL_CATALOG, source),
      `unknown handoff source: ${source}`,
    )
    assert.ok(targets.length > 0)
    for (const target of targets) {
      assert.ok(
        Object.hasOwn(PULK_SKILL_CATALOG, target),
        `unknown handoff target ${target} from ${source}`,
      )
      assert.notEqual(target, source, `self-handoff in ${source}`)
    }
  }
})
