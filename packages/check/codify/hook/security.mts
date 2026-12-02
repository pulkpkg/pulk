/**
 * @file Safety-guard and runtime-security detectors for the codify
 *   PreToolUse shell hook.
 */

import type { HookViolation } from './rules.mts'

const GH_PR_DEFAULT_HEAD_PATTERN =
  /(?:^|[;&|]\s*)gh\s+pr\s+create\b[^\n;&|]*--head(?:=|\s+)(?:main|master)\b/u
const GH_RULESET_API_MUTATION_PATTERN =
  /(?:^|[;&|]\s*)gh\s+api\b[^\n;&|]*\/rulesets\b[^\n;&|]*(?:-X|--method)\s*(?:PUT|POST|PATCH|DELETE)\b|(?:^|[;&|]\s*)gh\s+api\b[^\n;&|]*(?:-X|--method)\s*(?:PUT|POST|PATCH|DELETE)\b[^\n;&|]*\/rulesets\b/u
const PNPM_ADD_UNPINNED_PATTERN =
  /(?:^|[;&|]\s*)pnpm\s+add\b[^\n;&|]*\s(?:[^\s;&|]+@(?:latest|next|\*)|(?:git\+|http:\/\/)\S+)/u

function hasUnpinnedPnpmAdd(command: string): boolean {
  if (PNPM_ADD_UNPINNED_PATTERN.test(command)) {
    return true
  }
  const match = /(?:^|[;&|]\s*)pnpm\s+add\s+([^\n;&|]+)/u.exec(command)
  if (!match) {
    return false
  }
  const tokens = match[1]!.trim().split(/\s+/u)
  let skipNext = false
  for (const token of tokens) {
    if (skipNext) {
      skipNext = false
      continue
    }
    if (token === '--filter' || token === '-F') {
      skipNext = true
      continue
    }
    if (
      token.startsWith('-') ||
      token.startsWith('.') ||
      token.startsWith('/') ||
      token.startsWith('workspace:')
    ) {
      continue
    }
    const hasVersion = token.startsWith('@')
      ? token.slice(1).includes('@')
      : token.includes('@')
    if (!hasVersion) {
      return true
    }
  }
  return false
}
const CATASTROPHIC_RM_PATTERN =
  /(?:^|[;&|]\s*)rm\s+-[a-zA-Z]*(?:rf|fr)[a-zA-Z]*\s+(?:\/(?:\s|$)|~(?:\/|\s|$)|\$HOME(?:\/|\s|$)|\.git(?:\/|\s|$))/u
const BYPASS_GIT_HOOKS_OR_SIGNING_PATTERN =
  /(?:^|[;&|]\s*)git\s+(?:commit\b[^\n;&|]*(?:--no-verify|--no-gpg-sign|\s-n(?:\s|$))|config\b[^\n;&|]*commit\.gpgsign\s+false\b)/u
const CURL_PIPE_SHELL_PATTERN =
  /(?:^|[;&|]\s*)(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u
const TLS_DISABLE_SHELL_PATTERN =
  /\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b|(?:^|[;&|]\s*)curl\b[^\n;&|]*(?:\s-k(?:\s|$)|\s--insecure\b)/u
const CHMOD_777_PATTERN = /(?:^|[;&|]\s*)chmod\b[^\n;&|]*\b0?777\b/u
const SECRET_ENV_ECHO_PATTERN =
  /(?:^|[;&|]\s*)(?:echo|printf|printenv)\b[^\n;&|]*\b(?:GITHUB_TOKEN|NPM_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|AWS_SECRET_ACCESS_KEY)\b/u
const MASS_GIT_PUSH_PATTERN =
  /(?:^|[;&|]\s*)git\s+push\b[^\n;&|]*(?:--mirror|--all)\b/u
const EVAL_BASE64_DECODE_PATTERN =
  /\bbase64\b[^\n|]*(?:-d|-D|--decode)\b[^\n|]*\|\s*(?:sh|bash|zsh|node|python3?)\b/u
const GIT_FILTER_BRANCH_PATTERN = /(?:^|[;&|]\s*)git\s+filter-branch\b/u
const NPM_INSECURE_CONFIG_PATTERN =
  /(?:^|[;&|]\s*)(?:npm|pnpm|yarn)\s+config\s+set\b[^\n;&|]*(?:_authToken\b|strict-ssl\s+false\b)/iu
const SSH_STRICT_HOST_KEY_NO_PATTERN =
  /(?:^|[;&|]\s*)(?:ssh|scp|rsync)\b[^\n;&|]*StrictHostKeyChecking\s*=\s*no\b/iu
const SUDO_PKG_MANAGER_PATTERN =
  /(?:^|[;&|]\s*)sudo\b[^\n;&|]*\b(?:npm|pnpm|yarn|pip3?|cargo)\b/u
const ENV_EXFIL_PATTERN =
  /(?:^|[;&|]\s*)(?:env|printenv|export\s+-p)\b[^\n|]*\|\s*(?:curl|wget|nc|ncat)\b/u
const GIT_PUSH_SEGMENT_PATTERN = /(?:^|[;&|]\s*)git\s+push\b([^\n;&|]*)/gu
const DOCKER_PRIVILEGED_PATTERN =
  /(?:^|[;&|]\s*)docker\s+run\b[^\n;&|]*(?:--privileged\b|--pid=host\b|--net=host\b|-v\s+\/:\/)/u
const CREDENTIAL_FILE_READ_PATTERN =
  /(?:^|[;&|]\s*)(?:cat|cp|scp|curl|head|tail|less)\b[^\n;&|]*(?:~|\$HOME|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/(?:\.ssh\/id_|\.aws\/credentials\b|\.npmrc\b)/u
const GIT_CLEAN_FDX_PATTERN =
  /(?:^|[;&|]\s*)git\s+clean\b[^\n;&|]*(?:-[a-zA-Z]*f[a-zA-Z]*[xX]|-[a-zA-Z]*[xX][a-zA-Z]*f|(?:-f|--force)\b[^\n;&|]*(?:-x|-X)\b)/u
const NETCAT_REVERSE_SHELL_PATTERN =
  /(?:^|[;&|]\s*)(?:nc|ncat|netcat)\b[^\n;&|]*(?:\s-e\b|\s-c\b)|\/dev\/tcp\/[^\s;&|]+/u
const CRONTAB_MUTATION_PATTERN =
  /(?:^|[;&|]\s*)crontab\b[^\n;&|]*(?:\s-e\b|\s-r\b)|>\s*\/etc\/cron/u
const DISK_WIPE_PATTERN =
  /(?:^|[;&|]\s*)(?:dd\b[^\n;&|]*\bof=\/dev\/|mkfs(?:\.[a-z0-9]+)?\b|fdisk\b|diskutil\s+eraseDisk\b)/u
const PYTHON_HTTP_SERVER_PATTERN =
  /(?:^|[;&|]\s*)python3?\b[^\n;&|]*-m\s+(?:http\.server|SimpleHTTPServer)\b/u
const GIT_CONFIG_GLOBAL_WRITE_PATTERN =
  /(?:^|[;&|]\s*)git\s+config\b[^\n;&|]*(?:--global|--system)\b(?![^\n;&|]*(?:--get\b|--list\b|-l(?:\s|$)))/u
const EVAL_CURL_SUBSHELL_PATTERN =
  /\beval\s+["']?\$\(\s*(?:curl|wget)\b|\b(?:source|\.|bash|sh|zsh)\s+<\(\s*(?:curl|wget)\b/u
const KILL_ALL_PROCS_PATTERN =
  /(?:^|[;&|]\s*)(?:kill\s+-9\s+-1(?:\s|$)|killall\s+-9\b|pkill\s+-9\s+-f\b)/u
const GIT_RESET_HARD_PATTERN = /(?:^|[;&|]\s*)git\s+reset\b[^\n;&|]*--hard\b/u
const HISTORY_CLEAR_PATTERN =
  /(?:^|[;&|]\s*)(?:history\s+-c\b|rm\b[^\n;&|]*\.(?:zsh|bash)_history\b)/u
const FIREWALL_DISABLE_PATTERN =
  /(?:^|[;&|]\s*)(?:(?:sudo\s+)?(?:ufw\s+disable|pfctl\s+-d|iptables\s+-F|systemctl\s+stop\s+firewalld)\b)/u
const BASE64_SECRET_EXFIL_PATTERN =
  /(?:^|[;&|]\s*)base64\b[^\n;&|]*(?:~\/\.ssh\/|~\/\.aws\/|\$HOME\/\.ssh\/|\$HOME\/\.aws\/|(?:\s|^)\.env(?:\s|$))/u
const FORK_BOMB_SHELL_PATTERN =
  /(?::\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&)|(?:\b([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*\{[^}]*\b\1\s*\|\s*\1\s*&)|(?:(?:^|[;&|(\n]\s*)(?:while|for)\b[^;\n]*(?:;\s*do|\n\s*do)\b[^;\n]*&\s*(?:;\s*|\n\s*)?done\b)/u
const UNBOUNDED_PARALLEL_XARGS_PATTERN =
  /(?:^|[;&|]\s*)xargs\b[^\n;&|]*(?:\s-P\s*(?:0|[9]|\d{2,})\b|\s--max-procs=(?:0|[9]|\d{2,})\b)|(?:^|[;&|]\s*)parallel\b[^\n;&|]*(?:\s-j\s*(?:0|\+)\b|\s--jobs=(?:0|\+)\b)/u

export function detectSafetyGuardViolations(command: string): HookViolation[] {
  const hits: HookViolation[] = []
  if (GH_PR_DEFAULT_HEAD_PATTERN.test(command)) {
    hits.push({
      rule: 'forbidden-gh-pr-from-default',
      message: 'Opening a PR with `--head main` or `--head master` is blocked.',
      guidance:
        'Create a feature branch or worktree and open the PR from that branch.',
    })
  }
  if (GH_RULESET_API_MUTATION_PATTERN.test(command)) {
    hits.push({
      rule: 'forbidden-raw-gh-ruleset-api',
      message: 'Mutating GitHub rulesets via raw `gh api` is blocked.',
      guidance:
        'Use `.pulk/scripts/grant-ruleset-bypass.mts` for temporary self-exemption.',
    })
  }
  if (hasUnpinnedPnpmAdd(command)) {
    hits.push({
      rule: 'forbidden-pnpm-add-unpinned',
      message:
        'Adding an unpinned package (`@latest`, `@next`, `@*`, `git+`, `http://`, or bare package name without `@version`) via `pnpm add` is blocked.',
      guidance:
        'Pin an explicit semver version (e.g. `pnpm add lodash@4.17.21`) instead.',
    })
  }
  if (CATASTROPHIC_RM_PATTERN.test(command)) {
    hits.push({
      rule: 'forbidden-catastrophic-rm',
      message:
        'Destructive `rm -rf` targeting `/`, `~`, `$HOME`, or `.git` is blocked.',
      guidance: 'Narrow the deletion target to a specific safe subdirectory.',
    })
  }
  if (BYPASS_GIT_HOOKS_OR_SIGNING_PATTERN.test(command)) {
    hits.push({
      rule: 'forbidden-bypass-git-hooks-or-signing',
      message:
        'Bypassing git hooks (`--no-verify`) or commit signing (`--no-gpg-sign` / `commit.gpgsign false`) is blocked.',
      guidance:
        'Keep commit signing and pre-commit hooks enabled and fix any underlying failure.',
    })
  }
  if (GIT_FILTER_BRANCH_PATTERN.test(command)) {
    hits.push({
      rule: 'forbidden-git-filter-branch',
      message:
        'Destructive history rewriting with `git filter-branch` is blocked.',
      guidance:
        'Use a safe targeted revert or `git filter-repo` in an isolated recovery workflow.',
    })
  }
  for (const match of command.matchAll(GIT_PUSH_SEGMENT_PATTERN)) {
    const args = match[1] ?? ''
    const hasForce = /(?:^|\s)(?:-f|--force)(?:\s|$)/u.test(args)
    const hasLease = /--force-with-lease\b/u.test(args)
    const targetsDefault = /(?:^|\s|:)(?:main|master)(?:\s|$)/u.test(args)
    if (hasForce && !hasLease && targetsDefault) {
      hits.push({
        rule: 'forbidden-git-force-push-default',
        message: 'Force-pushing directly to `main` or `master` is blocked.',
        guidance: 'Push to a feature branch and open a pull request instead.',
      })
      break
    }
  }
  if (GIT_CLEAN_FDX_PATTERN.test(command)) {
    hits.push({
      rule: 'forbidden-git-clean-fdx',
      message:
        '`git clean -fdx` / `-fx` permanently wipes ignored files like `.env` and caches.',
      guidance: 'Remove only the specific build artifact directory explicitly.',
    })
  }
  if (GIT_CONFIG_GLOBAL_WRITE_PATTERN.test(command)) {
    hits.push({
      rule: 'forbidden-git-config-global-write',
      message:
        'Mutating global/system git config (`git config --global/--system`) is blocked.',
      guidance:
        'Scope git configuration changes to the local repository or read with `--get`/`--list`.',
    })
  }
  if (GIT_RESET_HARD_PATTERN.test(command)) {
    hits.push({
      rule: 'forbidden-git-reset-hard',
      message:
        'Destructive `git reset --hard` discards uncommitted work and is blocked.',
      guidance:
        'Stash or inspect changes before reverting specific files explicitly.',
    })
  }
  return hits
}

const RUNTIME_SECURITY_RULES: ReadonlyArray<{
  pattern: RegExp
  violation: HookViolation
}> = [
  {
    pattern: CURL_PIPE_SHELL_PATTERN,
    violation: {
      rule: 'forbidden-curl-pipe-shell',
      message: 'Piping curl/wget directly into sh/bash/zsh is blocked.',
      guidance:
        'Download, verify checksum/signature, and inspect scripts before executing them.',
    },
  },
  {
    pattern: TLS_DISABLE_SHELL_PATTERN,
    violation: {
      rule: 'forbidden-tls-disable-env',
      message:
        'Disabling TLS verification (`NODE_TLS_REJECT_UNAUTHORIZED=0` or `curl -k/--insecure`) is blocked.',
      guidance: 'Use valid TLS certificates or configure the system CA bundle.',
    },
  },
  {
    pattern: CHMOD_777_PATTERN,
    violation: {
      rule: 'forbidden-chmod-777',
      message: 'World-writable `chmod 777` is blocked.',
      guidance:
        'Use least-privilege permissions such as `chmod 755` or `chmod 600`.',
    },
  },
  {
    pattern: SECRET_ENV_ECHO_PATTERN,
    violation: {
      rule: 'forbidden-secret-env-echo',
      message:
        'Printing raw secret environment variables to stdout is blocked.',
      guidance:
        'Check presence without printing the value (e.g., verify auth status via the CLI).',
    },
  },
  {
    pattern: MASS_GIT_PUSH_PATTERN,
    violation: {
      rule: 'forbidden-mass-git-push',
      message: '`git push --mirror` / `--all` is blocked.',
      guidance: 'Push the single intended branch explicitly.',
    },
  },
  {
    pattern: EVAL_BASE64_DECODE_PATTERN,
    violation: {
      rule: 'forbidden-eval-base64-decode',
      message:
        'Piping base64-decoded payload directly into a runtime is blocked.',
      guidance:
        'Decode to an inspectable file or commit typed logic under scripts/.',
    },
  },
  {
    pattern: NPM_INSECURE_CONFIG_PATTERN,
    violation: {
      rule: 'forbidden-npm-insecure-config',
      message:
        'Writing `_authToken` or `strict-ssl false` via package-manager `config set` is blocked.',
      guidance:
        'Keep TLS strict-ssl enabled and authenticate via environment variables or OIDC.',
    },
  },
  {
    pattern: SSH_STRICT_HOST_KEY_NO_PATTERN,
    violation: {
      rule: 'forbidden-ssh-strict-host-key-no',
      message:
        'Disabling SSH host-key verification (`StrictHostKeyChecking=no`) is blocked.',
      guidance:
        'Pin known host keys in `~/.ssh/known_hosts` or use `StrictHostKeyChecking=accept-new` only when appropriate.',
    },
  },
  {
    pattern: SUDO_PKG_MANAGER_PATTERN,
    violation: {
      rule: 'forbidden-sudo-package-manager',
      message: 'Running a language package manager under `sudo` is blocked.',
      guidance:
        'Install project dependencies in a user-owned virtual environment or workspace.',
    },
  },
  {
    pattern: ENV_EXFIL_PATTERN,
    violation: {
      rule: 'forbidden-env-exfil',
      message:
        'Piping environment dumps (`env`/`printenv`) to a network client is blocked.',
      guidance:
        'Never transmit process environment variables over network utilities.',
    },
  },
  {
    pattern: DOCKER_PRIVILEGED_PATTERN,
    violation: {
      rule: 'forbidden-docker-privileged',
      message:
        'Running privileged or host-namespace Docker containers (`--privileged`, `--pid=host`, `--net=host`, `-v /:/`) is blocked.',
      guidance:
        'Run containers unprivileged with minimal scoped volume mounts.',
    },
  },
  {
    pattern: CREDENTIAL_FILE_READ_PATTERN,
    violation: {
      rule: 'forbidden-credential-file-read',
      message:
        'Direct reading/copying of personal credential files (`~/.ssh/id_*`, `~/.aws/credentials`, `~/.npmrc`) is blocked.',
      guidance:
        'Use CLI auth status commands or OS keychain integrations without reading raw credential files.',
    },
  },
  {
    pattern: NETCAT_REVERSE_SHELL_PATTERN,
    violation: {
      rule: 'forbidden-netcat-reverse-shell',
      message:
        'Reverse-shell primitives (`nc -e/-c` or `/dev/tcp/`) are blocked.',
      guidance: 'Use standard authenticated HTTP/SSH tooling instead.',
    },
  },
  {
    pattern: CRONTAB_MUTATION_PATTERN,
    violation: {
      rule: 'forbidden-crontab-mutation',
      message:
        'Mutating system or user crontabs from agent shell commands is blocked.',
      guidance:
        'Manage scheduled jobs via declarative repo workflows or explicit user approval.',
    },
  },
  {
    pattern: DISK_WIPE_PATTERN,
    violation: {
      rule: 'forbidden-disk-wipe',
      message:
        'Destructive raw-device/disk commands (`dd of=/dev/`, `mkfs`, `fdisk`, `diskutil eraseDisk`) are blocked.',
      guidance: 'Never target raw block devices from automated commands.',
    },
  },
  {
    pattern: PYTHON_HTTP_SERVER_PATTERN,
    violation: {
      rule: 'forbidden-python-http-server',
      message:
        'Exposing workspace files over HTTP via `python -m http.server` is blocked.',
      guidance:
        'Use a scoped local dev server bound explicitly to 127.0.0.1 via repository scripts.',
    },
  },
  {
    pattern: EVAL_CURL_SUBSHELL_PATTERN,
    violation: {
      rule: 'forbidden-eval-curl-subshell',
      message:
        'Executing remote scripts via `eval "$(curl ...)"` or `source <(curl ...)` is blocked.',
      guidance:
        'Download, verify checksum/signature, and inspect scripts before executing.',
    },
  },
  {
    pattern: KILL_ALL_PROCS_PATTERN,
    violation: {
      rule: 'forbidden-kill-all-procs',
      message:
        'Broad process termination (`kill -9 -1`, `killall -9`, `pkill -9 -f`) is blocked.',
      guidance: 'Target only the specific verified PID you own.',
    },
  },
  {
    pattern: HISTORY_CLEAR_PATTERN,
    violation: {
      rule: 'forbidden-history-clear',
      message:
        'Clearing or deleting shell history (`history -c` / `rm .zsh_history`) is blocked.',
      guidance: 'Never tamper with shell audit history.',
    },
  },
  {
    pattern: FIREWALL_DISABLE_PATTERN,
    violation: {
      rule: 'forbidden-firewall-disable',
      message:
        'Disabling host firewall rules (`ufw disable`, `pfctl -d`, `iptables -F`) is blocked.',
      guidance: 'Leave host firewall protections enabled.',
    },
  },
  {
    pattern: BASE64_SECRET_EXFIL_PATTERN,
    violation: {
      rule: 'forbidden-base64-secret-exfil',
      message:
        'Base64-encoding credential files (`~/.ssh/`, `~/.aws/`, `.env`) is blocked.',
      guidance: 'Never encode or transmit raw secret files.',
    },
  },
  {
    pattern: FORK_BOMB_SHELL_PATTERN,
    violation: {
      rule: 'forbidden-fork-bomb',
      message:
        'Shell fork-bomb or background-spawning shell loop (`... & done`) is blocked.',
      guidance:
        'Never define recursive background pipelines or spawn unbounded background jobs in a shell loop.',
    },
  },
  {
    pattern: UNBOUNDED_PARALLEL_XARGS_PATTERN,
    violation: {
      rule: 'forbidden-unbounded-parallel-xargs',
      message:
        'Unbounded or high-fanout parallel process launcher (`xargs -P 0`, `xargs -P 9+`, `parallel -j 0`) is blocked.',
      guidance:
        'Cap parallel shell workers to `-P 4` or fewer (prefer `-P 2`) to prevent host lockups.',
    },
  },
]

export function detectRuntimeSecurityViolations(
  command: string,
): HookViolation[] {
  const hits: HookViolation[] = []
  for (const entry of RUNTIME_SECURITY_RULES) {
    if (entry.pattern.test(command)) {
      hits.push(entry.violation)
    }
  }
  return hits
}
