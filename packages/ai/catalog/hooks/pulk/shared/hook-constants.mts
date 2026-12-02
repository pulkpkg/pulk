/**
 * @file Canonical shared stateless constants, flag sets, and regular
 *   expressions reused across Pulk AI hooks in
 *   `packages/ai/catalog/hooks/pulk/`.
 */

export const API_FIELD_FLAGS: ReadonlySet<string> = new Set([
  '--field',
  '--raw-field',
  '-F',
  '-f',
])

export const PR_CREATE_BYPASS_PHRASE = 'Allow pr-create bypass'

export const PM_BINARIES_LIST: readonly string[] = ['npm', 'pnpm', 'yarn']

export const PACKAGE_MANAGERS: ReadonlySet<string> = new Set(PM_BINARIES_LIST)

export const ANY_TOP_LEVEL_KEY_RE = /^[A-Za-z_][\w-]*:\s*(?:\S.*)?$/

export const SOAK_EXCLUDE_SECTION_HEADER_RE = /^minimumReleaseAgeExclude:\s*$/

export const APPLICABLE_JS_TS_EXTS: ReadonlySet<string> = new Set([
  '.cjs',
  '.cts',
  '.js',
  '.mjs',
  '.mts',
  '.ts',
])

export const CHANGELOG_MD_RE = /(?:^|\/)CHANGELOG\.md$/

export const DOCS_MD_RE = /(?:^|\/)docs\/.+\.md$/

export const CONTENT_READERS: ReadonlySet<string> = new Set([
  'bat',
  'cat',
  'head',
  'less',
  'more',
  'nl',
  'od',
  'strings',
  'tail',
  'xxd',
])

export const SEARCH_BINARIES: ReadonlySet<string> = new Set([
  'grep',
  'rg',
  'ripgrep',
])

export const SEARCH_PATH_ONLY_FLAGS: ReadonlySet<string> = new Set([
  '--count',
  '--files',
  '--files-with-matches',
  '--files-without-match',
  '-c',
  '-l',
])

export const MASS_DELETE_FLOOR = 50

export const CORE_EDIT_TOOLS: ReadonlySet<string> = new Set([
  'Edit',
  'NotebookEdit',
  'Write',
])

export const ALL_EDIT_TOOLS: ReadonlySet<string> = new Set([
  'Edit',
  'MultiEdit',
  'NotebookEdit',
  'Write',
])

export const CODE_FORMAT_FIX_HINT =
  'use single backticks `foo` for inline code; only double ``foo`` when the content itself contains a backtick; never backslash-escape backticks in code spans'

export const GH_WORKFLOW_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--field',
  '--json',
  '--raw-field',
  '--ref',
  '--repo',
  '-F',
  '-f',
  '-R',
  '-r',
])

export const GIT_READ_TIMEOUT_MS = 5000

export const JS_TS_FILE_RE = /\.(?:[cm]?[jt]sx?)$/

export const SOURCE_EXT_RE = /\.(?:c|m)?[jt]sx?$/

export const MCP_CLIENT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--cd',
  '--config',
  '--disable',
  '--enable',
  '--log-level',
  '--profile',
  '-c',
  '-C',
  '-p',
])

export const NO_VERIFY_FLAGS: readonly string[] = ['--no-verify', '-n']

export const NOTION_UPDATE_PAGE_RE = /notion__notion-update-page$/i

export const PLACEHOLDER_VERSION = '0.0.0'

export const MODEL_POLICY_SOURCE = '.pulk/scripts/constants/model-pricing.json'

export const PR_ISSUE_TOPIC: ReadonlySet<string> = new Set(['issue', 'pr'])

export const REPO_MAP_DIR = '.repo-map'

export const MODEL_COST_STORE_NAME = 'pulk-model-cost'

export const TAG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--file',
  '--local-user',
  '--message',
  '-F',
  '-m',
  '-u',
])

export const TEST_FILE_RE =
  /(?:^|[\\/])(?:test|tests|__tests__)[\\/].+\.(?:spec|test)\.(?:[cm]?[jt]sx?)$/u

export const TEST_TREE_RE = /(?:^|\/)(?:test|tests|__tests__)\//

export const DEFAULT_TURN_WINDOW = 6

export const WHERE_MAX_LENGTH = 160
