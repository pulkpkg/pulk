/**
 * @file SARIF 2.1.0 and GitHub Actions annotation emitters for active
 *   codify enforcement in CI / GitHub Code Scanning / IDEs.
 */

import type { CodifyReport } from './report-types.mts'
import type { RuleViolation } from './rules/engine.mts'

export interface SarifLocation {
  physicalLocation: {
    artifactLocation: { uri: string }
    region?: { startLine: number }
  }
}

export interface SarifResult {
  ruleId: string
  level: 'error' | 'warning'
  message: { text: string }
  locations: SarifLocation[]
}

export interface SarifLog {
  $schema: string
  version: '2.1.0'
  runs: Array<{
    tool: {
      driver: {
        name: string
        informationUri: string
        rules: Array<{ id: string; shortDescription: { text: string } }>
      }
    }
    results: SarifResult[]
  }>
}

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json'

export function toSarifLog(
  violations: readonly RuleViolation[],
  toolName = 'pulk-codify',
): SarifLog {
  const ruleMap = new Map<string, string>()
  const results: SarifResult[] = []

  for (const v of violations) {
    if (!ruleMap.has(v.rule)) {
      ruleMap.set(v.rule, v.message)
    }
    results.push({
      ruleId: v.rule,
      level: 'error',
      message: { text: v.message },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: v.file },
            ...(v.line ? { region: { startLine: v.line } } : {}),
          },
        },
      ],
    })
  }

  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: toolName,
            informationUri: 'https://github.com/pulkpkg/pulk',
            rules: [...ruleMap.entries()]
              .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([id, text]) => ({ id, shortDescription: { text } })),
          },
        },
        results,
      },
    ],
  }
}

function appendCatalogSarifViolations(
  report: CodifyReport,
  violations: RuleViolation[],
): void {
  if (!report.catalog.ok && report.catalog.reason) {
    violations.push({
      file: 'data/codify/catalog.generated.json',
      rule: 'codify/stale-catalog',
      message: report.catalog.reason,
    })
  }
  for (const cliPath of report.catalog.undocumentedClis) {
    violations.push({
      file: cliPath,
      rule: 'codify/undocumented-cli',
      message: `Undocumented CLI "${cliPath}": add ScriptMeta.describe or a leading @file doc comment.`,
    })
  }
  for (const issue of report.catalogQuality?.issues ?? []) {
    if (!report.catalog.undocumentedClis.includes(issue.path)) {
      violations.push({
        file: issue.path,
        rule: 'codify/catalog-quality',
        message: issue.reason,
      })
    }
  }
}

export function reportToSarif(report: CodifyReport): SarifLog {
  const violations: RuleViolation[] = []
  appendCatalogSarifViolations(report, violations)
  for (const file of report.dataPlacement.misplaced) {
    violations.push({
      file,
      rule: 'codify/misplaced-generated-data',
      message: `Move generated data "${file}" out of .config/ into data/.`,
    })
  }
  for (const failure of report.outputs.failures) {
    violations.push({
      file: failure.output,
      rule: 'codify/stale-output',
      message: `Output "${failure.output}" (${failure.generator}): ${failure.reason ?? 'drift detected'}`,
    })
  }
  for (const [key, value] of Object.entries(report)) {
    if (
      value &&
      typeof value === 'object' &&
      (value as { ok?: unknown }).ok === false &&
      typeof (value as { violations?: unknown }).violations === 'number'
    ) {
      violations.push({
        file: '.',
        rule: `codify/${key}`,
        message: `Section "${key}" reported ${(value as { violations: number }).violations} violation(s).`,
      })
    }
  }
  if (!report.shellHook.ok) {
    violations.push({
      file: 'packages/check/codify/hook/shell.mts',
      rule: 'codify/shell-hook-health',
      message: report.shellHook.reason ?? 'Shell hook self-check failed.',
    })
  }
  return toSarifLog(violations)
}

export function formatGitHubAnnotations(
  violations: readonly RuleViolation[],
): string {
  return violations
    .map(v => {
      const loc = v.line ? `file=${v.file},line=${v.line}` : `file=${v.file}`
      const msg = v.message.replace(/[\r\n]+/gu, ' ')
      return `::error ${loc},title=${v.rule}::${msg}`
    })
    .join('\n')
}
