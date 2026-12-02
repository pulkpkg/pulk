import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type {
  AstNode,
  RuleContext,
} from '../../../../../../.config/oxlint-plugin/lib/rule/types.mts'
import rule from '../../../../../../.config/oxlint-plugin/pulk/no-dynamic-codegen/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('no-dynamic-codegen', () => {
  it('flags dynamic codegen, realm creation, and node:vm module synthesis', () => {
    new RuleTester().run('no-dynamic-codegen', rule, {
      valid: [
        {
          code: "import { createRequire } from 'node:module'\nexport { createRequire }\n",
        },
        {
          // Type-only imports from node:vm / vm are erased at compile time.
          code:
            [
              "import type vm from 'node:vm'",
              "import type { Script } from 'node:vm'",
              "import { type Script as VmScript } from 'vm'",
              'export type { Script, VmScript, vm }',
            ].join('\n') + '\n',
        },
        {
          code: "const u = new URL('https://example.com')\nconst x = obj[k]()\nconst y = new obj[k]()\nconst z = obj[0]()\nexport { u, x, y, z }\n",
        },
        {
          code: "// oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture\nimport vm from 'node:vm'\nexport { vm }\n",
        },
        {
          code: "// oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture\nconst fn = new Function('return 1')\nexport { fn }\n",
        },
        {
          code: "// oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture\nconst r = eval('1')\nexport { r }\n",
        },
        {
          // Multi-line bypass comment above destructuring from globalThis.
          code:
            [
              '// oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              'const {',
              '  eval: bypassedEval,',
              '} = globalThis',
              'export { bypassedEval }',
            ].join('\n') + '\n',
        },
        {
          // Computed property key named `Script` must not be confused with literal 'Script'.
          code:
            [
              "const Script = 'notScript'",
              'const { [Script]: DynamicCtor } = vm',
              "const x = new DynamicCtor('1')",
              'export { x }',
            ].join('\n') + '\n',
        },
        {
          // Non-global receivers and shadowed global receiver names must not false-positive.
          code:
            [
              "const a = obj.eval('1')",
              "const b = obj['eval']('1')",
              'const b2 = obj[`eval`]("1")',
              "const c = (0, obj.eval)('1')",
              "const d = obj.eval.call(null, '1')",
              "const d2 = (obj as { eval(s: string): unknown }).eval('1')",
              "const e = obj.sub.eval('1')",
              "const f = obj.window.eval('1')",
              "const g = obj[k].eval('1')",
              "const h = getObj().eval('1')",
              "const i = obj.Function('return 1')",
              "const j = new obj.Function('return 1')",
              "const l = obj.AsyncFunction('return 1')",
              'const m = obj.ShadowRealm()',
              'const n = new obj.ShadowRealm()',
              'const o = fn.call(null, 1)',
              'const p = obj[k].call(null, 1)',
              "const self = { eval: (s: string) => s, Function: (s: string) => s }\nconst q = self.eval('1')\nconst r = self.Function('1')",
              "function withWindow(window: { eval(s: string): unknown }) { return window.eval('1') }",
              'export { a, b, b2, c, d, d2, e, f, g, h, i, j, l, m, n, o, p, q, r, withWindow }',
            ].join('\n') + '\n',
        },
        {
          // Non-value eval positions (property names, types, labels, non-global destructuring).
          code:
            [
              'export interface Evaluator { eval(s: string): unknown }',
              'export type EvalFn = typeof eval',
              'export type EvalName = typeof eval.name',
              'export type GlobalEval = typeof globalThis.eval',
              'export class EvaluatorImpl { eval(s: string) { return s } }',
              'const o = { eval: 1 }',
              'const { eval: localEval } = obj',
              'const { setTimeout: st, ...rest } = globalThis',
              'const g = globalThis',
              'eval: for (let i = 0; i < 1; i += 1) { break eval }',
              'export { g, localEval, o, rest, st }',
            ].join('\n') + '\n',
        },
        {
          // Unimported Script, shadowed vm, computed [Script] destructuring, and non-vm receivers must not false-positive.
          code:
            [
              'class Script {}',
              "const a = new Script('1')",
              "const b = new foo.Script('1')",
              "const c = new getObj().Script('1')",
              "const d = new foo.SourceTextModule('x')",
              'const e = new foo.SyntheticModule([], () => {})',
              "const f = foo.SourceTextModule('x')",
              'const g = getFn()()',
              'const h = new (getCtor())()',
              "function withVm(vm: { Script: new (s: string) => unknown }) { return new vm.Script('1') }",
              "const keyName = 'notScript'",
              'const { [keyName]: DynamicCtor } = vm',
              "const i = new DynamicCtor('1')",
              'const [ignored] = vm.Script',
              'export { a, b, c, d, e, f, g, h, i, ignored, withVm }',
            ].join('\n') + '\n',
        },
        {
          // Non-dynamic Reflect calls and shadowed Reflect must not false-positive.
          code:
            [
              "const a = Reflect.construct(URL, ['https://example.com'])",
              'const b = Reflect.apply(fn, null, [])',
              "const c = Reflect.get(obj, 'a')",
              'const d = Reflect.construct()',
              "const e = obj.construct(Function, ['return 1'])",
              "const f = obj.apply(Function, null, ['return 1'])",
              "function withReflect(Reflect: { construct(a: unknown, b: unknown): unknown }) { return Reflect.construct(Function, ['1']) }",
              'export { a, b, c, d, e, f, withReflect }',
            ].join('\n') + '\n',
        },
        {
          // Non-vm imports, requires, template literals with expressions, and non-eval aliases.
          code:
            [
              "const a = require('node:fs')",
              'const b = require()',
              'const c = require(modName)',
              'const d = require(123)',
              'const d2 = require(`node:${modName}`)',
              "const e = process.getBuiltinModule('node:fs')",
              "const f = other('node:vm')",
              'const g = obj.eval',
              'let h',
              'h = obj.eval',
              'h = 1',
              "export async function load(p: string) { const x = await import('node:fs'); return [x, import(p), import(`node:${p}`)] }",
              'export { a, b, c, d, d2, e, f, g, h }',
            ].join('\n') + '\n',
        },
        {
          // Destructuring non-Script or non-Identifier shapes from a bypassed vm load.
          code:
            [
              '// oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              "const [first] = require('vm')",
              '// oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              "const { Script: { prototype: p }, other, ...rest } = require('vm')",
              'export { first, other, p, rest }',
            ].join('\n') + '\n',
        },
        {
          // Non-function `.constructor`, non-invoked references, shadowed Object/Reflect, and bypassed prototype-chain calls.
          code:
            [
              'const cloned = new ta.constructor(len)',
              "const custom = obj.constructor('1')",
              'const plain = Object.prototype.constructor()',
              "const nonGlobal = new obj.Function.prototype.constructor('1')",
              'const AsyncFn = (async () => {}).constructor',
              'const isAsync = fn instanceof AsyncFn',
              'const ctorName = (() => {}).constructor.name',
              'const helper = () => 1',
              'const val = helper()',
              "const fromObj = Object.getPrototypeOf(obj).constructor('1')",
              "const noArgProto = Object.getPrototypeOf().constructor('1')",
              "const notGetProto = Object.create(() => {}).constructor('1')",
              "const bareCall = getProto(() => {}).constructor('1')",
              "function withObject(Object: { getPrototypeOf(x: unknown): { constructor(s: string): unknown } }) { return Object.getPrototypeOf(() => {}).constructor('1') }",
              'const [ignoredCtor] = Function',
              'const [ignoredProto] = Function.prototype',
              'const { other: otherProp, constructor: { name: innerName }, ...restProto } = Function.prototype',
              'const { other: otherFnProp, constructor: { name: fnCtorName }, ...restFn } = Function',
              'const objProtoFromFnProto = Object.getPrototypeOf(Function.prototype).constructor()',
              "const protoFromFnProto = Function.prototype['__proto__'].constructor()",
              'const reflectOther = Reflect.get(Function.prototype, dynamicKey)()',
              'const reflectOneArg = Reflect.get(Function.prototype)()',
              "const reflectSafeProp = Reflect.get(Function.prototype, 'name')()",
              "const reflectNonGlobal = Reflect.get(obj, 'Function')()",
              'export function scopeA() { const fn = () => 1; return fn() }',
              'export function scopeB(fn: { constructor: new () => unknown }) { return new fn.constructor() }',
              '// oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              "const bypassedArrow = (() => {}).constructor('return 1')",
              '// oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              "const bypassedProto = Function.prototype.constructor('return 1')",
              'export { bareCall, bypassedArrow, bypassedProto, cloned, ctorName, custom, fnCtorName, fromObj, ignoredCtor, ignoredProto, innerName, isAsync, noArgProto, nonGlobal, notGetProto, objProtoFromFnProto, otherFnProp, otherProp, plain, protoFromFnProto, reflectNonGlobal, reflectOneArg, reflectOther, reflectSafeProp, restFn, restProto, val, withObject }',
            ].join('\n') + '\n',
        },
      ],
      invalid: [
        {
          code: "import vm from 'node:vm'\nexport { vm }\n",
          errors: [{ messageId: 'bannedVm' }],
        },
        {
          code: "import 'node:vm'\n",
          errors: [{ messageId: 'bannedVm' }],
        },
        {
          code: "import { type Script, SourceTextModule, SyntheticModule, runInNewContext } from 'vm'\nexport type { Script }\nexport { SourceTextModule, SyntheticModule, runInNewContext }\n",
          errors: [{ messageId: 'bannedVm' }],
        },
        {
          code: "export async function load() { return [import('node:vm'), import(`vm`)] }\n",
          errors: [{ messageId: 'bannedVm' }, { messageId: 'bannedVm' }],
        },
        {
          code: "const vm = require('vm')\nconst vm2 = process.getBuiltinModule('node:vm')\nconst vm3 = require(`node:vm`)\nexport { vm, vm2, vm3 }\n",
          errors: [
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
          ],
        },
        {
          code:
            [
              "const a = new Function('return 1')",
              "const b = Function('return 2')",
              "const c = globalThis.Function('return 3')",
              "const d = new window['Function']('return 4')",
              'const d2 = new globalThis[`Function`]("return 4b")',
              "const e = new self.AsyncFunction('return 5')",
              "const f = global.GeneratorFunction('return 6')",
              "const g = AsyncGeneratorFunction('return 7')",
              "const h = Function.call(null, 'return 8')",
              "const i = globalThis.Function.apply(null, ['return 9'])",
              "const j = Function.bind(null, 'return 10')",
              'const k = Function[`call`](null, "return 11")',
              "const l = Reflect.construct(Function, ['return 12'])",
              "const m = globalThis.Reflect.apply(Function, null, ['return 13'])",
              'export { a, b, c, d, d2, e, f, g, h, i, j, k, l, m }',
            ].join('\n') + '\n',
          errors: [
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
          ],
        },
        {
          // Direct, indirect, global-member, value-position, and destructured eval.
          code:
            [
              "const a = eval('1')",
              "const b = (0, eval)('2')",
              "const c = globalThis.eval('3')",
              "const d = window['eval']('4')",
              'const d2 = globalThis[`eval`]("4b")',
              "const e = globalThis.window.eval('5')",
              "const f = (globalThis?.eval)('6')",
              "const f2 = (globalThis as { eval(s: string): unknown }).eval('6b')",
              "const f3 = (eval as (s: string) => unknown)('6c')",
              "const g = eval.call(null, '7')",
              "const h = globalThis.eval.apply(null, ['8'])",
              "const i = (0, eval).bind(null, '9')",
              'const j = eval',
              'const k = globalThis.eval',
              'let l',
              'l = eval',
              'l = globalThis.eval',
              'const m = pass(eval)',
              'const n = pass(globalThis.eval)',
              'const o = [eval]',
              'const p = { eval }',
              'const q = eval`10`',
              "const r = Reflect.apply(eval, null, ['11'])",
              'const { eval: destructuredEval } = globalThis',
              "const { 'eval': strEval } = window",
              '({ eval: l } = globalThis)',
              'export { a, b, c, d, d2, destructuredEval, e, f, f2, f3, g, h, i, j, k, l, m, n, o, p, q, r, strEval }',
            ].join('\n') + '\n',
          errors: [
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
            { messageId: 'bannedEval' },
          ],
        },
        {
          code:
            [
              'const r1 = new ShadowRealm()',
              'const r2 = ShadowRealm()',
              'const r3 = globalThis.ShadowRealm()',
              'const r4 = new window.ShadowRealm()',
              "const r5 = new global['ShadowRealm']()",
              'const r6 = Reflect.construct(ShadowRealm, [])',
              'export { r1, r2, r3, r4, r5, r6 }',
            ].join('\n') + '\n',
          errors: [
            { messageId: 'bannedRealm' },
            { messageId: 'bannedRealm' },
            { messageId: 'bannedRealm' },
            { messageId: 'bannedRealm' },
            { messageId: 'bannedRealm' },
            { messageId: 'bannedRealm' },
          ],
        },
        {
          code: "mod._compile('module.exports = 1', 'x.js')\nmod['_compile']('module.exports = 2', 'y.js')\nmod[`_compile`]('module.exports = 3', 'z.js')\n",
          errors: [
            { messageId: 'bannedModuleCompile' },
            { messageId: 'bannedModuleCompile' },
            { messageId: 'bannedModuleCompile' },
          ],
        },
        {
          code:
            [
              "const m1 = new SourceTextModule('export default 1')",
              'const m2 = new SyntheticModule([], () => {})',
              "const m3 = SourceTextModule('export default 2')",
              "const m4 = Reflect.construct(vm.SourceTextModule, ['export default 3'])",
              "const fn = vm.compileFunction('return 1')",
              "const s1 = new vm.Script('1')",
              "const s2 = new vm['Script']('2')",
              'const s2b = new vm[`Script`]("2b")',
              "const s3 = new (0, vm.Script)('3')",
              "const s4 = new (vm as { Script: new (s: string) => unknown }).Script('4')",
              "const s5 = Reflect.construct(vm.Script, ['5'])",
              'export { fn, m1, m2, m3, m4, s1, s2, s2b, s3, s4, s5 }',
            ].join('\n') + '\n',
          errors: [
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
          ],
        },
        {
          // Script imported directly, aliased, or via ES2022 string import name from node:vm.
          code:
            [
              '// oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              "import { Script, Script as VmScript, 'Script' as StrScript } from 'node:vm'",
              "const s1 = new Script('1')",
              "const s2 = new VmScript('2')",
              "const s3 = new StrScript('3')",
              'export { s1, s2, s3 }',
            ].join('\n') + '\n',
          errors: [
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
          ],
        },
        {
          // Default/namespace vm import used as receiver for Script and VM module ctors.
          code:
            [
              '// oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              "import myVm from 'node:vm'",
              "const s = new myVm.Script('1')",
              "const m1 = new myVm.SourceTextModule('export default 1')",
              'const m2 = myVm.SyntheticModule([], () => {})',
              'export { m1, m2, s }',
            ].join('\n') + '\n',
          errors: [
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
          ],
        },
        {
          // Destructuring (including string keys, computed string keys, defaults) and aliasing from vm.
          code:
            [
              'const { Script = Fallback } = vm',
              "const { 'Script': StrScript } = vm",
              "const { ['Script']: CompScript = Fallback } = vm",
              'const alias = vm',
              'const DirectScript = vm.Script',
              "const s1 = new Script('1')",
              "const s2 = new StrScript('2')",
              "const s3 = new CompScript('3')",
              "const s4 = new alias.Script('4')",
              "const s5 = new DirectScript('5')",
              'export { s1, s2, s3, s4, s5 }',
            ].join('\n') + '\n',
          errors: [
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
          ],
        },
        {
          // require / getBuiltinModule / await import (including TS cast) bindings tracked for Script.
          code:
            [
              'export async function load() {',
              '  // oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              "  const myVm = process.getBuiltinModule('node:vm')",
              '  // oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              "  const { Script: ReqScript } = require('vm')",
              '  // oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              "  const { Script: DynScript } = await (import('node:vm') as Promise<{ Script: new (s: string) => unknown }>)",
              '  let assignedVm',
              '  // oxlint-disable-next-line pulk/no-dynamic-codegen -- test fixture',
              "  assignedVm = require('vm')",
              "  return [new myVm.Script('1'), new ReqScript('2'), new DynScript('3'), new assignedVm.Script('4')]",
              '}',
            ].join('\n') + '\n',
          errors: [
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
            { messageId: 'bannedVm' },
          ],
        },
        {
          // Prototype-chain Function acquisition via literals, Function.prototype, getPrototypeOf, aliasing, and destructuring.
          code:
            [
              "const a = (() => {}).constructor('return 1')",
              "const b = new ((() => {}).constructor)('return 2')",
              "const c = (function () {}).constructor('return 3')",
              "const d = (async () => {}).constructor('return 4')",
              "const e = (async function () {}).constructor('return 5')",
              "const f = (function* () {}).constructor('return 6')",
              "const g = (async function* () {}).constructor('return 7')",
              "const h = (() => {})['constructor']('return 8')",
              'const i = (() => {})[`constructor`]("return 9")',
              "const j = Function.prototype.constructor('return 10')",
              "const k = new Function.prototype.constructor('return 11')",
              "const l = globalThis.Function.prototype.constructor('return 12')",
              "const m = AsyncFunction.prototype.constructor('return 13')",
              "const n = Function['prototype']['constructor']('return 14')",
              "const o = Function.constructor('return 15')",
              "const p = (() => {}).constructor.constructor('return 16')",
              "const q = Object.getPrototypeOf(() => {}).constructor('return 17')",
              "const r = Reflect.getPrototypeOf(async function () {}).constructor('return 18')",
              "const s = globalThis.Object.getPrototypeOf(function* () {}).constructor('return 19')",
              "const t = (() => {}).constructor.call(null, 'return 20')",
              "const u = Function.prototype.constructor.apply(null, ['return 21'])",
              "const v = (() => {}).constructor.bind(null, 'return 22')",
              "const w = Reflect.construct((() => {}).constructor, ['return 23'])",
              "const x = Reflect.apply(Function.prototype.constructor, null, ['return 24'])",
              'const Fn1 = (() => {}).constructor',
              'const Fn2 = Function.prototype.constructor',
              'const { constructor: Fn3 } = () => {}',
              'const { constructor: Fn4 = Fallback } = Function.prototype',
              'const { constructor: Fn5 } = Function',
              'const fnProto = Function.prototype',
              'const arrowFn = () => {}',
              'const asyncProto = Object.getPrototypeOf(async () => {})',
              'let assignedFn',
              'assignedFn = (() => {}).constructor',
              'const { prototype: fnProtoFromCtor } = Function',
              'const { prototype: { constructor: NestedFn } } = Function',
              'const { Function: GlobalFn, AsyncFunction: { prototype: asyncGlobalProto } } = globalThis',
              'function hoistedFn() {}',
              'async function asyncDecl() {}',
              'function* genDecl() {}',
              'class LocalClass {}',
              "const y1 = Fn1('return 25')",
              "const y2 = new Fn2('return 26')",
              "const y3 = Fn3('return 27')",
              "const y4 = new Fn4('return 28')",
              "const y5 = Fn5('return 29')",
              "const y6 = fnProto.constructor('return 30')",
              "const y7 = arrowFn.constructor('return 31')",
              "const y8 = asyncProto.constructor('return 32')",
              "const y9 = assignedFn('return 33')",
              "const y10 = hoistedFn.constructor('return 34')",
              "const y11 = asyncDecl.constructor('return 35')",
              "const y12 = genDecl.constructor('return 36')",
              "const y13 = (class {}).constructor('return 37')",
              "const y14 = LocalClass.constructor('return 38')",
              "const y15 = Object.getPrototypeOf(arrowFn).constructor('return 39')",
              "const y16 = Object.getPrototypeOf(Function).constructor('return 40')",
              "const y17 = (() => {})['__proto__'].constructor('return 41')",
              "const y18 = fnProtoFromCtor.constructor('return 42')",
              "const y19 = NestedFn('return 43')",
              "const y20 = GlobalFn('return 44')",
              "const y21 = asyncGlobalProto.constructor('return 45')",
              "const y22 = Reflect.get(Function.prototype, 'constructor')('return 46')",
              "const y23 = Reflect.get(() => {}, 'constructor')('return 47')",
              "const y24 = Reflect.get(globalThis, 'Function')('return 48')",
              'export { a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p, q, r, s, t, u, v, w, x, y1, y2, y3, y4, y5, y6, y7, y8, y9, y10, y11, y12, y13, y14, y15, y16, y17, y18, y19, y20, y21, y22, y23, y24 }',
            ].join('\n') + '\n',
          errors: [
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
            { messageId: 'bannedFunction' },
          ],
        },
      ],
    })
  })

  it('falls back to globalScope.through when eval is not registered in globalScope.set', () => {
    const reported: string[] = []
    const programNode = { type: 'Program' } as unknown as AstNode
    const evalId = {
      type: 'Identifier',
      name: 'eval',
      parent: { type: 'CallExpression' },
    }
    const otherId = {
      type: 'Identifier',
      name: 'otherGlobal',
      parent: { type: 'CallExpression' },
    }
    const listeners = rule.create({
      sourceCode: {
        text: "otherGlobal(); eval('1')\n",
        getScope() {
          return {
            set: new Map(),
            through: [{ identifier: otherId }, { identifier: evalId }],
            upper: null,
          }
        },
      },
      report(descriptor: { messageId: string }) {
        reported.push(descriptor.messageId)
      },
    } as unknown as RuleContext)
    listeners['Program:exit']?.(programNode)
    assert.deepEqual(reported, ['bannedEval'])
  })
})
