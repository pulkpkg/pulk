#!/usr/bin/env node
/*
 * @file `check --all` gate: a trailing optional parameter is an options
 *   object, never a dangling scalar. `f(a, { top: -10 })` reads as one
 *   labeled bag at the call site; `f(a, 10)` is an unnamed mystery the
 *   reader has to chase to the signature — and the third such param forces
 *   the call to juggle order instead of names. Text-scan over exported
 *   function signatures, offline, lint-style; a param is an options object
 *   when it is NAMED like one (options/opts/config/cfg/settings/params) or
 *   TYPED like one (an object literal, Record/Partial, or an
 *   *Options/*Config/*Settings/*Params type). Pre-existing offenders ride
 *   the baseline and burn down: any NEW violation fails, and a baseline
 *   entry that stops violating fails too, so the list only shrinks.
 */

import { getScriptArgs, getScriptLogger } from '../process/script-output.mts'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { globSync } from './shared/utils.mts'
import { debugNs } from './debug.mts'
import { normalizePath } from './shared/paths.mts'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'
import { REPO_ROOT } from '../paths.mts'

const logger = getScriptLogger()

/**
 * The trees scanned. Both mirror copies are covered so a template payload
 * cannot ship a violation into every pulk repo.
 */
export const SCAN_GLOBS: readonly string[] = [
  'scripts/**/*.mts',
  'template/base/universal/scripts/**/*.mts',
]

/**
 * Pre-existing trailing-scalar signatures, as `repoRelativePath#functionName`.
 * New violations fail; entries that stop violating fail for removal.
 */
export const TRAILING_SCALAR_BASELINE: readonly string[] = [
  '.pulk/scripts/process/active-run-marker.mts#activeRunsDir',
  '.pulk/scripts/ai/claude-model.mts#claudeSettingsPath',
  '.pulk/scripts/ai/claude-model.mts#readClaudeModel',
  '.pulk/scripts/ai/claude-model.mts#writeClaudeModel',
  '.pulk/scripts/spend/claude-usage.mts#costUsage',
  '.pulk/scripts/spend/claude-usage.mts#leverRate',
  '.pulk/scripts/spend/claude-usage.mts#listTranscripts',
  '.pulk/scripts/spend/claude-usage.mts#projectSlugFromPath',
  '.pulk/scripts/spend/claude-usage.mts#readAccountIdentity',
  '.pulk/scripts/spend/claude-usage.mts#readBudgetConfig',
  '.pulk/scripts/spend/claude-usage.mts#renderMeterBar',
  '.pulk/scripts/spend/claude-usage.mts#renderSpendMeter',
  '.pulk/scripts/spend/claude-usage.mts#renderSpendMeterWide',
  '.pulk/scripts/spend/claude-usage.mts#scanTranscript',
  '.pulk/scripts/spend/claude-usage.mts#scanUsage',
  '.pulk/scripts/ai/codex-model.mts#codexConfigPath',
  '.pulk/scripts/ai/codex-model.mts#readCodexModel',
  '.pulk/scripts/ai/codex-model.mts#writeCodexModel',
  '.pulk/scripts/spend/codex-usage.mts#codexSessionsDir',
  '.pulk/scripts/spend/codex-usage.mts#readCodexRateLimit',
  '.pulk/scripts/ai/fireconnect/config.mts#fireconnectConfigPath',
  '.pulk/scripts/ai/fireconnect/config.mts#readFireconnectAccountId',
  '.pulk/scripts/process/fixer-lock.mts#acquireFixerLock',
  '.pulk/scripts/github/ghcr-package.mts#ghcrContainerVersionsPath',
  '.pulk/scripts/process/is-main-module.mts#isMainModule',
  '.pulk/scripts/ai/model/choices.mts#isKnownModel',
  '.pulk/scripts/ai/model/choices.mts#pickerRowsFor',
  '.pulk/scripts/ai/model/choices.mts#writeModelSelection',
  '.pulk/scripts/spend/offload-read.mts#readOffloadSpend',
  '.pulk/scripts/spend/offload.mts#opencodeDbPath',
  '.pulk/scripts/spend/offload.mts#remainingFractionFor',
  '.pulk/scripts/pack/inspect.mts#readPackEntryText',
  '.pulk/scripts/process/lifecycle.mts#installChildTeardown',
  '.pulk/scripts/process/lifecycle.mts#teardownChildren',
  '.pulk/scripts/ai/provider/models.mts#listProviderModels',
  '.pulk/scripts/git/quiescence.mts#readQuiescenceSignal',
  '.pulk/scripts/reports/url.mts#reportHref',
  '.pulk/scripts/reports/url.mts#reportsUrl',
  '.pulk/scripts/process/main/run.mts#runMain',
  '.pulk/scripts/process/main/run.mts#runMainAsync',
  '.pulk/scripts/spend/projection.mts#burnRate',
  '.pulk/scripts/spend/report/charts.mts#drillBands',
  '.pulk/scripts/spend/report/html.mts#ditherBar',
  '.pulk/scripts/spend/report/path.mts#pulkReportAssetPath',
  '.pulk/scripts/spend/report/path.mts#pulkReportAssetsDir',
  '.pulk/scripts/spend/report/path.mts#pulkReportDir',
  '.pulk/scripts/spend/report/path.mts#pulkReportPath',
  '.pulk/scripts/spend/report/path.mts#spendReportPath',
  '.pulk/scripts/ai/synthetic-quota.mts#readSyntheticQuota',
  '.pulk/scripts/archives/tar-executable.mts#tarExecutable',
  '.pulk/scripts/test-support/collection.mts#detectTestCommandRunner',
  '.pulk/scripts/apple/notarize.mts#notarizeMachO',
  '.pulk/scripts/apple/sign.mts#adHocSign',
  '.pulk/scripts/backup-branches/prune.mts#discoverBackupRefs',
  '.pulk/scripts/backup-branches/prune.mts#findUniqueContent',
  '.pulk/scripts/backup-branches/prune.mts#pruneRepo',
  '.pulk/scripts/backup-branches/prune.mts#resolveDefaultBranch',
  '.pulk/scripts/backup-branches/prune.mts#resolveHistoryRootMs',
  '.pulk/scripts/backup-branches/prune.mts#syncRemoteRefs',
  '.pulk/scripts/backup-branches/stash-git.mts#gatherStashEvidence',
  '.pulk/scripts/backup-branches/stash-git.mts#readStashArchiveRefs',
  '.pulk/scripts/backup-branches/stash-git.mts#readStashList',
  '.pulk/scripts/backup-branches/stashes.mts#sweepStashes',
  '.pulk/scripts/build/infra/lib/release-checksums/core.mts#computeFileHash',
  '.pulk/scripts/release/bump/run.mts#findVersionFlipCommit',
  '.pulk/scripts/release/bump/run.mts#invisibleSrcCommits',
  '.pulk/scripts/release/bump/run.mts#npmReleaseLane',
  '.pulk/scripts/bump/changelog-sections.mts#dropChangelogUnreleasedSections',
  '.pulk/scripts/cache/client.mts#restoreCache',
  '.pulk/scripts/cache/restore.mts#runCacheRestore',
  '.pulk/scripts/cache/save.mts#runCacheSave',
  '.pulk/scripts/cache/tar-archive.mts#buildTarCreateArgs',
  '.pulk/scripts/cache/tar-archive.mts#buildTarExtractArgs',
  '.pulk/scripts/cache/tar-archive.mts#detectCompressionMethod',
  '.pulk/scripts/cache/tar-archive.mts#tarCompressionCreateArgs',
  '.pulk/scripts/cache/tar-archive.mts#tarCompressionExtractArgs',
  '.pulk/scripts/check/action-pins-are-current.mts#closureFor',
  '.pulk/scripts/check/added-statements-are-covered.mts#findUncoveredAddedStatements',
  '.pulk/scripts/check/agent-offload-routes-are-declared.mts#agentFiles',
  '.pulk/scripts/check/catalog-pins-are-not-deprecated.mts#probeCatalogPins',
  '.pulk/scripts/check/comment-markers-are-honeypot-inert.mts#findUnknownNamespaced',
  '.pulk/scripts/check/comment-markers-are-honeypot-inert.mts#scanAll',
  '.pulk/scripts/check/design-skill-cluster-is-connected.mts#findMissingDesignSkillLinks',
  '.pulk/scripts/check/dispatch-table-is-current.mts#dispatchManifestIsCurrent',
  '.pulk/scripts/check/dispatch-table-is-current.mts#dispatchTableIsCurrent',
  '.pulk/scripts/check/docs-file-references-resolve.mts#classifyCandidates',
  '.pulk/scripts/check/endpoints-are-outside-china-jurisdiction.mts#scanEndpoints',
  '.pulk/scripts/check/entry-scripts-are-born-tested.mts#grandfatheredScripts',
  '.pulk/scripts/check/entry-scripts-are-born-tested.mts#scanUntested',
  '.pulk/scripts/check/entry-scripts-are-born-tested.mts#updateBaseline',
  '.pulk/scripts/check/entry-scripts-are-fail-soft.mts#scan',
  '.pulk/scripts/check/entry-scripts-are-self-describing.mts#scan',
  '.pulk/scripts/check/external-tools-are-declared-once.mts#findDuplicateTools',
  '.pulk/scripts/check/gh-default-repo-matches-origin.mts#applyGhDefaultRepoFix',
  '.pulk/scripts/check/gh-default-repo-matches-origin.mts#detectGhDefaultRepoGap',
  '.pulk/scripts/check/go-deps-are-soaked.mts#findGoSoakViolations',
  '.pulk/scripts/check/hook-registry-is-current.mts#staleBullets',
  '.pulk/scripts/check/hook-verdicts-are-typed.mts#grandfatheredHooks',
  '.pulk/scripts/check/hook-verdicts-are-typed.mts#scanHandTypedVerdicts',
  '.pulk/scripts/check/hook-verdicts-are-typed.mts#updateBaseline',
  '.pulk/scripts/check/long-doc-sections-are-folded.mts#findUnfoldedSections',
  '.pulk/scripts/check/memories-are-codified-at-commit.mts#memoryStoreDir',
  '.pulk/scripts/check/package-files-are-allowlisted.mts#runCheck',
  '.pulk/scripts/check/payload-importers-are-preserved.mts#readAppliedPaths',
  '.pulk/scripts/check/payload-importers-are-preserved.mts#readCommittedLockfile',
  '.pulk/scripts/check/private-packages-are-unpublishable.mts#deriveExplicitName',
  '.pulk/scripts/check/private-packages-are-unpublishable.mts#findViolations',
  '.pulk/scripts/check/public-files-are-exported.mts#collectExportTargets',
  '.pulk/scripts/check/public-files-are-exported.mts#collectPublicFiles',
  '.pulk/scripts/check/skill-system-is-coherent.mts#findSkillSystemDefects',
  '.pulk/scripts/check/submodules-are-rooted-in-upstream.mts#grandfatheredSubmodulePaths',
  '.pulk/scripts/check/submodules-are-rooted-in-upstream.mts#scanMisrootedSubmodules',
  '.pulk/scripts/check/submodules-are-rooted-in-upstream.mts#updateBaseline',
  '.pulk/scripts/check/tracked-files-are-within-size-cap.mts#scanDirectory',
  '.pulk/scripts/check/tracked-files-are-within-size-cap.mts#validateFileSizes',
  '.pulk/scripts/check/vite-is-rolldown-native.mts#esbuildAllowReason',
  '.pulk/scripts/check/webhooks-are-allowlisted.mts#hookIsAllowed',
  '.pulk/scripts/check/webhooks-are-allowlisted.mts#webhookFindings',
  '.pulk/scripts/clipboard-decode.mts#copyToClipboard',
  '.pulk/scripts/clipboard-decode.mts#main',
  '.pulk/scripts/cover/report.mts#topUncoveredBranchFiles',
  '.pulk/scripts/cover/execution.mts#countRawV8Profiles',
  '.pulk/scripts/cover/rust-lane.mts#rustupFirstEnv',
  '.pulk/scripts/estimate-ai-cost.mts#anthropicDefaultModelId',
  '.pulk/scripts/external-tools/shared.mts#resolveManifestPaths',
  '.pulk/scripts/external-tools/add.mts#buildGithubEntry',
  '.pulk/scripts/external-tools/add.mts#buildNpmEntry',
  '.pulk/scripts/external-tools/add.mts#main',
  '.pulk/scripts/external-tools/add.mts#parseArgs',
  '.pulk/scripts/external-tools/delete.mts#main',
  '.pulk/scripts/external-tools/delete.mts#parseArgs',
  '.pulk/scripts/external-tools/edit.mts#main',
  '.pulk/scripts/external-tools/edit.mts#parseArgs',
  '.pulk/scripts/external-tools/github.mts#pickNewestSoakedRelease',
  '.pulk/scripts/external-tools/github.mts#planGithubUpdate',
  '.pulk/scripts/external-tools/install-cloned.mts#clonedToolsDir',
  '.pulk/scripts/external-tools/list.mts#main',
  '.pulk/scripts/external-tools/list.mts#parseArgs',
  '.pulk/scripts/external-tools/prune.mts#isSoakBypassStale',
  '.pulk/scripts/external-tools/prune.mts#main',
  '.pulk/scripts/external-tools/prune.mts#parseArgs',
  '.pulk/scripts/external-tools/prune.mts#planManifestPrune',
  '.pulk/scripts/external-tools/show.mts#main',
  '.pulk/scripts/external-tools/show.mts#parseArgs',
  '.pulk/scripts/external-tools/update.mts#main',
  '.pulk/scripts/external-tools/update.mts#parseArgs',
  '.pulk/scripts/external-tools/update.mts#planAllUpdates',
  '.pulk/scripts/fix.mts#main',
  '.pulk/scripts/pulk/url-action.mts#main',
  '.pulk/scripts/gen/hook-dispatch.mts#generateDispatchTableSource',
  '.pulk/scripts/gen/hook-dispatch.mts#renderDispatchTable',
  '.pulk/scripts/gen/package-exports.mts#buildBrowserField',
  '.pulk/scripts/gen/package-exports.mts#buildExportsMap',
  '.pulk/scripts/gen/package-exports.mts#isPrivatePath',
  '.pulk/scripts/gen/package-exports.mts#privatePathMatcher',
  '.pulk/scripts/go-publish.mts#runGoPublish',
  '.pulk/scripts/grant-ruleset-bypass.mts#runGh',
  '.pulk/scripts/hide-comments.mts#isBotAuthor',
  '.pulk/scripts/land.mts#main',
  '.pulk/scripts/land-work/message.mts#commitMessage',
  '.pulk/scripts/lib/api-docs/docs-artifact.mts#formatGeneratedDoc',
  '.pulk/scripts/lib/api-docs/docs-artifact.mts#isDocsArtifactEnabled',
  '.pulk/scripts/lib/catalog-diff.mts#catalogsForDowngradeCheck',
  '.pulk/scripts/lib/claude-md-trim.mts#applyClaudeMdTrim',
  '.pulk/scripts/lib/claude-md-trim.mts#trimPulkBlockToFit',
  '.pulk/scripts/lib/exports-conditions.mts#collectTypesTargets',
  '.pulk/scripts/lib/npm-version-policy.mts#isPastSoak',
  '.pulk/scripts/lib/release-anchor.mts#findVersionFlipCommit',
  '.pulk/scripts/lib/release-anchor.mts#lastReleaseTag',
  '.pulk/scripts/lib/release-anchor.mts#readCommitStream',
  '.pulk/scripts/lint/github-settings/detect.mts#detectInstalledApps',
  '.pulk/scripts/lint/github-settings/detect.mts#detectLocalShadows',
  '.pulk/scripts/lint/github-settings/detect.mts#loadCustomProperties',
  '.pulk/scripts/lint/rust.mts#buildPinnedSpawn',
  '.pulk/scripts/lint/rust.mts#readPinnedChannel',
  '.pulk/scripts/lockstep/manifest.mts#loadManifestTree',
  '.pulk/scripts/npm/auth/run.mts#buildPtyInvocation',
  '.pulk/scripts/offload/providers.mts#authenticatedProviders',
  '.pulk/scripts/offload/providers.mts#loginCommand',
  '.pulk/scripts/offload/providers.mts#modelCounts',
  '.pulk/scripts/paths.mts#findPulkConfig',
  '.pulk/scripts/paths.mts#loadPulkConfig',
  '.pulk/scripts/paths.mts#readInstalledDependencyIds',
  '.pulk/scripts/paths.mts#repoCompilesRust',
  '.pulk/scripts/github/pr/care/bots.mts#collectBotFeedback',
  '.pulk/scripts/github/pr/care/bots.mts#listReviewThreads',
  '.pulk/scripts/github/pr/care/bots.mts#minimizeComment',
  '.pulk/scripts/github/pr/care/bots.mts#replyToReviewComment',
  '.pulk/scripts/github/pr/care/bots.mts#resolveReviewThread',
  '.pulk/scripts/github/pr/care/branch.mts#fetchTrackingSha',
  '.pulk/scripts/github/pr/care/branch.mts#worktreeFor',
  '.pulk/scripts/github/pr/care/gh.mts#ghGraphql',
  '.pulk/scripts/github/pr/care/gh.mts#ghRestJson',
  '.pulk/scripts/pre-push-gate.mts#runGate',
  '.pulk/scripts/preflight.mts#main',
  '.pulk/scripts/prepare.mts#launcherIsBroken',
  '.pulk/scripts/registry/cargo/bump.mts#cargoReleaseLane',
  '.pulk/scripts/registry/cargo/bump.mts#cargoVersionManifestPath',
  '.pulk/scripts/registry/cargo/placeholder.mts#assemblePlaceholderDir',
  '.pulk/scripts/registry/cargo/placeholder.mts#resolveCratesToken',
  '.pulk/scripts/registry/cargo/shared.mts#readCargoPackage',
  '.pulk/scripts/registry/cargo/shared.mts#readPublishableCargoPackages',
  '.pulk/scripts/registry/gh-auth.mts#ghAuthProblems',
  '.pulk/scripts/registry/npm/bump.mts#resolveBumpScript',
  '.pulk/scripts/registry/npm/settings/org-web.mts#sendOrgInvite',
  '.pulk/scripts/registry/npm/pinned-npm.mts#pinnedNpmCandidates',
  '.pulk/scripts/registry/npm/placeholder.mts#assemblePlaceholderDir',
  '.pulk/scripts/registry/npm/registry.mts#cacheBustedRead',
  '.pulk/scripts/registry/npm/shared.mts#readPackageJson',
  '.pulk/scripts/registry/npm/staged-browser-parse.mts#parseStagedPayload',
  '.pulk/scripts/registry/npm/threat-scan.mts#collectThreatFailures',
  '.pulk/scripts/registry/npm/settings/trust.mts#isPtyAllocationFailure',
  '.pulk/scripts/registry/shared.mts#formatApproveHandoff',
  '.pulk/scripts/registry/shared.mts#logApproveHandoff',
  '.pulk/scripts/registry/pulk-oauth.mts#discoverAuthServer',
  '.pulk/scripts/registry/publish-date.mts#fetchPackagePublishDate',
  '.pulk/scripts/researching-recency/lib/dedupe.mts#dedupeItems',
  '.pulk/scripts/researching-recency/lib/dedupe.mts#getNgrams',
  '.pulk/scripts/researching-recency/lib/plan.mts#defaultPlan',
  '.pulk/scripts/researching-recency/lib/relevance.mts#tokenOverlapRelevance',
  '.pulk/scripts/researching-recency/lib/signals.mts#freshness',
  '.pulk/scripts/researching-recency/lib/signals.mts#recencyScore',
  '.pulk/scripts/scanning-vulns/lib/collate.mts#lowConfidenceCount',
  '.pulk/scripts/serve/reports.mts#isServerUp',
  '.pulk/scripts/setup/index.mts#run',
  '.pulk/scripts/soak/rules.mts#excludeEntryMatches',
  '.pulk/scripts/spend/forecast.mts#writeAllowance',
  '.pulk/scripts/sync/oxlint-rules.mts#formatViaOxfmt',
  '.pulk/scripts/test-runner/git-files.mts#gitFiles',
  '.pulk/scripts/update/go.mts#fetchVersionTimeWithFallback',
  '.pulk/scripts/update/node.mts#main',
  '.pulk/scripts/util/multi-package-publish-verify.mts#extractVersionFromTag',
  '.pulk/scripts/util/multi-package-publish-verify.mts#verifyAttestation',
  '.pulk/scripts/util/parse-args.mts#getPositionalArgs',
  '.pulk/scripts/util/parse-args.mts#hasFlag',
  '.pulk/scripts/util/run-command.mts#waitForStdioFlush',
  '.pulk/scripts/vendor-actions.mts#isSoaked',
  '.pulk/scripts/whose-work.mts#main',
  'scripts/repo/_shared/oci-registry.mts#buildDescriptor',
  'scripts/repo/anti-pulk-tooling.mts#antiPulkDeps',
  'scripts/repo/bundle-release.mts#deriveTag',
  'scripts/repo/bundle-release.mts#main',
  'scripts/repo/check/categorical-prose-bans-are-live.mts#main',
  'scripts/repo/check/pulk-has-no-pulk-only-refs.mts#findPulkRefs',
  'scripts/repo/check/pulk-has-no-pulk-only-refs.mts#scanFile',
  'scripts/repo/check/pulk-has-no-pulk-only-refs.mts#scanTemplateBase',
  'scripts/repo/check/pbcopy-handler-is-copy-only.mts#main',
  'scripts/repo/check/scripts-have-unit-tests.mts#untestedScripts',
  'scripts/repo/constants/sync-targets.mts#resolveTargetCategories',
  'scripts/repo/constants/sync-targets.mts#resolveTargetLeaves',
  'scripts/repo/gen/animate.mts#onPlate',
  'scripts/repo/gen/bootstrap/src/ghcr-fetch.mts#fetchBlob',
  'scripts/repo/gen/bootstrap/src/ghcr-fetch.mts#fetchOciManifest',
  'scripts/repo/gen/bootstrap/src/ghcr-fetch.mts#getGhcrToken',
  'scripts/repo/gen/showcase.mts#lightDarkGlow',
  'scripts/repo/gen/pulk-icon-render.mts#rasterize',
  'scripts/repo/onboard/contract.mts#greenVerdict',
  'scripts/repo/onboard/contract.mts#precedingStageIds',
  'scripts/repo/onboard/contract.mts#unmetReadinessStages',
  'scripts/repo/onboard/stage/scaffold.mts#scaffoldBackupTarballPath',
  'scripts/repo/onboarding-preflight/types.mts#formatGateLine',
  'scripts/repo/publish-bundle/fetcher-stamp.mts#fetcherManifestHashes',
  'scripts/repo/publish-bundle/manifest-tombstones.mts#movedManifestPaths',
  'scripts/repo/publish-bundle/manifest-tombstones.mts#removedManifestPaths',
  'scripts/repo/reviewing-team-prs/lib/voice.mts#readVoiceMemo',
  'scripts/repo/run-skill-pulk.mts#buildLogDir',
  'scripts/repo/run-skill-pulk.mts#runSkillInRepo',
  'scripts/repo/setup/pbcopy-handler.mts#appletSource',
  'scripts/repo/setup/pbcopy-handler.mts#bundlePath',
  'scripts/repo/setup/pbcopy-handler.mts#decoderPath',
  'scripts/repo/setup/pbcopy-handler.mts#installedSource',
  'scripts/repo/setup/pbcopy-handler.mts#main',
  'scripts/repo/sync-pulk-about.mts#buildGhEditArgs',
  'scripts/repo/sync-pulk-about.mts#buildGhViewArgs',
  'scripts/repo/sync-pulk-about.mts#ghAbout',
  'scripts/repo/sync-pulk-about.mts#ghSetAbout',
  'scripts/repo/commit-sync/_shared/tree-hash.mts#hashTree',
  'scripts/repo/commit-sync/conditional-triggers.mts#activeConditionalLayers',
  'scripts/repo/commit-sync/dir-mirror-skip.mts#dirMirrorSkipPredicate',
  'scripts/repo/commit-sync/splice-patched-dependencies.mts#splicePatchedDependenciesEntry',
  'scripts/repo/commit-sync/template-layers.mts#allLayerDirs',
  'scripts/repo/commit-sync/template-layers.mts#conditionalLayerFor',
  'scripts/repo/commit-sync/template-layers.mts#existsInAnyLayer',
  'scripts/repo/user-global/pulk-dispatch.mts#repoOwnsHook',
  'scripts/repo/validate-template.mts#buildSubChecks',
  'scripts/repo/validate-template.mts#checkJsonFiles',
  'scripts/repo/validate-template.mts#checkManifestPaths',
  'scripts/repo/validate-template.mts#checkMtsSyntax',
]

/**
 * One violation: an exported function whose trailing optional param is not
 * an options object.
 */
export interface TrailingParamViolation {
  detail: string
  relPath: string
}

// require-regex-comment: `export [async] function <name>(` — the signature
// opener; the param list is walked depth-aware from the paren.
const EXPORT_FN_RE = /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g

const OPTIONS_NAMES = new Set([
  'cfg',
  'config',
  'options',
  'opts',
  'params',
  'settings',
])

// require-regex-comment: an object-shaped type annotation: a literal `{`, a
// Record/Partial generic, a type named *Options/*Config/*Settings/*Params, or
// `ProcessEnv` — `NodeJS.ProcessEnv` IS an index-signature record
// (`{ [key: string]: string | undefined }`), so a trailing `env` param is an
// object bag, never the unnamed scalar this gate exists to catch.
const OBJECT_TYPE_RE =
  /(?:^|[<\s{])\{|Record<|Partial<|ProcessEnv\b|\w*(?:Config|Options|Params|Settings)\b/

/**
 * The index just past the string or template literal opening at `index`. The
 * character at `index` is the quote. Escapes are consumed in pairs, so a `\"`
 * inside a default value never ends the literal early. An unterminated
 * literal returns a past-the-end index, which ends the caller's scan. Pure.
 */
export function stringLiteralEnd(text: string, index: number): number {
  const quote = text[index]
  let i = index + 1
  const { length } = text
  while (i < length && text[i] !== quote) {
    i += text.charCodeAt(i) === 92 /* '\\' */ ? 2 : 1
  }
  return i + 1
}

/**
 * The nesting delta one character applies to paren/bracket/brace depth: +1
 * for an opener, -1 for a closer, 0 for anything else. Pure.
 */
export function bracketDepthDelta(ch: string): number {
  if (ch === '(' || ch === '[' || ch === '{') {
    return 1
  }
  if (ch === ')' || ch === ']' || ch === '}') {
    return -1
  }
  return 0
}

/**
 * The index just past the top-level close paren of the param list starting
 * at `openIndex` (the position of `(`), or -1 when unbalanced. Depth-aware
 * over parens, braces, and brackets; strings and template literals skipped
 * so a paren inside a default string never miscounts. Pure.
 */
export function paramListEnd(text: string, openIndex: number): number {
  let depth = 0
  let i = openIndex
  const { length } = text
  while (i < length) {
    const ch = text[i]!
    if (ch === "'" || ch === '"' || ch === '`') {
      i = stringLiteralEnd(text, i)
      continue
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
    } else if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1
      if (depth === 0) {
        return i + 1
      }
    }
    i += 1
  }
  return -1
}

/**
 * Split a param list body on top-level commas (same depth/string awareness
 * as {@link paramListEnd}). Angle brackets count too: a comma inside a
 * generic type (`Record<string, string | undefined>`) is a type argument,
 * not a parameter separator. A comparison inside a DEFAULT (`x = a < b`)
 * would over-count — accepted, because defaults with raw comparisons are
 * far rarer in signatures than generic annotations. Pure — exported for
 * tests.
 */
export function splitTopLevelParams(body: string): string[] {
  const parts: string[] = []
  let depth = 0
  let angleDepth = 0
  let start = 0
  let i = 0
  const { length } = body
  while (i < length) {
    const ch = body[i]!
    if (ch === "'" || ch === '"' || ch === '`') {
      i = stringLiteralEnd(body, i)
      continue
    }
    const delta = bracketDepthDelta(ch)
    if (delta !== 0) {
      depth += delta
    } else if (ch === '<') {
      angleDepth += 1
    } else if (ch === '>' && angleDepth > 0) {
      angleDepth -= 1
    } else if (ch === ',' && depth === 0 && angleDepth === 0) {
      parts.push(body.slice(start, i))
      start = i + 1
    }
    i += 1
  }
  const last = body.slice(start)
  if (last.trim() !== '') {
    parts.push(last)
  }
  return parts
}

/**
 * Whether a single parameter text is optional-or-defaulted AND not an
 * options object — the violation shape. Pure — exported for tests.
 */
export function isTrailingScalarParam(param: string): boolean {
  const trimmed = param.trim()
  if (trimmed === '') {
    return false
  }
  // require-regex-comment: the param NAME: first identifier, ignoring a
  // leading `...` rest marker.
  const nameMatch = /^(?:\.\.\.)?([A-Za-z_$][\w$]*)/.exec(trimmed)
  if (nameMatch === null) {
    return false
  }
  const name = nameMatch[1]!
  const afterName = trimmed.slice(nameMatch[0].length)
  // An arrow-function type annotation (`isDraft: (v: string) => boolean`)
  // carries an `=` that is NOT a default value, so the arrow tokens come out
  // before the default is looked for. Without this, every required
  // callback-typed trailing param read as optional.
  const withoutArrows = afterName.replaceAll('=>', '')
  const optional =
    afterName.trimStart().startsWith('?') || withoutArrows.includes('=')
  if (!optional) {
    return false
  }
  if (OPTIONS_NAMES.has(name)) {
    return false
  }
  const annotation = afterName.includes(':')
    ? afterName.slice(afterName.indexOf(':'))
    : ''
  return !OBJECT_TYPE_RE.test(annotation)
}

/**
 * Every exported-function trailing-scalar violation in one file's text.
 * Pure — exported for tests.
 */
export function scanTrailingParams(config: {
  relPath: string
  text: string
}): TrailingParamViolation[] {
  const cfg = { __proto__: null, ...config } as typeof config
  const violations: TrailingParamViolation[] = []
  EXPORT_FN_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = EXPORT_FN_RE.exec(cfg.text)) !== null) {
    const openIndex = match.index + match[0].length - 1
    const end = paramListEnd(cfg.text, openIndex)
    if (end === -1) {
      continue
    }
    const body = cfg.text.slice(openIndex + 1, end - 1)
    const params = splitTopLevelParams(body)
    const last = params[params.length - 1]
    if (last !== undefined && isTrailingScalarParam(last)) {
      violations.push({
        __proto__: null,
        detail: `\`${match[1]}\` ends on an optional scalar — fold it into a trailing options object (\`{ ... }\`), so call sites read as labeled bags`,
        relPath: cfg.relPath,
      } as TrailingParamViolation)
    }
  }
  return violations
}

/**
 * The `relPath#functionName` key a baseline entry uses.
 */
function baselineKey(relPath: string, detail: string): string {
  // require-regex-comment: the function name between backticks in the detail.
  const name = /`(\w+)`/.exec(detail)?.[1] ?? ''
  const withoutMirror = relPath.startsWith('template/base/universal/')
    ? relPath.slice('template/base/universal/'.length)
    : relPath
  return `${withoutMirror}#${name}`
}

/**
 * Scan the repo and return new violations plus stale baseline entries.
 */
export function collectViolations(
  options?: { root?: string | undefined } | undefined,
): {
  scanned: number
  staleBaseline: string[]
  violations: TrailingParamViolation[]
} {
  const { root = REPO_ROOT } = { __proto__: null, ...options } as NonNullable<
    typeof options
  >
  const files = globSync([...SCAN_GLOBS], {
    absolute: true,
    cwd: root,
    ignore: ['**/node_modules/**'],
  })
  const baseline = new Set(TRAILING_SCALAR_BASELINE)
  const seen = new Set<string>()
  // The files this tree actually scanned, mirror-normalized the way
  // baselineKey normalizes them. A baseline entry is only "stale" — spent,
  // removable — when its file WAS scanned and the violation is gone. A
  // member's tree carries scripts/pulk but neither scripts/repo nor
  // template/base/universal, so entries for those files can never be seen there;
  // counting them stale made every member fail the burn-down arm over
  // entries it could never burn.
  const scannedPaths = new Set<string>()
  const violations: TrailingParamViolation[] = []
  let scanned = 0
  for (let i = 0, { length } = files; i < length; i += 1) {
    const absPath = files[i]!
    const relPath = normalizePath(path.relative(root, absPath))
    scannedPaths.add(
      relPath.startsWith('template/base/universal/')
        ? relPath.slice('template/base/universal/'.length)
        : relPath,
    )
    let text: string
    try {
      text = readFileSync(absPath, 'utf8')
    } catch {
      continue
    }
    if (!text.includes('export')) {
      continue
    }
    scanned += 1
    for (const v of scanTrailingParams({ relPath, text })) {
      const key = baselineKey(relPath, v.detail)
      if (baseline.has(key)) {
        seen.add(key)
        continue
      }
      violations.push(v)
    }
  }
  const staleBaseline = [...baseline].filter(key => {
    const file = key.slice(0, key.indexOf('#'))
    return scannedPaths.has(file) && !seen.has(key)
  })
  return { scanned, staleBaseline, violations }
}

export function main(): void {
  const quiet = getScriptArgs().includes('--quiet')
  const { scanned, staleBaseline, violations } = collectViolations()
  let failed = false
  if (violations.length) {
    failed = true
    logger.fail(
      violations
        .map(
          v =>
            `What: a dangling trailing param.\nWhere: ${v.relPath}\nSaw: ${v.detail}.`,
        )
        .join('\n\n'),
    )
  }
  if (staleBaseline.length) {
    failed = true
    logger.fail(
      'What: baseline entries that no longer violate — remove them so the list keeps burning down.',
    )
    logger.fail(`Saw: ${staleBaseline.join(', ')}`)
  }
  if (failed) {
    process.exitCode = 1
    return
  }
  if (!quiet) {
    debugNs(
      'pulk:check',
      `Trailing params are options objects — ${scanned} script file(s) checked.`,
    )
  }
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'check that trailing optional params are options objects, not dangling scalars',
  help: `Usage: node .pulk/scripts/check/options-objects-are-last.mts [flags]
  --quiet   suppress the success line`,
  intents: [
    'check options objects are last',
    'check that trailing optional params are options objects, not dangling scalars',
  ],
  json: 'result',
  mutates: false,
}

// Entrypoint-guarded so importing this module for a unit test of its pure
// scanner does not run the scan.
/* c8 ignore start - entrypoint guard; exercised via subprocess */
if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}
/* c8 ignore stop */
