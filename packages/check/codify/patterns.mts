/**
 * @file Canonical shared stateless regular expressions and registry constants
 *   reused across `packages/check/codify/` rule packs, checkers, and repository
 *   automation scripts.
 */

export const CURL_PIPE_RE = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u

export const CONFLICT_RE = /^(?:<<<<<<< |>>>>>>> )/u

export const MULTILINE_CONFLICT_RE = /^(?:<<<<<<< |>>>>>>> )/mu

export const HTTP_REMOTE_RE =
  /\bhttp:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu

export const PLAINTEXT_HTTP_URL_RE =
  /http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu

export const PLAINTEXT_REMOTE_URL_RE =
  /^http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu

export const QUOTED_HTTP_LOCALHOST_RE =
  /"http:\/\/(?!(?:localhost|127\.0\.0\.1))/iu

export const EMBEDDED_CREDS_RE = /https?:\/\/[^/\s'"@:]+:[^/\s'"@]+@[^\s'"]+/iu

export const FULL_SHA_RE = /^[a-f0-9]{40}$/u

export const SHA256_RE = /^[a-f0-9]{64}$/u

export const USES_RE = /^\s*(?:-\s*)?uses\s*:\s*['"]?([^'"#\s]+)['"]?/u

export const ENV_REF_RE = /^\$\{[A-Za-z0-9_:-]+\}$|^\$[A-Za-z0-9_]+$/u

export const SECRET_ENV_KEY_RE = /(?:TOKEN|SECRET|API_KEY|PASSWORD|AUTH)/iu

export const TLS_DISABLE_RE =
  /\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b|\bcurl\b[^\n]*(?:\s-k(?:\s|$)|\s--insecure\b)/u

export const CHMOD_777_RE = /\bchmod\b[^\n]*\b0?777\b/u

export const PRIVILEGED_RE = /^privileged\s*:\s*true\b/iu

export const BARE_HERE_RE = /\[(?:click\s+here|here)\]\(/iu

export const JS_TS_EXT_RE = /\.[cm]?[jt]s$/u

export const SEMVER_RE =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u

export const EXACT_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u

export const GLOB_META_RE = /[*?[{]/u

export const DEP_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
] as const

// canon: ignore-next(inlinable-pasta-leaf) -- mirrored in independently inlined catalog leaf packages/pasta/src/eco/npm/registry/client.mts
export const NPM_REGISTRY_URL = 'https://registry.npmjs.org'
