// MIT licensed. See LICENSE in the generated library.

/**
 * @file `uncurryThis` and the cluster of helpers built atop it. Mirrors
 *   Node.js's internal/per_context/primordials.js. Every other primordials leaf
 *   depends on `uncurryThis` to expose prototype-method primordials, so this
 *   file must be import-safe before any of them. native fast paths
 *   (`node:native-util`) replace the JS forms when running on Pulk runtime's
 *   native Node binary; stock Node and other runtimes fall back to the standard
 *   `bind.bind(call)` shape. **IMPORTANT**: do not destructure on `globalThis`
 *   or `Reflect` here. tsgo has a bug that mis-transpiles destructured
 *   exports.
 */

// ─── uncurryThis ───────────────────────────────────────────────────────
// Mirrors Node.js internal/per_context/primordials.js:
//   const { apply, bind, call } = Function.prototype
//   const uncurryThis = bind.bind(call)
const { apply, bind, call } = Function.prototype
export const uncurryThis = bind.bind(call)
export const applyBind = bind.bind(apply)

// ─── applySafe ─────────────────────────────────────────────────────────
// Native form skips JS-level throw construction on the swallow path.
// JS fallback is the obvious shape: applyBind + try/catch around the
// inner call. Used by logger sinks, debug hooks, abort handlers — any
// place where the callee is untrusted user code and the host doesn't
// care whether it threw.
const applyBoundForSafe = applyBind
export const applySafe = <TArgs extends readonly unknown[], TReturn>(
  fn: (this: unknown, ...args: TArgs) => TReturn,
): ((self: unknown, args: TArgs) => TReturn | undefined) => {
  const apply2 = applyBoundForSafe(fn)
  return (self: unknown, args: TArgs) => {
    try {
      return apply2(self, args)
    } catch {
      return undefined
    }
  }
}

// ─── bindCall ──────────────────────────────────────────────────────────
// Native form is single-dispatch; JS fallback is `Function.prototype.bind`,
// which goes through V8's BoundFunction adapter on every invocation.
// 2x per call when the bound function is hot.

const bindCallFallback = (
  fn: (...args: never[]) => unknown,
  thisArg: unknown,
  ...presetArgs: unknown[]
): ((...args: unknown[]) => unknown) =>
  Function.prototype.bind.apply(fn, [thisArg, ...presetArgs])
export const bindCall = bindCallFallback

// ─── weakRefSafe ───────────────────────────────────────────────────────
// `new WeakRef(target)` throws for non-Object, non-Symbol inputs. The
// Safe form predicates the input first and returns `undefined` for
// non-wrappable values without paying exception-construction cost.
export const weakRefSafe = (target: unknown): WeakRef<WeakKey> | undefined => {
  try {
    return new WeakRef(target as WeakKey)
  } catch {
    return undefined
  }
}
