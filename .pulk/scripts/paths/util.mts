import path from 'node:path'

export const HOOK_INFRA_DIRS: ReadonlySet<string> = new Set(['dist', 'shared'])
export const SKILL_INFRA_DIRS: ReadonlySet<string> = new Set(['shared'])
export const LINT_RULE_INFRA_DIRS: ReadonlySet<string> = new Set(['shared'])
export const CHECK_SCRIPT_INFRA_DIRS: ReadonlySet<string> = new Set(['shared'])
export const GIT_HOOK_INFRA_DIRS: ReadonlySet<string> = new Set(['shared'])

export function sharedCachePulkProviderAvailabilityJsonPath(
  root: string,
): string {
  return path.join(root, '.cache', 'pulk', 'provider-availability.json')
}

export function sharedClaudeHooksPulkPath(root: string): string {
  return path.join(root, '.claude', 'hooks', 'pulk')
}

export function sharedPulkHookBundlePath(pulkHooksDir: string): string {
  return path.join(pulkHooksDir, 'dist', 'pulk-pack.generated.cjs')
}

export function sharedClaudeHooksRepoPath(root: string): string {
  return path.join(root, '.claude', 'hooks', 'repo')
}

export function sharedClaudeReportsPath(root: string): string {
  return path.join(root, '.claude', 'reports')
}

export function sharedClaudeSettingsJsonPath(root: string): string {
  return path.join(root, '.claude', 'settings.json')
}

export function sharedClaudeSkillsPath(root: string): string {
  return path.join(root, '.claude', 'skills')
}

export function sharedClaudeSkillsPulkSharedPulkReposJsonPath(
  root: string,
): string {
  return path.join(
    root,
    '.claude',
    'skills',
    'pulk',
    'shared',
    'pulk-repos.json',
  )
}

export function sharedGitConfigPath(root: string): string {
  return path.join(root, '.git', 'config')
}

export function sharedGitIndexLockPath(root: string): string {
  return path.join(root, '.git', 'index.lock')
}

export function sharedConfigPulkPath(root: string): string {
  return path.join(root, '.config', 'pulk')
}

export function sharedConfigPulkOxfmtrcJsonPath(root: string): string {
  return path.join(root, '.config', 'pulk', 'oxfmtrc.json')
}

export function sharedConfigPulkOxlintPluginPath(root: string): string {
  return path.join(root, '.config', 'pulk', 'oxlint-plugin')
}

export function sharedConfigPulkOxlintPluginMjsPath(root: string): string {
  return path.join(root, '.config', 'pulk', 'oxlint-plugin.generated.mjs')
}

export function sharedConfigPulkOxlintPluginPulkPath(root: string): string {
  return path.join(root, '.config', 'pulk', 'oxlint-plugin', 'pulk')
}

export function sharedConfigPulkOxlintrcJsonPath(root: string): string {
  return path.join(root, '.config', 'pulk', 'oxlintrc.json')
}

export function sharedConfigPulkPnpmWorkspacePulkYamlPath(
  root: string,
): string {
  return path.join(root, '.config', 'pulk', 'pnpm-workspace.pulk.yaml')
}

export function sharedConfigRepoPath(root: string): string {
  return path.join(root, '.config', 'repo')
}

export function sharedConfigRepoOxlintPluginPath(root: string): string {
  return path.join(root, '.config', 'repo', 'oxlint-plugin')
}

export function sharedConfigRepoRolldownConfigMtsPath(root: string): string {
  return path.join(root, '.config', 'repo', 'rolldown.config.mts')
}

export function sharedConfigRepoPulkJsonPath(root: string): string {
  return path.join(root, '.config', 'repo', 'pulk.json')
}

export function sharedGithubActionsPath(root: string): string {
  return path.join(root, '.github', 'actions')
}

export function sharedGithubWorkflowsPath(root: string): string {
  return path.join(root, '.github', 'workflows')
}

export function sharedLocalSharePath(root: string): string {
  return path.join(root, '.local', 'share')
}

export function sharedFnmDataPath(root: string): string {
  return path.join(sharedLocalSharePath(root), 'fnm')
}

export function sharedBuildPublishBundlePath(root: string): string {
  return path.join(root, 'build', 'publish-bundle')
}

export function sharedDocsPulkAgentsMdPath(root: string): string {
  return path.join(root, 'docs', 'pulk', 'agents.md')
}

export function sharedDocsPulkAgentsMdSkillModelRoutingMdPath(
  root: string,
): string {
  return path.join(root, 'docs', 'pulk', 'agents.md', 'skill-model-routing.md')
}

export function sharedPulkPrettierignorePath(root: string): string {
  return path.join(root, 'pulk', '.prettierignore')
}

export function sharedPulkOxlintrcJsonPath(root: string): string {
  return path.join(root, 'pulk', 'oxlintrc.json')
}

export function sharedPulkPnpmWorkspacePulkYamlPath(root: string): string {
  return path.join(root, 'pulk', 'pnpm-workspace.pulk.yaml')
}

export function sharedPulkTsconfigCheckJsonPath(root: string): string {
  return path.join(root, 'pulk', 'tsconfig.check.json')
}

export function sharedHooksPulkPath(root: string): string {
  return path.join(root, 'hooks', 'pulk')
}

export function sharedNodeModulesBinOxfmtPath(root: string): string {
  return path.join(root, 'node_modules', '.bin', 'oxfmt')
}

export function sharedNodeModulesBinRolldownPath(root: string): string {
  return path.join(root, 'node_modules', '.bin', 'rolldown')
}

export function sharedNodeModulesBinTazePath(root: string): string {
  return path.join(root, 'node_modules', '.bin', 'taze')
}

export function sharedNodeModulesPnpmPath(root: string): string {
  return path.join(root, 'node_modules', '.pnpm')
}

export function sharedRepoOxlintrcJsonPath(root: string): string {
  return path.join(root, 'repo', 'oxlintrc.json')
}

export function sharedScriptsPulkCheckPath(root: string): string {
  return path.join(root, 'scripts', 'pulk', 'check')
}

export function sharedScriptsPulkPulkUrlActionMtsPath(root: string): string {
  return path.join(root, 'scripts', 'pulk', 'pulk-url-action.mts')
}

export function sharedScriptsPulkFormatMtsPath(root: string): string {
  return path.join(root, 'scripts', 'pulk', 'format.mts')
}

export function sharedScriptsPulkLandWorkMtsPath(root: string): string {
  return path.join(root, 'scripts', 'pulk', 'land.mts')
}

export function sharedScriptsPulkSpendStatuslineRenderEntryMtsPath(
  root: string,
): string {
  return path.join(
    root,
    'scripts',
    'pulk',
    'spend-statusline-render-entry.mts',
  )
}

export function sharedTypescriptBinTscPath(root: string): string {
  return path.join(root, 'typescript', 'bin', 'tsc')
}

export function sharedSystem32TarExePath(root: string): string {
  return path.join(root, 'System32', 'tar.exe')
}

export function sharedBaseClaudeHooksPulkPath(root: string): string {
  return path.join(root, 'base', 'universal', '.claude', 'hooks', 'pulk')
}

export function sharedTemplateBasePath(root: string): string {
  return path.join(root, 'template', 'base', 'universal')
}

export function sharedTemplateBaseClaudeHooksPulkPath(root: string): string {
  return path.join(
    root,
    'template',
    'base',
    'universal',
    '.claude',
    'hooks',
    'pulk',
  )
}

export function sharedTemplateBaseConfigPulkOxlintrcJsonPath(
  root: string,
): string {
  return path.join(
    root,
    'template',
    'base',
    'universal',
    '.config',
    'pulk',
    'oxlintrc.json',
  )
}

export function sharedTemplateBaseConfigPulkPnpmWorkspacePulkYamlPath(
  root: string,
): string {
  return path.join(
    root,
    'template',
    'base',
    'universal',
    '.config',
    'pulk',
    'pnpm-workspace.pulk.yaml',
  )
}

export function sharedTemplateBaseGithubWorkflowsPath(root: string): string {
  return path.join(
    root,
    'template',
    'base',
    'universal',
    '.github',
    'workflows',
  )
}

export function sharedTemplateBaseAgentsMdPath(root: string): string {
  return path.join(sharedTemplateBasePath(root), 'AGENTS.md')
}

export function sharedTemplateBaseAssetsPulkPath(root: string): string {
  return path.join(root, 'template', 'base', 'universal', 'assets', 'pulk')
}

export function sharedTemplateBasePnpmWorkspaceYamlPath(root: string): string {
  return path.join(root, 'template', 'base', 'universal', 'pnpm-workspace.yaml')
}

export function sharedTemplateConditionalPath(root: string): string {
  return path.join(root, 'template', 'base', 'conditional')
}

export function sharedTemplateConditionalRustRustToolchainTomlPath(
  root: string,
): string {
  return path.join(
    root,
    'template',
    'base',
    'conditional',
    'rust',
    'rust-toolchain.toml',
  )
}

export function sharedClaudeSettingsLocalJsonPath(root: string): string {
  return path.join(root, '.claude', 'settings.local.json')
}

export function sharedOpencodeConfigJsonPath(root: string): string {
  return path.join(root, '.opencode', 'opencode.json')
}
