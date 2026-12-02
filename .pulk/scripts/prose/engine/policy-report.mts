import { PULK_WRITING_POLICY } from '../policy/util.mts'
import { validateWritingPolicy } from '../policy/validate.mts'
import { serializeProseJson } from './json.mts'

export interface ProsePolicyReport {
  readonly findings: ReturnType<typeof validateWritingPolicy>
  readonly policy: typeof PULK_WRITING_POLICY
}

export function createProsePolicyReport(): ProsePolicyReport {
  return Object.freeze({
    findings: validateWritingPolicy(PULK_WRITING_POLICY),
    policy: PULK_WRITING_POLICY,
  })
}

export function serializeProsePolicyReport(report: ProsePolicyReport): string {
  return `${serializeProseJson(report)}\n`
}
