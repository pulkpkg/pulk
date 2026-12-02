/**
 * @file CLI flag and command-habit policy detectors for the codify
 *   PreToolUse shell hook.
 */

import type { HookViolation } from './rules.mts'

export interface PortlessConfig {
  app?: string
  serveCommand?: string
}

const PORTLESS_BUILTIN_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'proxy',
  'mcp',
  'service',
  'get',
  'env',
  'alias',
  'compose',
  'list',
  'doctor',
  'trust',
  'clean',
  'prune',
  'hosts',
  'completion',
  'help',
])

const PORTLESS_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--script',
  '--ip',
  '--tailscale-port',
  '--tailscale-service',
  '--ngrok-url',
  '--netbird-password',
  '--netbird-pin',
  '--netbird-groups',
  '--app-port',
  '--prefix',
])

const PORTLESS_SEGMENT_PATTERN =
  /(?:^|[;&|(]\s*)(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]+\s+)*(?:(?:pnpm(?:\s+exec)?\s+)|(?:(?:\.\/)?node_modules\/\.bin\/))?portless\b([^\n;&|)]*)/gu

const INLINE_HTTP_SERVER_PATTERN =
  /(?:^|[;&|(]\s*)(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]+\s+)*(?:(?:pnpm(?:\s+exec)?\s+)|(?:(?:\.\/)?node_modules\/\.bin\/))?(?:portless\s+(?:[^\n;&|]*?\s+)?)?(?:(?:node|bun|deno)\b[^\n;&|]*?\s(?:-e|--eval|-p)(?:\s+|=|(?=['"]))|deno\s+eval\s+)[\s\S]*?\b(?:createServer|Bun\.serve|Deno\.serve)\s*\(/u

const NPM_OTP_FLAG_PATTERN =
  /(?:^|[;&|]\s*)(?:npm|pnpm|yarn)\b[^\n;&|]*\s--otp(?:=|\s|$)/u
const PERMISSIVE_AGENT_FLAG_PATTERN =
  /\bclaude\b[^\n;&|]*--dangerously-skip-permissions\b/u
const RG_CLUSTERED_R_PATTERN =
  /(?:^|[;&|]\s*)rg\b[^\n;&|]*\s-[a-zA-Z]*r[a-zA-Z]+/u
const CD_SUBPKG_PNPM_PATTERN = /(?:^|[;&|]\s*)cd\s+[^\s;&|]+\s*&&\s*pnpm\b/u
const GIT_MV_PATTERN = /(?:^|[;&|]\s*)git\s+mv\b/u
const CI_ENV_PNPM_PATTERN = /(?:^|[;&|]\s*)CI=(?:1|true)\s+pnpm\b/u
const BARE_DASH_PNPM_RUN_PATTERN =
  /(?:^|[;&|]\s*)pnpm\s+(?:run\s+)?[a-zA-Z0-9:_-]+\s+--(?:\s|$)/u
const NPM_RUN_ALL_CLI_PATTERN =
  /(?:^|[;&|(]\s*)(?:npm-run-all2?|run-p|run-s)\b/u
const HARDCODED_GIT_CMD_PATTERN =
  /(?:^|[;&|]\s*)(?:\/Applications\/Xcode\.app\/[^\s;&|]*\/git|\/usr\/bin\/git)\b/u

const FLAG_AND_HABIT_RULES: ReadonlyArray<{
  pattern: RegExp
  violation: HookViolation
}> = [
  {
    pattern: NPM_OTP_FLAG_PATTERN,
    violation: {
      rule: 'forbidden-otp-flag',
      message: 'Passing --otp to npm/pnpm/yarn is forbidden.',
      guidance:
        'Use browser authentication (`--auth-type=web`) or the CI publish pipeline instead of passing OTP codes.',
    },
  },
  {
    pattern: PERMISSIVE_AGENT_FLAG_PATTERN,
    violation: {
      rule: 'forbidden-permissive-agent-flag',
      message:
        'Invoking claude with --dangerously-skip-permissions is forbidden.',
      guidance:
        'Use an explicit locked-down permission mode (`dontAsk`, `acceptEdits`, or `plan`).',
    },
  },
  {
    pattern: RG_CLUSTERED_R_PATTERN,
    violation: {
      rule: 'clustered-rg-replace-flag',
      message:
        'rg -r cannot be clustered (e.g. `rg -rln` parses as `--replace ln` and corrupts output).',
      guidance:
        'Omit `-r` (rg searches recursively by default) or pass `-r <replacement>` separately.',
    },
  },
  {
    pattern: CD_SUBPKG_PNPM_PATTERN,
    violation: {
      rule: 'forbidden-cd-subpkg-pnpm',
      message: 'Running `cd <subpkg> && pnpm ...` is blocked.',
      guidance:
        'Run `pnpm` from the repository root (use `--filter <pkg>` when targeting one workspace package).',
    },
  },
  {
    pattern: GIT_MV_PATTERN,
    violation: {
      rule: 'forbidden-git-mv',
      message: '`git mv` auto-stages renames and is blocked.',
      guidance:
        'Rename files with plain `mv` and stage deliberately when committing.',
    },
  },
  {
    pattern: BARE_DASH_PNPM_RUN_PATTERN,
    violation: {
      rule: 'forbidden-bare-dash-pnpm-run',
      message: 'Passing flags after a bare `--` in `pnpm run` is blocked.',
      guidance: 'Pass flags directly after the script name without `--`.',
    },
  },
  {
    pattern: NPM_RUN_ALL_CLI_PATTERN,
    violation: {
      rule: 'forbidden-npm-run-all-cli',
      message: '`npm-run-all`/`run-p`/`run-s` is removed across Pulk.',
      guidance:
        'Use pnpm regexp script groups (`pnpm run "/^lint:/"`) instead.',
    },
  },
  {
    pattern: HARDCODED_GIT_CMD_PATTERN,
    violation: {
      rule: 'forbidden-hardcoded-git-path',
      message: 'Hardcoded git binary path is blocked.',
      guidance:
        'Invoke `git` via PATH rather than `/usr/bin/git` or `/Applications/Xcode.app/...`.',
    },
  },
]

export function detectFlagAndHabitViolations(command: string): HookViolation[] {
  const hits: HookViolation[] = []
  for (const entry of FLAG_AND_HABIT_RULES) {
    if (entry.pattern.test(command)) {
      hits.push(entry.violation)
    }
  }
  if (CI_ENV_PNPM_PATTERN.test(command) && !/\brun-local-ci\b/u.test(command)) {
    hits.push({
      rule: 'forbidden-ci-env-install',
      message:
        'Setting `CI=true`/`CI=1` directly on `pnpm` commands is blocked.',
      guidance: 'Use `CI=true` only with the repository `run-local-ci` runner.',
    })
  }
  return hits
}

function maskQuotedContent(command: string): string {
  return command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/gu, match =>
    ' '.repeat(match.length),
  )
}

function unquoteShellToken(token: string): string {
  if (
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
  ) {
    return token.slice(1, -1)
  }
  return token
}

function extractPortlessSlug(argsText: string): string | undefined {
  const tokens = argsText.trim().split(/\s+/u).filter(Boolean)
  let inRunSubcommand = false
  for (let i = 0, { length } = tokens; i < length; i += 1) {
    const rawToken = tokens[i]!
    const token = unquoteShellToken(rawToken)
    if (token === '--') {
      break
    }
    if (token === '--name') {
      const next = tokens[i + 1]
      const value = next ? unquoteShellToken(next) : ''
      return value && !value.startsWith('-') ? value : undefined
    }
    if (token.startsWith('--name=')) {
      const value = unquoteShellToken(token.slice('--name='.length))
      return value || undefined
    }
    if (PORTLESS_VALUE_FLAGS.has(token)) {
      i += 1
      continue
    }
    if (token.startsWith('-')) {
      continue
    }
    if (!inRunSubcommand) {
      if (token === 'alias') {
        const rest = tokens.slice(i + 1)
        const dashDash = rest.indexOf('--')
        const aliasArgs = dashDash >= 0 ? rest.slice(0, dashDash) : rest
        if (aliasArgs.some(arg => unquoteShellToken(arg) === '--remove')) {
          return undefined
        }
        for (const rawArg of aliasArgs) {
          const arg = unquoteShellToken(rawArg)
          if (!arg.startsWith('-')) {
            return arg
          }
        }
        return undefined
      }
      if (token === 'get') {
        for (let j = i + 1; j < length; j += 1) {
          const arg = unquoteShellToken(tokens[j]!)
          if (arg === '--') {
            break
          }
          if (!arg.startsWith('-')) {
            return arg
          }
        }
        return undefined
      }
      if (PORTLESS_BUILTIN_SUBCOMMANDS.has(token)) {
        return undefined
      }
      if (token === 'run') {
        inRunSubcommand = true
        continue
      }
      return token
    }
  }
  return inRunSubcommand ? 'run' : undefined
}

function formatPortlessRedirectGuidance(
  portlessConfig: PortlessConfig | undefined,
  fallback: string,
  suffix: string,
): string {
  const app = portlessConfig?.app
  const serveCommand = portlessConfig?.serveCommand
  if (serveCommand && app) {
    return `Run \`${serveCommand}\` (http://${app}.localhost) ${suffix}.`
  }
  if (serveCommand) {
    return `Run \`${serveCommand}\` ${suffix}.`
  }
  if (app) {
    return `Use \`portless ${app}\` (http://${app}.localhost) ${suffix}.`
  }
  return fallback
}

export function detectPortlessAndHttpServerViolations(
  command: string,
  portlessConfig?: PortlessConfig,
): HookViolation[] {
  const hits: HookViolation[] = []
  const configuredApp = portlessConfig?.app?.trim()
  const configuredServe = portlessConfig?.serveCommand?.trim()

  if (configuredApp || configuredServe) {
    const masked = maskQuotedContent(command)
    for (const match of masked.matchAll(PORTLESS_SEGMENT_PATTERN)) {
      const argsMask = match[1] ?? ''
      const argsStart = (match.index ?? 0) + match[0].length - argsMask.length
      const rawArgs = command.slice(argsStart, argsStart + argsMask.length)
      const slug = extractPortlessSlug(rawArgs)
      if (!slug) {
        continue
      }
      if (
        !configuredApp ||
        slug.toLowerCase() !== configuredApp.toLowerCase()
      ) {
        const expected = configuredApp
          ? `; this repository uses canonical portless app "${configuredApp}"`
          : ''
        hits.push({
          rule: 'forbidden-adhoc-portless',
          message: `Ad-hoc \`portless ${slug}\` invocation is blocked${expected}.`,
          guidance: formatPortlessRedirectGuidance(
            portlessConfig,
            'Use the configured repository report/dev server instead of spawning an ad-hoc portless slug.',
            'instead of spawning an ad-hoc portless slug',
          ),
        })
        break
      }
    }
    if (configuredApp && hits.length === 0) {
      const urlRegex =
        /(?:^|[;&|(]\s*)(?:open|xdg-open|curl|agent-browser)\b[^\n;&|]*?https?:\/\/([a-z0-9-]+)\.localhost\b/giu
      const prefix = `${configuredApp.toLowerCase()}-`
      for (const match of command.matchAll(urlRegex)) {
        const hostLabel = (match[1] ?? '').toLowerCase()
        if (hostLabel.startsWith(prefix)) {
          hits.push({
            rule: 'forbidden-adhoc-portless',
            message: `Ad-hoc portless subdomain "${hostLabel}.localhost" is blocked; this repository uses canonical portless app "${configuredApp}".`,
            guidance: formatPortlessRedirectGuidance(
              portlessConfig,
              `Use http://${configuredApp}.localhost instead of an extra subdomain.`,
              'instead of an extra subdomain',
            ),
          })
          break
        }
      }
    }
  }

  if (INLINE_HTTP_SERVER_PATTERN.test(command)) {
    hits.push({
      rule: 'forbidden-inline-http-server',
      message:
        'Starting an ad-hoc inline HTTP server via `node -e` is blocked.',
      guidance: formatPortlessRedirectGuidance(
        portlessConfig,
        'Use a committed repository server script bound to 127.0.0.1 (or configure `portless` in `.pulk/config.json`) instead of starting an inline HTTP server.',
        'instead of starting an inline HTTP server',
      ),
    })
  }

  return hits
}
