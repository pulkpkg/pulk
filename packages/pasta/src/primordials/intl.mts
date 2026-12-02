// MIT licensed. See LICENSE in the generated library.

/**
 * @file Safe references to `Intl` constructors. Captured once at module load so
 *   consumers reading adversarial input never see a tampered global. `new
 *   Intl.X(...)` is expensive (10-14ms for Collator in Node); callers are
 *   responsible for caching instances — these exports are the constructors
 *   only. On the native Node binary the captures come from
 *   `node:native-primordial`, which hoists them from within the sealed module
 *   context; on stock Node they fall back to the global `Intl` object.
 */

export const IntlCollator = Intl.Collator
export const IntlListFormat = Intl.ListFormat
export const IntlPluralRules = Intl.PluralRules
export const IntlSegmenter = Intl.Segmenter
