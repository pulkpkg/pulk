/**
 * @file Pulk-canonical output normalization for tests: strip ANSI color/style
 *   escapes and trim, so assertions match the plain text a user reads rather
 *   than the styled bytes a TTY renders. Uses Node's ANSI control-sequence
 *   stripper so there's one normalization path for test output. Pairs with
 *   `./platform.mts`, path normalization — reach for `cleanOutput` instead of
 *   hand-rolling an ANSI regex at each call site.
 */

import { stripVTControlCharacters } from 'node:util'

// Node's `stripVTControlCharacters` omits ECMA-48 APC (`ESC _` / `0x9F`, used
// by Kitty Graphics `ESC _ G ... ST`), DCS (`ESC P` / `0x90`), SOS (`ESC X` /
// `0x98`), and PM (`ESC ^` / `0x9E`) control strings. Strip them explicitly too.
// oxlint-disable-next-line no-control-regex
const EXTRA_CONTROL_STRINGS_RE =
  /(?:(?:\u001B[PX^_k]|[\u0090\u0098\u009E\u009F])(?:\u001B\u001B|[^\u0007\u0018\u001A\u001B\u0080-\u009F])*?(?:\u0007|\u001B\u005C|\u009C))/gu

function stripAnsi(text: string): string {
  return stripVTControlCharacters(text).replace(EXTRA_CONTROL_STRINGS_RE, '')
}

// Decorative glyphs the pulk loggers prefix (⚡ banner, ✧ sparkle, and the
// bare variation-selector that can trail an emoji) — stripped alongside ANSI so
// output assertions don't depend on cosmetic chrome.
const DECORATIVE_RE = /(?:⚡|✧|︎)\s*/g

/**
 * Strip ANSI escapes + decorative glyphs and trim. Use on captured stdout/
 * stderr before asserting on its text content.
 */
export function cleanOutput(text: string): string {
  return stripAnsi(text).replace(DECORATIVE_RE, '').trim()
}

/**
 * Strip ANSI + decorative glyphs WITHOUT trimming — for when leading/trailing
 * whitespace is part of what's under test, column alignment, indentation.
 */
export function stripDecoration(text: string): string {
  return stripAnsi(text).replace(DECORATIVE_RE, '')
}
