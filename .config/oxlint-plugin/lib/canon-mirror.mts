/*
 * @file Rule-facing helpers for the `@canon-mirror` exemption — the sibling
 *   of `pulk-paths.mts` for the canon-mirror concern. A verbatim upstream
 *   mirror (a shim kept byte-close to its upstream source, e.g. a conformance
 *   shim re-exposing upstream's API so upstream's OWN test suite runs against a
 *   port) legitimately fights the pulk's fidelity rules: the upstream test
 *   `import Yoga from "../../yoga.js"` REQUIRES a default export, the mirror is
 *   a 1400-line cohesive unit that can't split, and the idiom rules (sort-*,
 *   prefer-undefined-over-null, …) would rewrite it away from its upstream
 *   shape. A file that carries the validated `@canon-mirror` header marker
 *   (grammar + parser in `comment-markers.mts`) opts out of exactly the rules
 *   in `CANON_MIRROR_EXEMPT_RULES` and nothing else.
 *
 *   Two coupled surfaces consume this:
 *
 *   - pulk/* fidelity rules self-exempt: each calls `isCanonMirror(context)`
 *     and returns `{}`, no visitors, on a marked mirror — the same shape as the
 *     existing `isConfigEntrypoint` / `isPluginInternalPath` guards. A rule that
 *     never consults `isCanonMirror` can never be silenced by the marker, so
 *     the exempt set is bounded structurally, not by a blanket path ignore.
 *   - rules the pulk does NOT own (oxlint core, e.g. `curly`) can't self-exempt,
 *     so they route through a marker-gated file-scope `oxlint-disable` that
 *     `no-file-scope-oxlint-disable` PERMITS only when every named rule is in
 *     `CANON_MIRROR_EXEMPT_RULES`.
 *
 *   `CANON_MIRROR_EXEMPT_RULES` is the ONE source of the exempted-rule set;
 *   the validation check (`canon-mirror-markers-are-declared`) re-asserts
 *   membership for defense-in-depth.
 */

import { parseCanonMirrorMarker, sourceTextOf } from './comment/markers.mts'
import type { RuleContext } from './rule/types.mts'

/**
 * The rules a declared `@canon-mirror` file is exempt from — the single
 * source of truth. pulk/* entries are the fidelity rules that self-exempt via
 * `isCanonMirror`; `curly`, and any future non-pulk core rule, is exempt
 * only through a marker-gated file-scope disable that
 * `no-file-scope-oxlint-disable` allows. Keep this list in sync with the
 * per-rule guards; the validation check asserts a file-scope disable on a
 * mirror names nothing outside it.
 */
export const CANON_MIRROR_EXEMPT_RULES: readonly string[] = [
  'curly',
  'pulk/export-top-level-functions',
  'pulk/max-file-lines',
  'pulk/no-default-export',
  'pulk/no-file-scope-oxlint-disable',
  'pulk/prefer-function-declaration',
  'pulk/prefer-node-builtin-imports',
  'pulk/prefer-undefined-over-null',
  'pulk/sort-array-literals',
  'pulk/sort-boolean-chains',
  'pulk/sort-equality-disjunctions',
  'pulk/sort-named-imports',
  'pulk/sort-object-literal-properties',
  'pulk/sort-regex-alternations',
  'pulk/sort-set-args',
  'pulk/sort-source-methods',
]

const EXEMPT_RULE_SET = new Set(CANON_MIRROR_EXEMPT_RULES)

/**
 * True when the file currently being linted carries a well-formed
 * `@canon-mirror` header marker. Reads the raw source text (engine-version-
 * independent, exactly like `makeBypassChecker`) and delegates grammar to
 * `parseCanonMirrorMarker` so the marker is recognized identically by rules,
 * the validator, and the format-deriver. Rules guard with
 * `if (isCanonMirror(context)) return {}`.
 */
export function isCanonMirror(context: RuleContext): boolean {
  return parseCanonMirrorMarker(sourceTextOf(context)) !== undefined
}

/**
 * True when the rule named by an `oxlint-disable <rule>` directive is one a
 * declared canon mirror may exempt via a file-scope disable. Bare oxlint
 * core names (`curly`) and `pulk/<id>` names are matched as authored.
 */
export function isCanonMirrorExemptRule(ruleName: string): boolean {
  return EXEMPT_RULE_SET.has(ruleName.trim())
}
