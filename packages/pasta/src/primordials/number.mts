// MIT licensed. See LICENSE in the generated library.

/**
 * @file Safe references to `Number`, its constants, predicates, and parse
 *   helpers. Predicates prefer the native fast-path (`node:native-primordial`);
 *   static `parseFloat` / `parseInt` use the FastOneByteString-typed bindings
 *   for ASCII inputs and fall back to stock `Number.parse*` otherwise.
 */

import { uncurryThis } from './uncurry.mts'

export const NumberCtor = Number

// ─── Number (constants) ────────────────────────────────────────────────
export const NumberEPSILON = Number.EPSILON
export const NumberMAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER
export const NumberMAX_VALUE = Number.MAX_VALUE
export const NumberMIN_SAFE_INTEGER = Number.MIN_SAFE_INTEGER
export const NumberMIN_VALUE = Number.MIN_VALUE
export const NumberNEGATIVE_INFINITY = Number.NEGATIVE_INFINITY
export const NumberPOSITIVE_INFINITY = Number.POSITIVE_INFINITY

// ─── Number (methods) ──────────────────────────────────────────────────
// Predicates prefer the native fast-path; static parse* keep the stock
// builtins (their fast paths require Local<String> handling, deferred
// to a future binding extension).
export const NumberIsFinite = Number.isFinite
export const NumberIsInteger = Number.isInteger
export const NumberIsNaN = Number.isNaN
export const NumberIsSafeInteger = Number.isSafeInteger
// `numberParseFloat` and `numberParseInt10` are FastOneByteString-typed
// bindings — V8 only invokes the C++ fast path when the input string
// is sequential one-byte (ASCII). Two-byte strings, BigInt-as-string,
// etc. fall through to the slow path automatically. parseInt is
// specialized to radix 10 because every parseInt site in this repo
// and in pulk-cli uses `parseInt(s, 10)`. The wrapper below
// preserves the "missing radix" and "radix !== 10" cases by routing
// to stock Number.parseInt — only radix 10 or an omitted radix hits
// the Fast API path.
export const NumberParseFloat = Number.parseFloat
export const NumberParseInt = Number.parseInt
export const NumberPrototypeToExponential = uncurryThis(
  Number.prototype.toExponential,
)
export const NumberPrototypeToFixed = uncurryThis(Number.prototype.toFixed)
export const NumberPrototypeToPrecision = uncurryThis(
  Number.prototype.toPrecision,
)
export const NumberPrototypeToString = uncurryThis(Number.prototype.toString)
export const NumberPrototypeValueOf = uncurryThis(Number.prototype.valueOf)
