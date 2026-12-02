/**
 * @file Agent-agnostic PreToolUse and Stop hook wire response formatters and
 *   harness hook configuration renderers.
 */

import type {
  HookConfigTarget,
  HookProtocol,
  HookResponseEvaluation,
} from './adapters.mts'

export function formatBlockReason(evaluation: HookResponseEvaluation): string {
  const lines = evaluation.violations.map(
    violation =>
      `[codify:${violation.rule}] ${violation.message} ${violation.guidance}`,
  )
  if (evaluation.suggestions.length > 0) {
    lines.push(`Existing scripts: ${evaluation.suggestions.join(', ')}`)
  }
  return lines.join(' ')
}

function formatCursorResponse(
  evaluation: HookResponseEvaluation,
  eventKind: 'PreToolUse' | 'Stop',
): { stdout: string; exitCode: number } {
  const blocked = evaluation.decision === 'block'
  const reason = blocked ? formatBlockReason(evaluation) : undefined
  if (eventKind === 'Stop') {
    return {
      stdout: JSON.stringify(blocked ? { followup_message: reason } : {}),
      exitCode: 0,
    }
  }
  const payload = blocked
    ? { permission: 'deny', user_message: reason, agent_message: reason }
    : { permission: 'allow' }
  return { stdout: JSON.stringify(payload), exitCode: 0 }
}

export function formatHarnessResponse(
  protocol: HookProtocol,
  evaluation: HookResponseEvaluation,
  eventKind: 'PreToolUse' | 'Stop' = 'PreToolUse',
): { stdout?: string; exitCode: number } | undefined {
  const blocked = evaluation.decision === 'block'
  if (protocol === 'agents' || protocol === 'agy') {
    const payload = blocked
      ? { decision: 'deny', reason: formatBlockReason(evaluation) }
      : { decision: 'allow' }
    return { stdout: JSON.stringify(payload), exitCode: 0 }
  }
  if (eventKind === 'Stop' && (protocol === 'claude' || protocol === 'codex')) {
    return blocked
      ? {
          stdout: JSON.stringify({
            decision: 'block',
            reason: formatBlockReason(evaluation),
          }),
          exitCode: 0,
        }
      : { exitCode: 0 }
  }
  if (protocol === 'codex') {
    return blocked
      ? {
          stdout: JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: formatBlockReason(evaluation),
            },
          }),
          exitCode: 0,
        }
      : { exitCode: 0 }
  }
  if (protocol === 'cursor') {
    return formatCursorResponse(evaluation, eventKind)
  }
  return undefined
}

export function renderAgentHooksConfig(
  target: HookConfigTarget,
  command: string,
  timeoutSeconds = 10,
): string {
  const timedHook = (cmd: string) => [
    { type: 'command', command: cmd, timeout: timeoutSeconds },
  ]
  const spec =
    target === 'agents'
      ? {
          'codify': {
            PreToolUse: [
              {
                matcher:
                  'run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content',
                hooks: timedHook(`${command} --format agents`),
              },
            ],
            Stop: [
              { hooks: timedHook(`${command} --event Stop --format agents`) },
            ],
          },
        }
      : target === 'codex'
        ? {
            hooks: {
              PreToolUse: [
                {
                  matcher: '.*',
                  hooks: timedHook(`${command} --format codex`),
                },
              ],
              Stop: [
                { hooks: timedHook(`${command} --event Stop --format codex`) },
              ],
            },
          }
        : target === 'cursor'
          ? {
              version: 1,
              hooks: {
                beforeShellExecution: [
                  { command: `${command} --format cursor` },
                ],
                beforeFileEdit: [{ command: `${command} --format cursor` }],
                stop: [{ command: `${command} --event Stop --format cursor` }],
              },
            }
          : {
              hooks: {
                PreToolUse: [
                  {
                    matcher: 'Bash|Write|Edit|MultiEdit',
                    hooks: [{ type: 'command', command }],
                  },
                ],
                Stop: [
                  {
                    hooks: [
                      { type: 'command', command: `${command} --event Stop` },
                    ],
                  },
                ],
              },
            }
  return `${JSON.stringify(spec, null, 2)}\n`
}
