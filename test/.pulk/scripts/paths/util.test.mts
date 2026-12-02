import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import {
  sharedBaseClaudeHooksPulkPath,
  sharedBuildPublishBundlePath,
  sharedCachePulkProviderAvailabilityJsonPath,
  sharedClaudeHooksRepoPath,
  sharedClaudeHooksPulkPath,
  sharedClaudeReportsPath,
  sharedClaudeSettingsJsonPath,
  sharedClaudeSettingsLocalJsonPath,
  sharedClaudeSkillsPath,
  sharedClaudeSkillsPulkSharedPulkReposJsonPath,
  sharedConfigRepoOxlintPluginPath,
  sharedConfigRepoPath,
  sharedConfigRepoRolldownConfigMtsPath,
  sharedConfigRepoPulkJsonPath,
  sharedConfigPulkOxfmtrcJsonPath,
  sharedConfigPulkOxlintPluginMjsPath,
  sharedConfigPulkOxlintPluginPath,
  sharedConfigPulkOxlintPluginPulkPath,
  sharedConfigPulkOxlintrcJsonPath,
  sharedConfigPulkPath,
  sharedConfigPulkPnpmWorkspacePulkYamlPath,
  sharedDocsPulkAgentsMdPath,
  sharedDocsPulkAgentsMdSkillModelRoutingMdPath,
  sharedFnmDataPath,
  sharedGitConfigPath,
  sharedGitIndexLockPath,
  sharedGithubActionsPath,
  sharedGithubWorkflowsPath,
  sharedHooksPulkPath,
  sharedLocalSharePath,
  sharedNodeModulesBinOxfmtPath,
  sharedNodeModulesBinRolldownPath,
  sharedNodeModulesBinTazePath,
  sharedNodeModulesPnpmPath,
  sharedOpencodeConfigJsonPath,
  sharedRepoOxlintrcJsonPath,
  sharedScriptsPulkCheckPath,
  sharedScriptsPulkFormatMtsPath,
  sharedScriptsPulkLandWorkMtsPath,
  sharedScriptsPulkSpendStatuslineRenderEntryMtsPath,
  sharedScriptsPulkPulkUrlActionMtsPath,
  sharedSystem32TarExePath,
  sharedTemplateBaseAgentsMdPath,
  sharedTemplateBaseAssetsPulkPath,
  sharedTemplateBaseClaudeHooksPulkPath,
  sharedTemplateBaseConfigPulkOxlintrcJsonPath,
  sharedTemplateBaseConfigPulkPnpmWorkspacePulkYamlPath,
  sharedTemplateBaseGithubWorkflowsPath,
  sharedTemplateBasePath,
  sharedTemplateBasePnpmWorkspaceYamlPath,
  sharedTemplateConditionalPath,
  sharedTemplateConditionalRustRustToolchainTomlPath,
  sharedTypescriptBinTscPath,
  sharedPulkHookBundlePath,
  sharedPulkOxlintrcJsonPath,
  sharedPulkPnpmWorkspacePulkYamlPath,
  sharedPulkPrettierignorePath,
  sharedPulkTsconfigCheckJsonPath,
} from '../../../../.pulk/scripts/paths/util.mts'

test('util shared path helpers join expected segments under root', () => {
  const root = path.join(path.sep, 'workspace', 'repo')

  assert.equal(
    sharedCachePulkProviderAvailabilityJsonPath(root),
    path.join(root, '.cache', 'pulk', 'provider-availability.json'),
  )
  assert.equal(
    sharedClaudeHooksPulkPath(root),
    path.join(root, '.claude', 'hooks', 'pulk'),
  )
  assert.equal(
    sharedPulkHookBundlePath(path.join(root, '.claude', 'hooks', 'pulk')),
    path.join(
      root,
      '.claude',
      'hooks',
      'pulk',
      'dist',
      'pulk-pack.generated.cjs',
    ),
  )
  assert.equal(
    sharedClaudeHooksRepoPath(root),
    path.join(root, '.claude', 'hooks', 'repo'),
  )
  assert.equal(
    sharedClaudeReportsPath(root),
    path.join(root, '.claude', 'reports'),
  )
  assert.equal(
    sharedClaudeSettingsJsonPath(root),
    path.join(root, '.claude', 'settings.json'),
  )
  assert.equal(
    sharedClaudeSkillsPath(root),
    path.join(root, '.claude', 'skills'),
  )
  assert.equal(
    sharedClaudeSkillsPulkSharedPulkReposJsonPath(root),
    path.join(
      root,
      '.claude',
      'skills',
      'pulk',
      'shared',
      'pulk-repos.json',
    ),
  )
  assert.equal(sharedGitConfigPath(root), path.join(root, '.git', 'config'))
  assert.equal(
    sharedGitIndexLockPath(root),
    path.join(root, '.git', 'index.lock'),
  )
  assert.equal(sharedConfigPulkPath(root), path.join(root, '.config', 'pulk'))
  assert.equal(
    sharedConfigPulkOxfmtrcJsonPath(root),
    path.join(root, '.config', 'pulk', 'oxfmtrc.json'),
  )
  assert.equal(
    sharedConfigPulkOxlintPluginPath(root),
    path.join(root, '.config', 'pulk', 'oxlint-plugin'),
  )
  assert.equal(
    sharedConfigPulkOxlintPluginMjsPath(root),
    path.join(root, '.config', 'pulk', 'oxlint-plugin.generated.mjs'),
  )
  assert.equal(
    sharedConfigPulkOxlintPluginPulkPath(root),
    path.join(root, '.config', 'pulk', 'oxlint-plugin', 'pulk'),
  )
  assert.equal(
    sharedConfigPulkOxlintrcJsonPath(root),
    path.join(root, '.config', 'pulk', 'oxlintrc.json'),
  )
  assert.equal(
    sharedConfigPulkPnpmWorkspacePulkYamlPath(root),
    path.join(root, '.config', 'pulk', 'pnpm-workspace.pulk.yaml'),
  )
  assert.equal(sharedConfigRepoPath(root), path.join(root, '.config', 'repo'))
  assert.equal(
    sharedConfigRepoOxlintPluginPath(root),
    path.join(root, '.config', 'repo', 'oxlint-plugin'),
  )
  assert.equal(
    sharedConfigRepoRolldownConfigMtsPath(root),
    path.join(root, '.config', 'repo', 'rolldown.config.mts'),
  )
  assert.equal(
    sharedConfigRepoPulkJsonPath(root),
    path.join(root, '.config', 'repo', 'pulk.json'),
  )
  assert.equal(
    sharedGithubActionsPath(root),
    path.join(root, '.github', 'actions'),
  )
  assert.equal(
    sharedGithubWorkflowsPath(root),
    path.join(root, '.github', 'workflows'),
  )
  assert.equal(sharedLocalSharePath(root), path.join(root, '.local', 'share'))
  assert.equal(
    sharedFnmDataPath(root),
    path.join(root, '.local', 'share', 'fnm'),
  )
  assert.equal(
    sharedBuildPublishBundlePath(root),
    path.join(root, 'build', 'publish-bundle'),
  )
  assert.equal(
    sharedDocsPulkAgentsMdPath(root),
    path.join(root, 'docs', 'pulk', 'agents.md'),
  )
  assert.equal(
    sharedDocsPulkAgentsMdSkillModelRoutingMdPath(root),
    path.join(root, 'docs', 'pulk', 'agents.md', 'skill-model-routing.md'),
  )
  assert.equal(
    sharedPulkPrettierignorePath(root),
    path.join(root, 'pulk', '.prettierignore'),
  )
  assert.equal(
    sharedPulkOxlintrcJsonPath(root),
    path.join(root, 'pulk', 'oxlintrc.json'),
  )
  assert.equal(
    sharedPulkPnpmWorkspacePulkYamlPath(root),
    path.join(root, 'pulk', 'pnpm-workspace.pulk.yaml'),
  )
  assert.equal(
    sharedPulkTsconfigCheckJsonPath(root),
    path.join(root, 'pulk', 'tsconfig.check.json'),
  )
  assert.equal(sharedHooksPulkPath(root), path.join(root, 'hooks', 'pulk'))
  assert.equal(
    sharedNodeModulesBinOxfmtPath(root),
    path.join(root, 'node_modules', '.bin', 'oxfmt'),
  )
  assert.equal(
    sharedNodeModulesBinRolldownPath(root),
    path.join(root, 'node_modules', '.bin', 'rolldown'),
  )
  assert.equal(
    sharedNodeModulesBinTazePath(root),
    path.join(root, 'node_modules', '.bin', 'taze'),
  )
  assert.equal(
    sharedNodeModulesPnpmPath(root),
    path.join(root, 'node_modules', '.pnpm'),
  )
  assert.equal(
    sharedRepoOxlintrcJsonPath(root),
    path.join(root, 'repo', 'oxlintrc.json'),
  )
  assert.equal(
    sharedScriptsPulkCheckPath(root),
    path.join(root, 'scripts', 'pulk', 'check'),
  )
  assert.equal(
    sharedScriptsPulkPulkUrlActionMtsPath(root),
    path.join(root, 'scripts', 'pulk', 'pulk-url-action.mts'),
  )
  assert.equal(
    sharedScriptsPulkFormatMtsPath(root),
    path.join(root, 'scripts', 'pulk', 'format.mts'),
  )
  assert.equal(
    sharedScriptsPulkLandWorkMtsPath(root),
    path.join(root, 'scripts', 'pulk', 'land.mts'),
  )
  assert.equal(
    sharedScriptsPulkSpendStatuslineRenderEntryMtsPath(root),
    path.join(root, 'scripts', 'pulk', 'spend-statusline-render-entry.mts'),
  )
  assert.equal(
    sharedTypescriptBinTscPath(root),
    path.join(root, 'typescript', 'bin', 'tsc'),
  )
  assert.equal(
    sharedSystem32TarExePath(root),
    path.join(root, 'System32', 'tar.exe'),
  )
  assert.equal(
    sharedBaseClaudeHooksPulkPath(root),
    path.join(root, 'base', 'universal', '.claude', 'hooks', 'pulk'),
  )
  assert.equal(
    sharedTemplateBasePath(root),
    path.join(root, 'template', 'base', 'universal'),
  )
  assert.equal(
    sharedTemplateBaseClaudeHooksPulkPath(root),
    path.join(
      root,
      'template',
      'base',
      'universal',
      '.claude',
      'hooks',
      'pulk',
    ),
  )
  assert.equal(
    sharedTemplateBaseConfigPulkOxlintrcJsonPath(root),
    path.join(
      root,
      'template',
      'base',
      'universal',
      '.config',
      'pulk',
      'oxlintrc.json',
    ),
  )
  assert.equal(
    sharedTemplateBaseConfigPulkPnpmWorkspacePulkYamlPath(root),
    path.join(
      root,
      'template',
      'base',
      'universal',
      '.config',
      'pulk',
      'pnpm-workspace.pulk.yaml',
    ),
  )
  assert.equal(
    sharedTemplateBaseGithubWorkflowsPath(root),
    path.join(root, 'template', 'base', 'universal', '.github', 'workflows'),
  )
  assert.equal(
    sharedTemplateBaseAgentsMdPath(root),
    path.join(root, 'template', 'base', 'universal', 'AGENTS.md'),
  )
  assert.equal(
    sharedTemplateBaseAssetsPulkPath(root),
    path.join(root, 'template', 'base', 'universal', 'assets', 'pulk'),
  )
  assert.equal(
    sharedTemplateBasePnpmWorkspaceYamlPath(root),
    path.join(root, 'template', 'base', 'universal', 'pnpm-workspace.yaml'),
  )
  assert.equal(
    sharedTemplateConditionalPath(root),
    path.join(root, 'template', 'base', 'conditional'),
  )
  assert.equal(
    sharedTemplateConditionalRustRustToolchainTomlPath(root),
    path.join(
      root,
      'template',
      'base',
      'conditional',
      'rust',
      'rust-toolchain.toml',
    ),
  )
  assert.equal(
    sharedClaudeSettingsLocalJsonPath(root),
    path.join(root, '.claude', 'settings.local.json'),
  )
  assert.equal(
    sharedOpencodeConfigJsonPath(root),
    path.join(root, '.opencode', 'opencode.json'),
  )
})
