import { readFileSync } from 'node:fs'

import {
  pulkBeginMarker,
  pulkEndMarker,
} from '../../../packages/ai/catalog/hooks/pulk/shared/pulk/markers.mts'
import { sharedConfigPulkOxlintrcJsonPath } from '../paths/util.mts'

export function readDistributedTestIgnores(repoRoot: string): string[] {
  try {
    const config: unknown = JSON.parse(
      readFileSync(sharedConfigPulkOxlintrcJsonPath(repoRoot), 'utf8'),
    )
    const patterns: unknown =
      typeof config === 'object' && config !== null
        ? Reflect.get(config, 'ignorePatterns')
        : undefined
    if (!Array.isArray(patterns)) {
      return []
    }
    const start = patterns.indexOf(pulkBeginMarker('json'))
    const end = patterns.indexOf(pulkEndMarker('json'))
    if (start < 0 || end <= start) {
      return []
    }
    return patterns
      .slice(start + 1, end)
      .filter(
        (pattern): pattern is string =>
          typeof pattern === 'string' && pattern.startsWith('**/test/'),
      )
  } catch {
    return []
  }
}
