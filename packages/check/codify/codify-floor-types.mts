/**
 * @file Types and skill raw-CLI scanner for `check-codify-floor.mts`.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

const SHELL_LANG_RE = /^(?:sh|bash|zsh|shell|console)$/iu
export const SKILL_RAW_CLI_RE =
  /^\s*(?:[A-Z_][A-Z0-9_]*=\S+\s+)*(?:(?:(?:\.\/)?node_modules\/\.bin\/)?(?:npx|oxlint|oxfmt|eslint|prettier|curl|wget|oras|docker|kubectl|cargo|rustup|mise|smolvm|fnox|brew|jq|rg|grep|find|sed|awk|tar|shasum|openssl|python3|uv)\b|pnpm\s+(?:dlx|gh)\b|pnpm\s+exec\s+(?:oxlint|oxfmt|eslint|prettier)\b|(?:npm|yarn|bun)\s+(?:view|publish|install|ci|exec)\b|gh\s+(?:api|auth|issue|label|pr|release|repo|run|secret|variable|workflow)\b|git\s+(?:worktree|filter-repo|reset\s+--hard|push\s+--force|rebase|clone)\b|pg\s+reshim\b|env\s+-u\s+(?:HTTP_PROXY|HTTPS_PROXY|PULK_PURL_GUARD_ACTIVE)\b)/u

export interface CodifyFloorMetrics {
  readonly cliCount: number
  readonly intentsCount: number
  readonly intentsPct: number
  readonly helpCount: number
  readonly helpPct: number
  readonly mutatesCount: number
  readonly mutatesPct: number
  readonly taskCount: number
  readonly taskIntentsCount: number
  readonly taskIntentsPct: number
  readonly operatorCliCount: number
  readonly operatorRecipesCount: number
  readonly operatorRecipesPct: number
  readonly replacesCount: number
  readonly recipesCount: number
  readonly autofixCheckersCount: number
  readonly brokenScriptImportsCount: number
  readonly routingAccuracyPct: number
  readonly skillMultilineBashCount: number
  readonly skillRawCliCount: number
  readonly workflowLongRunCount: number
  readonly shipAndTemplateWorkflowLongRunsCount: number
  readonly workflowAllowRunCount: number
}

export interface CodifyFloorBaseline {
  readonly schemaVersion: 1
  readonly minIntentsPct: number
  readonly minHelpPct: number
  readonly minReplacesCount: number
  readonly maxSkillMultilineBashCount: number
  readonly maxWorkflowLongRunCount: number
  readonly maxBrokenScriptImports?: number
  readonly minRoutingAccuracyPct?: number
  readonly minMutatesPct?: number
  readonly minTaskIntentsPct?: number
  readonly minOperatorRecipesPct?: number
  readonly minRecipesCount?: number
  readonly minAutofixCheckersCount?: number
  readonly maxShipAndTemplateWorkflowLongRuns?: number
  readonly maxWorkflowAllowRunCount?: number
  readonly maxSkillRawCliCount?: number
}

export type CodifyFloorMetricKey =
  | 'intentsPct'
  | 'helpPct'
  | 'mutatesPct'
  | 'taskIntentsPct'
  | 'operatorRecipesPct'
  | 'replacesCount'
  | 'recipesCount'
  | 'autofixCheckersCount'
  | 'brokenScriptImportsCount'
  | 'routingAccuracyPct'
  | 'skillMultilineBashCount'
  | 'skillRawCliCount'
  | 'workflowLongRunCount'
  | 'shipAndTemplateWorkflowLongRunsCount'
  | 'workflowAllowRunCount'
  | 'baselineSchema'

export interface CodifyFloorViolation {
  readonly metric: CodifyFloorMetricKey
  readonly actual: number
  readonly threshold: number
  readonly message: string
}

export interface CodifyFloorSummary {
  readonly ok: boolean
  readonly present: boolean
  readonly metrics: CodifyFloorMetrics
  readonly baseline?: CodifyFloorBaseline
  readonly violations: CodifyFloorViolation[]
}

function walkMarkdownFiles(dirAbs: string, out: string[] = []): string[] {
  if (!existsSync(dirAbs)) {
    return out
  }
  for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
    const abs = path.join(dirAbs, entry.name)
    if (entry.isDirectory()) {
      walkMarkdownFiles(abs, out)
    } else if (entry.name.endsWith('.md')) {
      out.push(abs)
    }
  }
  return out
}

export function countSkillRawCliInvocations(
  rootDir: string,
  skillRoots: readonly string[],
): number {
  let count = 0
  for (const relRoot of skillRoots) {
    for (const filePath of walkMarkdownFiles(path.resolve(rootDir, relRoot))) {
      const lines = readFileSync(filePath, 'utf8').split('\n')
      let inShell = false
      for (const line of lines) {
        const trimmed = line.trim()
        if (!inShell) {
          const fence = /^```(\S*)/u.exec(trimmed)
          if (fence && SHELL_LANG_RE.test(fence[1] ?? '')) {
            inShell = true
          }
          continue
        }
        if (trimmed.startsWith('```')) {
          inShell = false
          continue
        }
        if (
          trimmed &&
          !trimmed.startsWith('#') &&
          SKILL_RAW_CLI_RE.test(trimmed)
        ) {
          count += 1
        }
      }
    }
  }
  return count
}
