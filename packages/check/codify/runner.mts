/**
 * @file Section-check execution helper for the unified codify gate.
 *   Runs every standalone repository check module and returns summarized
 *   report sections along with an aggregate pass/fail boolean.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'

import { saveCleanBlobCache } from './cache/blob.mts'
import { withPrefetchedRepoIndexAsync } from './cache/prefetch.mts'
export { withPrefetchedRepoIndexAsync } from './cache/prefetch.mts'
import { withRepoFileIndex } from './shared.mts'

import { checkAgentBrowser } from './checks/agent-browser.mts'
import { checkAgentsIndex } from './checks/agents-index.mts'
import { checkAiCatalog } from './checks/ai-catalog.mts'
import { checkApiSpecs } from './checks/api-specs.mts'
import { checkAstGrepConfig } from './checks/ast-grep-config.mts'
import { checkBinarySigning } from './checks/binary-signing.mts'
import { checkBinScripts } from './checks/bin-scripts.mts'
import { checkBundles } from './checks/bundles.mts'
import { checkCargoConfig } from './checks/cargo-config.mts'
import { checkCatalogSelfContainment } from './checks/catalog-self-containment.mts'
import { checkCaseCollisions } from './checks/case-collisions.mts'
import { checkChangelog } from './checks/changelog.mts'
import { checkClaudeSettings } from './checks/claude-settings.mts'
import { checkCodeHygiene } from './checks/code-hygiene.mts'
import { checkCodexConfig } from './checks/codex-config.mts'
import { checkConfigSecurity } from './checks/config-security.mts'
import { checkDevcontainer } from './checks/devcontainer.mts'
import { checkDockerCompose } from './checks/docker-compose.mts'
import { checkDockerHygiene } from './checks/docker-hygiene.mts'
import { checkEdgeHosting } from './checks/edge-hosting.mts'
import { checkEditorconfig } from './checks/editorconfig.mts'
import { checkEmptyFiles } from './checks/empty-files.mts'
import { checkEngines } from './checks/engines.mts'
import { checkEnvExample } from './checks/env-example.mts'
import { checkErasableTs } from './checks/erasable-ts.mts'
import { checkFileSizes } from './checks/file-size.mts'
import { checkForbiddenFiles } from './checks/forbidden-files.mts'
import { checkGitAuthors } from './checks/git-authors.mts'
import { checkGitHygiene } from './checks/git-hygiene.mts'
import { checkGitattributes } from './checks/gitattributes.mts'
import { checkGithooks } from './checks/githooks.mts'
import { checkGithubGovernance } from './checks/github-governance.mts'
import { checkGithubMeta } from './checks/github-meta.mts'
import { checkGhcr } from './checks/ghcr.mts'
import { checkExplicitStateMachines } from './checks/explicit-state-machines.mts'
import { checkGitignore } from './checks/gitignore.mts'
import { checkNpmWebContext } from './checks/npm-web-context.mts'
import { checkGoMod } from './checks/go-mod.mts'
import { checkGovernanceSettings } from './checks/governance-settings.mts'
import { checkHelmCharts } from './checks/helm-chart.mts'
import { checkHtmlHygiene } from './checks/html-hygiene.mts'
import { checkImageOptConfig } from './checks/image-opt-config.mts'
import { checkJavaGradle } from './checks/java-gradle.mts'
import { checkJsonIntegrity } from './checks/json-integrity.mts'
import { checkK8sHygiene } from './checks/k8s-hygiene.mts'
import { checkLicense } from './checks/license.mts'
import { checkLinterConfig } from './checks/linter-config.mts'
import { checkLockfileHygiene } from './checks/lockfile-hygiene.mts'
import { checkCanon } from './checks/canon.mts'
import { checkMakefileHygiene } from './checks/makefile-hygiene.mts'
import { checkMarkdownHygiene } from './checks/markdown-hygiene.mts'
import { checkMcpConfig } from './checks/mcp-config.mts'
import { checkMiseConfig } from './checks/mise-config.mts'
import { checkMiseLock } from './checks/mise-lock.mts'
import { checkNoBarrelFiles } from './checks/no-barrel-files.mts'
import { checkSourceInvariants } from './invariants/run.mts'
import { checkNodeImports } from './checks/node-imports.mts'
import { checkNodeVersion } from './checks/node-version.mts'
import { checkNpmrc } from './checks/npmrc.mts'
import { checkOpencodeConfig } from './checks/opencode-config.mts'
import { checkOxfmtConfig } from './checks/oxfmt-config.mts'
import { checkWorkspacePackageExports } from './checks/package-exports.mts'
import { checkPackageIdentity } from './checks/package-identity.mts'
import { checkPackageManager } from './checks/package-manager.mts'
import { checkPackageReadmes } from './checks/package-readmes.mts'
import { checkPackageScripts } from './checks/package-scripts.mts'
import { checkPackageSecurity } from './checks/package-security.mts'
import { checkPatches } from './checks/patches.mts'
import { checkPerfBaselines } from './checks/perf-baselines.mts'
import { checkPnpmWorkspace } from './checks/pnpm-workspace.mts'
import { checkPrecommitConfig } from './checks/precommit-config.mts'
import { scanProseRecipes } from './checks/prose-recipes.mts'
import { checkPublicSurface } from './checks/public-surface.mts'
import { checkPythonConfig } from './checks/python-config.mts'
import { checkReadme } from './checks/readme.mts'
import { checkRenovateConfig } from './checks/renovate-config.mts'
import type { CodifyReport } from './report.mts'
import { checkRubyGemfile } from './checks/ruby-gemfile.mts'
import { checkSchemaFiles } from './checks/schema-files.mts'
import { checkScriptImports } from './checks/script-imports.mts'
import { checkScriptSurface } from './checks/script-surface.mts'
import { checkSecrets } from './checks/secrets.mts'
import { checkGuardBypass } from './hook/bypass.mts'
import { checkShellScripts } from './checks/shell-scripts.mts'
import { checkSkillsCatalog } from './checks/skills.mts'
import { checkSnippetsLock } from './checks/snippets-lock.mts'
import { checkSupplyChainConfig } from './checks/supply-chain-config.mts'
import { checkSvgHygiene } from './checks/svg-hygiene.mts'
import { checkSymlinks } from './checks/symlinks.mts'
import { checkTelemetryLockdown } from './checks/telemetry-lockdown.mts'
import { checkTemplateHygiene } from './checks/template-hygiene.mts'
import { checkTerraformHygiene } from './checks/terraform-hygiene.mts'
import { checkTestHygiene } from './checks/test-hygiene.mts'
import { checkTextHygiene } from './checks/text-hygiene.mts'
import { checkTimelessDocs } from './checks/timeless-docs.mts'
import { checkTsconfigs } from './checks/tsconfig.mts'
import { checkUpstream } from './checks/upstream.mts'
import { checkPulkChecks } from './checks/pulk-checks.mts'
import { checkPulkConfig } from './checks/pulk-config.mts'
import { checkWorkflows } from './checks/workflows.mts'
import { checkWorkspaceDeps } from './checks/workspace-deps.mts'
import { checkWorkspaceSoak } from './checks/workspace-soak.mts'
import { checkAnsibleHygiene } from './checks/ansible-hygiene.mts'
import { checkBiomeConfig } from './checks/biome-config.mts'
import { checkBunConfig } from './checks/bun-config.mts'
import { checkCircleciConfig } from './checks/circleci-config.mts'
import { checkCodifyWiring } from './checks/codify-wiring.mts'
import { checkTestWiring } from './checks/test-wiring.mts'
import { checkDenoConfig } from './checks/deno-config.mts'
import { checkDotnetProject } from './checks/dotnet-project.mts'
import { checkGitlabCi } from './checks/gitlab-ci.mts'
import { checkGraphqlHygiene } from './checks/graphql-hygiene.mts'
import { checkMarkdownlintConfig } from './checks/markdownlint-config.mts'
import { checkNginxConfig } from './checks/nginx-config.mts'
import { checkNixFlake } from './checks/nix-flake.mts'
import { checkPlaywrightConfig } from './checks/playwright-config.mts'
import { checkPrettierIgnore } from './checks/prettier-ignore.mts'
import { checkProtobufHygiene } from './checks/protobuf-hygiene.mts'
import { checkRolldownConfig } from './checks/rolldown-config.mts'
import { checkSqlHygiene } from './checks/sql-hygiene.mts'
import { checkSwiftPackage } from './checks/swift-package.mts'
import { checkSystemdUnits } from './checks/systemd-units.mts'
import { checkTazeConfig } from './checks/taze-config.mts'
import { checkVitestConfig } from './checks/vitest-config.mts'
import { checkAwsSamCfn } from './checks/aws-sam-cfn.mts'
import { checkCaddyfile } from './checks/caddyfile.mts'
import { checkClaudePlugin } from './checks/claude-plugin.mts'
import { checkCspHeaders } from './checks/csp-headers.mts'
import { checkDartPubspec } from './checks/dart-pubspec.mts'
import { checkDockerignore } from './checks/dockerignore.mts'
import { checkElixirMix } from './checks/elixir-mix.mts'
import { checkHaproxyConfig } from './checks/haproxy-config.mts'
import { checkHtaccessConfig } from './checks/htaccess-config.mts'
import { checkJustfileTaskfile } from './checks/justfile-taskfile.mts'
import { checkMavenPom } from './checks/maven-pom.mts'
import { checkNpmignore } from './checks/npmignore.mts'
import { checkPackerConfig } from './checks/packer-config.mts'
import { checkPhpComposer } from './checks/php-composer.mts'
import { checkPulumiConfig } from './checks/pulumi-config.mts'
import { checkRobotsSecurityTxt } from './checks/robots-security-txt.mts'
import { checkServerlessConfig } from './checks/serverless-config.mts'
import { checkTurboNxConfig } from './checks/turbo-nx-config.mts'
import { checkVagrantfile } from './checks/vagrantfile.mts'
import { checkViteConfig } from './checks/vite-config.mts'
import { checkArgoFlux } from './checks/argo-flux.mts'
import { checkAstroSvelteConfig } from './checks/astro-svelte-config.mts'
import { checkAzurePipelines } from './checks/azure-pipelines.mts'
import { checkBazelConfig } from './checks/bazel-config.mts'
import { checkBitbucketPipelines } from './checks/bitbucket-pipelines.mts'
import { checkBuildkitePipeline } from './checks/buildkite-pipeline.mts'
import { checkCmakeHygiene } from './checks/cmake-hygiene.mts'
import { checkConanVcpkg } from './checks/conan-vcpkg.mts'
import { checkCursorRules } from './checks/cursor-rules.mts'
import { checkEslintConfig } from './checks/eslint-config.mts'
import { checkGoreleaserConfig } from './checks/goreleaser-config.mts'
import { checkJestConfig } from './checks/jest-config.mts'
import { checkKustomizeConfig } from './checks/kustomize-config.mts'
import { checkMesonBuild } from './checks/meson-build.mts'
import { checkNextConfig } from './checks/next-config.mts'
import { checkPrometheusConfig } from './checks/prometheus-config.mts'
import { checkStorybookConfig } from './checks/storybook-config.mts'
import { checkTravisCi } from './checks/travis-ci.mts'
import { checkVscodeSettings } from './checks/vscode-settings.mts'
import { checkZigBuild } from './checks/zig-build.mts'
import { checkCrossFileParity } from './checks/cross-file-parity.mts'
import { checkDeclarativeRulePacks } from './rules/packs.mts'

export type RepoReportSections = Omit<
  CodifyReport,
  | 'ok'
  | 'catalog'
  | 'catalogQuality'
  | 'codifyFloor'
  | 'outputs'
  | 'dataPlacement'
  | 'shellHook'
>

function resolveProsePaths(rootDir: string, includeDocs: boolean): string[] {
  const paths = ['skills', 'agents', '.agents']
  if (existsSync(path.resolve(rootDir, 'packages/ai/catalog/skills'))) {
    paths.push('packages/ai/catalog/skills')
  }
  if (includeDocs) {
    paths.push('docs')
  }
  return paths
}

function summarize<T extends { ok: boolean; violations: readonly unknown[] }>(
  result: T,
): Omit<T, 'violations'> & { violations: number } {
  const { violations, ...rest } = result
  return { ...rest, violations: violations.length }
}

export function runRepoSectionChecks(
  rootDir: string,
  includeDocs: boolean,
): { ok: boolean; sections: RepoReportSections } {
  return withRepoFileIndex(rootDir, index => {
    if (index.cleanBlobs) {
      index.cleanBlobs.deferSave = true
    }
    const agentsIndexSummary = checkAgentsIndex(rootDir)
    const sections: RepoReportSections = {
      agentsIndex: {
        ok: agentsIndexSummary.ok,
        indexedDocs: agentsIndexSummary.indexedDocs.length,
        violations: agentsIndexSummary.violations.length,
      },
      codeHygiene: summarize(checkCodeHygiene(rootDir)),
      packageExports: summarize(checkWorkspacePackageExports(rootDir)),
      scriptImports: summarize(checkScriptImports(rootDir)),
      scriptSurface: summarize(checkScriptSurface(rootDir)),
      skills: summarize(checkSkillsCatalog(rootDir)),
      workspaceSoak: summarize(checkWorkspaceSoak(rootDir)),
      workflows: summarize(checkWorkflows(rootDir)),
      forbiddenFiles: summarize(checkForbiddenFiles(rootDir)),
      gitHygiene: summarize(checkGitHygiene(rootDir)),
      supplyChainConfig: summarize(checkSupplyChainConfig(rootDir)),
      packageScripts: summarize(checkPackageScripts(rootDir)),
      packageReadmes: summarize(checkPackageReadmes({ rootDir })),
      linterConfig: summarize(checkLinterConfig(rootDir)),
      perfBaselines: summarize(checkPerfBaselines(rootDir)),
      packageIdentity: summarize(checkPackageIdentity(rootDir)),
      canon: summarize(checkCanon(rootDir)),
      telemetryLockdown: summarize(checkTelemetryLockdown(rootDir)),
      publicSurface: summarize(checkPublicSurface(rootDir)),
      fileSize: summarize(checkFileSizes(rootDir)),
      testHygiene: summarize(checkTestHygiene(rootDir)),
      jsonIntegrity: summarize(checkJsonIntegrity(rootDir)),
      tsconfig: summarize(checkTsconfigs(rootDir)),
      upstream: summarize(checkUpstream(rootDir)),
      engines: summarize(checkEngines(rootDir)),
      readme: summarize(checkReadme(rootDir)),
      npmrc: summarize(checkNpmrc(rootDir)),
      cargoConfig: summarize(checkCargoConfig(rootDir)),
      goMod: summarize(checkGoMod(rootDir)),
      dockerHygiene: summarize(checkDockerHygiene(rootDir)),
      secrets: summarize(checkSecrets(rootDir)),
      changelog: summarize(checkChangelog(rootDir)),
      license: summarize(checkLicense(rootDir)),
      markdownHygiene: summarize(checkMarkdownHygiene(rootDir)),
      timelessDocs: summarize(checkTimelessDocs(rootDir)),
      pythonConfig: summarize(checkPythonConfig(rootDir)),
      githubMeta: summarize(checkGithubMeta(rootDir)),
      ghcr: summarize(checkGhcr(rootDir)),
      mcpConfig: summarize(checkMcpConfig(rootDir)),
      editorconfig: summarize(checkEditorconfig(rootDir)),
      textHygiene: summarize(checkTextHygiene(rootDir)),
      packageSecurity: summarize(checkPackageSecurity(rootDir)),
      lockfileHygiene: summarize(checkLockfileHygiene(rootDir)),
      svgHygiene: summarize(checkSvgHygiene(rootDir)),
      htmlHygiene: summarize(checkHtmlHygiene(rootDir)),
      miseConfig: summarize(checkMiseConfig(rootDir)),
      nodeVersion: summarize(checkNodeVersion(rootDir)),
      gitattributes: summarize(checkGitattributes(rootDir)),
      'explicit-state-machines': summarize(checkExplicitStateMachines(rootDir)),
      gitignore: summarize(checkGitignore(rootDir)),
      'npm-web-context': summarize(checkNpmWebContext(rootDir)),
      pnpmWorkspace: summarize(checkPnpmWorkspace(rootDir)),
      claudeSettings: summarize(checkClaudeSettings(rootDir)),
      opencodeConfig: summarize(checkOpencodeConfig(rootDir)),
      githooks: summarize(checkGithooks(rootDir)),
      binScripts: summarize(checkBinScripts(rootDir)),
      patches: summarize(checkPatches(rootDir)),
      configSecurity: summarize(checkConfigSecurity(rootDir)),
      githubGovernance: summarize(checkGithubGovernance(rootDir)),
      codexConfig: summarize(checkCodexConfig(rootDir)),
      agentBrowser: summarize(checkAgentBrowser(rootDir)),
      guardBypass: summarize(checkGuardBypass(rootDir)),
      gitAuthors: summarize(checkGitAuthors(rootDir)),
      pulkConfig: summarize(checkPulkConfig(rootDir)),
      shellScripts: summarize(checkShellScripts(rootDir)),
      oxfmtConfig: summarize(checkOxfmtConfig(rootDir)),
      schemaFiles: summarize(checkSchemaFiles(rootDir)),
      envExample: summarize(checkEnvExample(rootDir)),
      dockerCompose: summarize(checkDockerCompose(rootDir)),
      k8sHygiene: summarize(checkK8sHygiene(rootDir)),
      terraformHygiene: summarize(checkTerraformHygiene(rootDir)),
      miseLock: summarize(checkMiseLock(rootDir)),
      snippetsLock: summarize(checkSnippetsLock(rootDir)),
      imageOptConfig: summarize(checkImageOptConfig(rootDir)),
      governanceSettings: summarize(checkGovernanceSettings(rootDir)),
      templateHygiene: summarize(checkTemplateHygiene(rootDir)),
      symlinks: summarize(checkSymlinks(rootDir)),
      caseCollisions: summarize(checkCaseCollisions(rootDir)),
      emptyFiles: summarize(checkEmptyFiles(rootDir)),
      packageManager: summarize(checkPackageManager(rootDir)),
      apiSpecs: summarize(checkApiSpecs(rootDir)),
      astGrepConfig: summarize(checkAstGrepConfig(rootDir)),
      binarySigning: summarize(checkBinarySigning(rootDir)),
      makefileHygiene: summarize(checkMakefileHygiene(rootDir)),
      pulkChecks: summarize(checkPulkChecks(rootDir)),
      bundles: summarize(checkBundles(rootDir)),
      aiCatalog: summarize(checkAiCatalog(rootDir)),
      erasableTs: summarize(checkErasableTs(rootDir)),
      nodeImports: summarize(checkNodeImports(rootDir)),
      workspaceDeps: summarize(checkWorkspaceDeps(rootDir)),
      devcontainer: summarize(checkDevcontainer(rootDir)),
      precommitConfig: summarize(checkPrecommitConfig(rootDir)),
      renovateConfig: summarize(checkRenovateConfig(rootDir)),
      helmCharts: summarize(checkHelmCharts(rootDir)),
      rubyGemfile: summarize(checkRubyGemfile(rootDir)),
      javaGradle: summarize(checkJavaGradle(rootDir)),
      edgeHosting: summarize(checkEdgeHosting(rootDir)),
      markdownlintConfig: summarize(checkMarkdownlintConfig(rootDir)),
      tazeConfig: summarize(checkTazeConfig(rootDir)),
      vitestConfig: summarize(checkVitestConfig(rootDir)),
      playwrightConfig: summarize(checkPlaywrightConfig(rootDir)),
      rolldownConfig: summarize(checkRolldownConfig(rootDir)),
      prettierIgnore: summarize(checkPrettierIgnore(rootDir)),
      sqlHygiene: summarize(checkSqlHygiene(rootDir)),
      graphqlHygiene: summarize(checkGraphqlHygiene(rootDir)),
      protobufHygiene: summarize(checkProtobufHygiene(rootDir)),
      nginxConfig: summarize(checkNginxConfig(rootDir)),
      systemdUnits: summarize(checkSystemdUnits(rootDir)),
      ansibleHygiene: summarize(checkAnsibleHygiene(rootDir)),
      gitlabCi: summarize(checkGitlabCi(rootDir)),
      circleciConfig: summarize(checkCircleciConfig(rootDir)),
      biomeConfig: summarize(checkBiomeConfig(rootDir)),
      denoConfig: summarize(checkDenoConfig(rootDir)),
      bunConfig: summarize(checkBunConfig(rootDir)),
      nixFlake: summarize(checkNixFlake(rootDir)),
      swiftPackage: summarize(checkSwiftPackage(rootDir)),
      dotnetProject: summarize(checkDotnetProject(rootDir)),
      claudePlugin: summarize(checkClaudePlugin(rootDir)),
      viteConfig: summarize(checkViteConfig(rootDir)),
      dockerignore: summarize(checkDockerignore(rootDir)),
      npmignore: summarize(checkNpmignore(rootDir)),
      turboNxConfig: summarize(checkTurboNxConfig(rootDir)),
      cspHeaders: summarize(checkCspHeaders(rootDir)),
      robotsSecurityTxt: summarize(checkRobotsSecurityTxt(rootDir)),
      htaccessConfig: summarize(checkHtaccessConfig(rootDir)),
      caddyfile: summarize(checkCaddyfile(rootDir)),
      haproxyConfig: summarize(checkHaproxyConfig(rootDir)),
      awsSamCfn: summarize(checkAwsSamCfn(rootDir)),
      serverlessConfig: summarize(checkServerlessConfig(rootDir)),
      pulumiConfig: summarize(checkPulumiConfig(rootDir)),
      vagrantfile: summarize(checkVagrantfile(rootDir)),
      packerConfig: summarize(checkPackerConfig(rootDir)),
      phpComposer: summarize(checkPhpComposer(rootDir)),
      elixirMix: summarize(checkElixirMix(rootDir)),
      dartPubspec: summarize(checkDartPubspec(rootDir)),
      mavenPom: summarize(checkMavenPom(rootDir)),
      justfileTaskfile: summarize(checkJustfileTaskfile(rootDir)),
      azurePipelines: summarize(checkAzurePipelines(rootDir)),
      bitbucketPipelines: summarize(checkBitbucketPipelines(rootDir)),
      buildkitePipeline: summarize(checkBuildkitePipeline(rootDir)),
      travisCi: summarize(checkTravisCi(rootDir)),
      goreleaserConfig: summarize(checkGoreleaserConfig(rootDir)),
      nextConfig: summarize(checkNextConfig(rootDir)),
      astroSvelteConfig: summarize(checkAstroSvelteConfig(rootDir)),
      jestConfig: summarize(checkJestConfig(rootDir)),
      eslintConfig: summarize(checkEslintConfig(rootDir)),
      storybookConfig: summarize(checkStorybookConfig(rootDir)),
      cursorRules: summarize(checkCursorRules(rootDir)),
      vscodeSettings: summarize(checkVscodeSettings(rootDir)),
      kustomizeConfig: summarize(checkKustomizeConfig(rootDir)),
      argoFlux: summarize(checkArgoFlux(rootDir)),
      prometheusConfig: summarize(checkPrometheusConfig(rootDir)),
      cmakeHygiene: summarize(checkCmakeHygiene(rootDir)),
      bazelConfig: summarize(checkBazelConfig(rootDir)),
      mesonBuild: summarize(checkMesonBuild(rootDir)),
      conanVcpkg: summarize(checkConanVcpkg(rootDir)),
      zigBuild: summarize(checkZigBuild(rootDir)),
      declarativePacks: summarize(checkDeclarativeRulePacks(rootDir)),
      crossFileParity: summarize(checkCrossFileParity(rootDir)),
      proseRecipes: summarize(
        scanProseRecipes(rootDir, {
          paths: resolveProsePaths(rootDir, includeDocs),
        }),
      ),
      noBarrelFiles: summarize(checkNoBarrelFiles(rootDir)),
      sourceInvariants: summarize(checkSourceInvariants(rootDir)),
      codifyWiring: summarize(checkCodifyWiring(rootDir)),
      catalogSelfContainment: summarize(checkCatalogSelfContainment(rootDir)),
      testWiring: summarize(checkTestWiring(rootDir)),
    }

    if (index.cleanBlobs) {
      index.cleanBlobs.deferSave = false
      saveCleanBlobCache(rootDir, index.cleanBlobs, true)
    }
    const ok = Object.values(sections).every(section => section.ok)
    return { ok, sections }
  })
}

export async function runRepoSectionChecksAsync(
  rootDir: string,
  includeDocs: boolean,
): Promise<{ ok: boolean; sections: RepoReportSections }> {
  return await withPrefetchedRepoIndexAsync(
    rootDir,
    false,
    async (_index, ready) => {
      await ready
      return runRepoSectionChecks(rootDir, includeDocs)
    },
  )
}
