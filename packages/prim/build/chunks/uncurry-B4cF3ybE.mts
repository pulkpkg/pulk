// packages/pasta/src/primordials/uncurry.mts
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
const { apply, bind, call } = Function.prototype;
const uncurryThis = bind.bind(call);
bind.bind(apply);
export { uncurryThis as t };
