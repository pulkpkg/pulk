/**
 * @file Safe references to `Math` constants and methods. Methods prefer the
 *   native fast-path (`node:native-primordial`) when available — V8 Fast API typed
 *   implementations TurboFan inlines into JIT'd callers. Constants stay as the
 *   stock `Math.X` since they are pre-computed scalar values with no fast-path
 *   benefit.
 */

// ─── Math (constants) ──────────────────────────────────────────────────
export const MathE = Math.E
export const MathLN2 = Math.LN2
export const MathLN10 = Math.LN10
export const MathLOG2E = Math.LOG2E
export const MathLOG10E = Math.LOG10E
export const MathPI = Math.PI
export const MathSQRT1_2 = Math.SQRT1_2
export const MathSQRT2 = Math.SQRT2

// ─── Math (methods) ────────────────────────────────────────────────────
// Each entry prefers `nativePrimordial.mathX` when running on the native
// Node binary (V8 Fast API typed implementation, TurboFan-inlinable),
// falling back to `Math.x` on stock Node + non-Node runtimes. Math
// constants don't get fast-pathed (no benefit — they're already
// pre-computed scalar values).
export const MathAbs = Math.abs
export const MathAcos = Math.acos
export const MathAcosh = Math.acosh
export const MathAsin = Math.asin
export const MathAsinh = Math.asinh
export const MathAtan = Math.atan
export const MathAtan2 = Math.atan2
export const MathAtanh = Math.atanh
export const MathCbrt = Math.cbrt
export const MathCeil = Math.ceil
export const MathClz32 = Math.clz32
export const MathCos = Math.cos
export const MathCosh = Math.cosh
export const MathExp = Math.exp
export const MathExpm1 = Math.expm1
// `Math.f16round` is ES2025 (Node 22+ / V8 12.x). Older engines lack
// it; the runtime check keeps us undefined-safe instead of crashing
// at import time. No native fast-path yet (would need a separate ES2025
// type signature in the binding).
export const MathF16round: ((value: number) => number) | undefined = (
  Math as { f16round?: ((value: number) => number) | undefined }
).f16round
export const MathFloor = Math.floor
export const MathFround = Math.fround
export const MathHypot = Math.hypot
export const MathImul = Math.imul
export const MathLog = Math.log
export const MathLog1p = Math.log1p
export const MathLog2 = Math.log2
export const MathLog10 = Math.log10
// Math.max / Math.min are variadic. The native fast path only specializes
// the 2-arg case at the C++ level; variadic callers fall back to
// Math.max/min anyway via V8's slow-path machinery. Stick with the
// stock builtins here — they're already V8-inlined for the common 2-arg
// case via type feedback.
export const MathMax = Math.max
export const MathMin = Math.min
export const MathPow = Math.pow
// Math.random doesn't fit a fast-path shape (no args, side-effecting
// PRNG state). Stock builtin is already V8-inlined.
export const MathRandom = Math.random
export const MathRound = Math.round
export const MathSign = Math.sign
export const MathSin = Math.sin
export const MathSinh = Math.sinh
export const MathSqrt = Math.sqrt
export const MathTan = Math.tan
export const MathTanh = Math.tanh
export const MathTrunc = Math.trunc
