/**
 * @file Disallow dynamic code generation, realm creation, and dynamic module
 *   synthesis (`new Function`, `eval`, `ShadowRealm`, `node:vm`,
 *   `Module.prototype._compile`). Dynamic codegen breaks AOT compilers (Perry,
 *   tsn, Bun `--aot --trim`), strict CSP, and edge runtimes. Bypass: a
 *   `oxlint-disable-next-line pulk/no-dynamic-codegen` comment on the call
 *   or import.
 */

import { makeBypassChecker } from '../../lib/comment/markers.mts'
import type { AstNode, RuleContext, RuleScope } from '../../lib/rule/types.mts'

type ScopeVariable = NonNullable<ReturnType<RuleScope['set']['get']>>

interface FunctionBindings {
  readonly ctors: Map<ScopeVariable, string>
  readonly protos: Map<ScopeVariable, string>
  readonly values: Map<ScopeVariable, string>
}

const CALL_APPLY_BIND = new Set(['apply', 'bind', 'call'])
const FUNCTION_CTORS = new Set([
  'AsyncFunction',
  'AsyncGeneratorFunction',
  'Function',
  'GeneratorFunction',
])
const GLOBAL_RECEIVERS = new Set(['global', 'globalThis', 'self', 'window'])
const PROTO_GETTER_RECEIVERS = new Set(['Object', 'Reflect'])
const REALM_SET = new Set(['ShadowRealm'])
const REFLECT_SET = new Set(['Reflect'])
const TRANSPARENT_WRAPPERS = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
])
const VM_DIRECT_METHODS = new Set([
  'compileFunction',
  'runInContext',
  'runInNewContext',
  'runInThisContext',
])
const VM_MODULE_CTORS = new Set(['SourceTextModule', 'SyntheticModule'])
const VM_SPECIFIERS = new Set(['node:vm', 'vm'])

function identifierName(node: AstNode | undefined): string | undefined {
  return node?.type === 'Identifier' ? (node.name as string) : undefined
}

function staticStringValue(node: AstNode | undefined): string | undefined {
  if (node?.type === 'Literal' && typeof node.value === 'string') {
    return node.value
  }
  if (
    node?.type === 'TemplateLiteral' &&
    (node.expressions as readonly AstNode[]).length === 0
  ) {
    return ((node.quasis as readonly AstNode[])[0]!.value as { cooked: string })
      .cooked
  }
  return undefined
}

function memberPropName(node: AstNode): string | undefined {
  const prop = node.property as AstNode
  return node.computed ? staticStringValue(prop) : identifierName(prop)
}

function propertyKeyName(prop: AstNode): string | undefined {
  const key = prop.key as AstNode
  return prop.computed
    ? staticStringValue(key)
    : (identifierName(key) ?? staticStringValue(key))
}

function bindingIdentifierName(node: AstNode): string | undefined {
  const target =
    node.type === 'AssignmentPattern' ? (node.left as AstNode) : node
  return identifierName(target)
}

function unwrapExpr(node: AstNode): AstNode {
  let cur = node
  for (;;) {
    if (cur.type === 'SequenceExpression') {
      const exprs = cur.expressions as readonly AstNode[]
      cur = exprs[exprs.length - 1]!
    } else if (TRANSPARENT_WRAPPERS.has(cur.type)) {
      cur = cur.expression as AstNode
    } else {
      return cur
    }
  }
}

function resolveVariable(
  node: AstNode,
  sourceCode: RuleContext['sourceCode'],
): ScopeVariable | undefined {
  for (
    let scope: RuleScope | null = sourceCode.getScope(node);
    scope;
    scope = scope.upper
  ) {
    const variable = scope.set.get(node.name as string)
    if (variable) {
      return variable
    }
  }
  return undefined
}

function isGlobalIdentifier(
  node: AstNode,
  sourceCode: RuleContext['sourceCode'],
): boolean {
  const variable = resolveVariable(node, sourceCode)
  return !variable || variable.defs.length === 0
}

function isGlobalReceiver(
  node: AstNode,
  sourceCode: RuleContext['sourceCode'],
): boolean {
  const cur = unwrapExpr(node)
  const id = identifierName(cur)
  if (id) {
    return GLOBAL_RECEIVERS.has(id) && isGlobalIdentifier(cur, sourceCode)
  }
  if (cur.type === 'MemberExpression') {
    const prop = memberPropName(cur)
    return (
      prop !== undefined &&
      GLOBAL_RECEIVERS.has(prop) &&
      isGlobalReceiver(cur.object as AstNode, sourceCode)
    )
  }
  return false
}

function globalTargetName(
  node: AstNode,
  targets: ReadonlySet<string>,
  sourceCode: RuleContext['sourceCode'],
  requireUnshadowed?: boolean | undefined,
): string | undefined {
  const id = identifierName(node)
  if (id) {
    return targets.has(id) &&
      (!requireUnshadowed || isGlobalIdentifier(node, sourceCode))
      ? id
      : undefined
  }
  if (node.type === 'MemberExpression') {
    const prop = memberPropName(node)
    return prop &&
      targets.has(prop) &&
      isGlobalReceiver(node.object as AstNode, sourceCode)
      ? prop
      : undefined
  }
  return undefined
}

function unscopedName(node: AstNode): string | undefined {
  const id = identifierName(node)
  if (id) {
    return id
  }
  return node.type === 'MemberExpression' ? memberPropName(node) : undefined
}

function resolveBindingVariable(
  target: AstNode,
  sourceCode: RuleContext['sourceCode'],
): ScopeVariable | undefined {
  const id =
    target.type === 'AssignmentPattern' ? (target.left as AstNode) : target
  return id.type === 'Identifier' ? resolveVariable(id, sourceCode) : undefined
}

function functionLikeNodeCtorName(node: AstNode): string | undefined {
  if (node.type === 'ClassExpression' || node.type === 'ClassDeclaration') {
    return 'Function'
  }
  if (
    node.type !== 'ArrowFunctionExpression' &&
    node.type !== 'FunctionExpression' &&
    node.type !== 'FunctionDeclaration'
  ) {
    return undefined
  }
  const isAsync = Boolean(node.async)
  const isGenerator = Boolean(node.generator)
  if (isAsync && isGenerator) {
    return 'AsyncGeneratorFunction'
  }
  if (isAsync) {
    return 'AsyncFunction'
  }
  if (isGenerator) {
    return 'GeneratorFunction'
  }
  return 'Function'
}

function declaredFunctionValueCtorName(
  variable: ScopeVariable,
): string | undefined {
  const { defs } = variable
  for (let i = 0, { length } = defs; i < length; i += 1) {
    const def = defs[i]!
    if (def.type === 'FunctionName' || def.type === 'ClassName') {
      return functionLikeNodeCtorName(def.node as AstNode)
    }
  }
  return undefined
}

function reflectGetArgs(
  node: AstNode,
  sourceCode: RuleContext['sourceCode'],
): readonly [AstNode, string] | undefined {
  if (node.type !== 'CallExpression') {
    return undefined
  }
  const callee = unwrapExpr(node.callee as AstNode)
  if (
    callee.type !== 'MemberExpression' ||
    memberPropName(callee) !== 'get' ||
    !globalTargetName(
      unwrapExpr(callee.object as AstNode),
      REFLECT_SET,
      sourceCode,
      true,
    )
  ) {
    return undefined
  }
  const args = node.arguments as readonly AstNode[]
  const prop = args.length >= 2 ? staticStringValue(args[1]) : undefined
  return prop ? [unwrapExpr(args[0]!), prop] : undefined
}

function functionValueCtorName(
  node: AstNode,
  sourceCode: RuleContext['sourceCode'],
  bindings: FunctionBindings,
): string | undefined {
  const literal = functionLikeNodeCtorName(node)
  if (literal) {
    return literal
  }
  if (node.type === 'Identifier') {
    const variable = resolveVariable(node, sourceCode)
    if (variable) {
      const tracked =
        bindings.values.get(variable) ?? declaredFunctionValueCtorName(variable)
      if (tracked) {
        return tracked
      }
    }
  }
  return functionCtorTargetName(node, sourceCode, bindings)
    ? 'Function'
    : undefined
}

function getPrototypeOfFnCtorName(
  node: AstNode,
  sourceCode: RuleContext['sourceCode'],
  bindings: FunctionBindings,
): string | undefined {
  if (node.type !== 'CallExpression') {
    return undefined
  }
  const callee = unwrapExpr(node.callee as AstNode)
  if (
    callee.type !== 'MemberExpression' ||
    memberPropName(callee) !== 'getPrototypeOf'
  ) {
    return undefined
  }
  if (
    !globalTargetName(
      unwrapExpr(callee.object as AstNode),
      PROTO_GETTER_RECEIVERS,
      sourceCode,
      true,
    )
  ) {
    return undefined
  }
  const args = node.arguments as readonly AstNode[]
  return args.length > 0
    ? functionValueCtorName(unwrapExpr(args[0]!), sourceCode, bindings)
    : undefined
}

function functionProtoCtorName(
  node: AstNode,
  sourceCode: RuleContext['sourceCode'],
  bindings: FunctionBindings,
): string | undefined {
  if (node.type === 'Identifier') {
    const variable = resolveVariable(node, sourceCode)
    const tracked = variable ? bindings.protos.get(variable) : undefined
    if (tracked) {
      return tracked
    }
  }
  const fnValOrProto =
    functionValueCtorName(node, sourceCode, bindings) ??
    getPrototypeOfFnCtorName(node, sourceCode, bindings)
  if (fnValOrProto) {
    return fnValOrProto
  }
  if (node.type === 'MemberExpression') {
    const prop = memberPropName(node)
    if (prop === 'prototype') {
      return functionCtorTargetName(
        unwrapExpr(node.object as AstNode),
        sourceCode,
        bindings,
      )
    }
    if (prop === '__proto__') {
      return functionValueCtorName(
        unwrapExpr(node.object as AstNode),
        sourceCode,
        bindings,
      )
    }
  }
  return undefined
}

function functionCtorTargetName(
  node: AstNode,
  sourceCode: RuleContext['sourceCode'],
  bindings: FunctionBindings,
): string | undefined {
  if (node.type === 'Identifier') {
    const variable = resolveVariable(node, sourceCode)
    const tracked = variable ? bindings.ctors.get(variable) : undefined
    if (tracked) {
      return tracked
    }
  }
  const direct = globalTargetName(node, FUNCTION_CTORS, sourceCode)
  if (direct) {
    return direct
  }
  if (
    node.type === 'MemberExpression' &&
    memberPropName(node) === 'constructor'
  ) {
    return functionProtoCtorName(
      unwrapExpr(node.object as AstNode),
      sourceCode,
      bindings,
    )
  }
  const reflectGet = reflectGetArgs(node, sourceCode)
  if (reflectGet) {
    const [target, prop] = reflectGet
    if (prop === 'constructor') {
      return functionProtoCtorName(target, sourceCode, bindings)
    }
    if (FUNCTION_CTORS.has(prop) && isGlobalReceiver(target, sourceCode)) {
      return prop
    }
  }
  return undefined
}

function recordFunctionProtoPattern(
  target: AstNode,
  ctorName: string,
  bindings: FunctionBindings,
  sourceCode: RuleContext['sourceCode'],
): void {
  const variable = resolveBindingVariable(target, sourceCode)
  if (variable) {
    bindings.protos.set(variable, ctorName)
    return
  }
  if (target.type !== 'ObjectPattern') {
    return
  }
  const props = target.properties as readonly AstNode[]
  for (let i = 0, { length } = props; i < length; i += 1) {
    const prop = props[i]!
    if (prop.type === 'Property' && propertyKeyName(prop) === 'constructor') {
      const ctorVar = resolveBindingVariable(prop.value as AstNode, sourceCode)
      if (ctorVar) {
        bindings.ctors.set(ctorVar, ctorName)
      }
    }
  }
}

function recordFunctionCtorPattern(
  target: AstNode,
  ctorName: string,
  bindings: FunctionBindings,
  sourceCode: RuleContext['sourceCode'],
): void {
  const variable = resolveBindingVariable(target, sourceCode)
  if (variable) {
    bindings.ctors.set(variable, ctorName)
    return
  }
  if (target.type !== 'ObjectPattern') {
    return
  }
  const props = target.properties as readonly AstNode[]
  for (let i = 0, { length } = props; i < length; i += 1) {
    const prop = props[i]!
    if (prop.type !== 'Property') {
      continue
    }
    const key = propertyKeyName(prop)
    if (key === 'constructor') {
      const ctorVar = resolveBindingVariable(prop.value as AstNode, sourceCode)
      if (ctorVar) {
        bindings.ctors.set(ctorVar, 'Function')
      }
    } else if (key === 'prototype') {
      recordFunctionProtoPattern(
        prop.value as AstNode,
        ctorName,
        bindings,
        sourceCode,
      )
    }
  }
}

function isVmReceiver(
  node: AstNode,
  vmNamespaces: ReadonlySet<string>,
  sourceCode: RuleContext['sourceCode'],
): boolean {
  const cur = unwrapExpr(node)
  const id = identifierName(cur)
  if (!id) {
    return false
  }
  return (
    vmNamespaces.has(id) || (id === 'vm' && isGlobalIdentifier(cur, sourceCode))
  )
}

function vmTargetName(
  node: AstNode,
  targets: ReadonlySet<string>,
  vmNamespaces: ReadonlySet<string>,
  sourceCode: RuleContext['sourceCode'],
): string | undefined {
  const id = identifierName(node)
  if (id) {
    return targets.has(id) ? id : undefined
  }
  if (node.type === 'MemberExpression') {
    const prop = memberPropName(node)
    return prop &&
      targets.has(prop) &&
      isVmReceiver(node.object as AstNode, vmNamespaces, sourceCode)
      ? prop
      : undefined
  }
  return undefined
}

function isVmScriptCallee(
  callee: AstNode,
  vmNamespaces: ReadonlySet<string>,
  vmScriptNames: ReadonlySet<string>,
  sourceCode: RuleContext['sourceCode'],
): boolean {
  const id = identifierName(callee)
  if (id) {
    return vmScriptNames.has(id)
  }
  return (
    callee.type === 'MemberExpression' &&
    memberPropName(callee) === 'Script' &&
    isVmReceiver(callee.object as AstNode, vmNamespaces, sourceCode)
  )
}

function firstStringArg(node: AstNode): string | undefined {
  const args = node.arguments as readonly AstNode[]
  return staticStringValue(args[0])
}

function isVmLoaderExpr(node: AstNode): boolean {
  const inner =
    node.type === 'AwaitExpression'
      ? unwrapExpr(node.argument as AstNode)
      : node
  if (inner.type === 'ImportExpression') {
    const source = staticStringValue(inner.source as AstNode)
    return source !== undefined && VM_SPECIFIERS.has(source)
  }
  if (inner.type === 'CallExpression') {
    const name = unscopedName(unwrapExpr(inner.callee as AstNode))
    if (name === 'require' || name === 'getBuiltinModule') {
      const spec = firstStringArg(inner)
      return spec !== undefined && VM_SPECIFIERS.has(spec)
    }
  }
  return false
}

function recordVmPattern(
  id: AstNode,
  vmNamespaces: Set<string>,
  vmScriptNames: Set<string>,
): void {
  const name = identifierName(id)
  if (name) {
    vmNamespaces.add(name)
    return
  }
  if (id.type === 'ObjectPattern') {
    const props = id.properties as readonly AstNode[]
    for (let i = 0, { length } = props; i < length; i += 1) {
      const prop = props[i]!
      if (prop.type === 'Property' && propertyKeyName(prop) === 'Script') {
        const local = bindingIdentifierName(prop.value as AstNode)
        if (local) {
          vmScriptNames.add(local)
        }
      }
    }
  }
}

function isTypeQueryIdentifier(node: AstNode): boolean {
  let cur = node.parent as AstNode
  while (cur.type === 'TSQualifiedName') {
    cur = cur.parent as AstNode
  }
  return cur.type === 'TSTypeQuery'
}

const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow dynamic code generation, realm creation, and node:vm module synthesis (`new Function`, `eval`, `ShadowRealm`, `node:vm`, `_compile`).',
      category: 'Security',
      recommended: true,
    },
    messages: {
      bannedEval:
        'Dynamic `eval()` is forbidden — it breaks AOT compilation and strict CSP.',
      bannedFunction:
        'Dynamic `{{name}}` constructor is forbidden — it breaks AOT compilation and strict CSP.',
      bannedModuleCompile:
        'Dynamic `Module.prototype._compile()` is forbidden — use static imports instead.',
      bannedRealm:
        '`ShadowRealm` is forbidden — dynamic realm creation breaks AOT compilation.',
      bannedVm:
        '`{{name}}` (`node:vm` / dynamic module or context execution) is forbidden — it breaks AOT compilation.',
    },
    schema: [],
  },
  create(context: RuleContext) {
    const { sourceCode } = context
    const hasBypassComment = makeBypassChecker(
      context,
      'pulk/no-dynamic-codegen',
    )
    const functionBindings: FunctionBindings = {
      ctors: new Map(),
      protos: new Map(),
      values: new Map(),
    }
    const vmNamespaces = new Set<string>()
    const vmScriptNames = new Set<string>()

    function reportIfAllowed(
      node: AstNode,
      messageId: string,
      data?: Record<string, string> | undefined,
    ): void {
      if (hasBypassComment(node)) {
        return
      }
      context.report(data ? { node, messageId, data } : { node, messageId })
    }

    function checkGlobalDestructure(node: AstNode, target: AstNode): void {
      if (target.type !== 'ObjectPattern') {
        return
      }
      const props = target.properties as readonly AstNode[]
      for (let i = 0, { length } = props; i < length; i += 1) {
        const prop = props[i]!
        if (prop.type !== 'Property') {
          continue
        }
        const key = propertyKeyName(prop)
        if (key === 'eval') {
          reportIfAllowed(node, 'bannedEval')
        } else if (key && FUNCTION_CTORS.has(key)) {
          recordFunctionCtorPattern(
            prop.value as AstNode,
            key,
            functionBindings,
            sourceCode,
          )
        }
      }
    }

    function trackBinding(
      node: AstNode,
      target: AstNode,
      value: AstNode,
    ): void {
      if (isGlobalReceiver(value, sourceCode)) {
        checkGlobalDestructure(node, target)
        return
      }
      if (
        isVmLoaderExpr(value) ||
        isVmReceiver(value, vmNamespaces, sourceCode)
      ) {
        recordVmPattern(target, vmNamespaces, vmScriptNames)
        return
      }
      if (isVmScriptCallee(value, vmNamespaces, vmScriptNames, sourceCode)) {
        const local = identifierName(target)
        if (local) {
          vmScriptNames.add(local)
        }
        return
      }
      const fnCtor = functionCtorTargetName(value, sourceCode, functionBindings)
      if (fnCtor) {
        recordFunctionCtorPattern(target, fnCtor, functionBindings, sourceCode)
        return
      }
      const fnVal = functionValueCtorName(value, sourceCode, functionBindings)
      if (fnVal) {
        const variable = resolveBindingVariable(target, sourceCode)
        if (variable) {
          functionBindings.values.set(variable, fnVal)
        } else {
          recordFunctionProtoPattern(
            target,
            fnVal,
            functionBindings,
            sourceCode,
          )
        }
        return
      }
      const protoCtor = functionProtoCtorName(
        value,
        sourceCode,
        functionBindings,
      )
      if (protoCtor) {
        recordFunctionProtoPattern(
          target,
          protoCtor,
          functionBindings,
          sourceCode,
        )
      }
    }

    function checkConstructorTarget(
      node: AstNode,
      target: AstNode,
      prefix: string,
    ): boolean {
      const fnName = functionCtorTargetName(
        target,
        sourceCode,
        functionBindings,
      )
      if (fnName) {
        reportIfAllowed(node, 'bannedFunction', { name: `${prefix}${fnName}` })
        return true
      }
      if (globalTargetName(target, REALM_SET, sourceCode)) {
        reportIfAllowed(node, 'bannedRealm')
        return true
      }
      if (isVmScriptCallee(target, vmNamespaces, vmScriptNames, sourceCode)) {
        reportIfAllowed(node, 'bannedVm', { name: 'new Script' })
        return true
      }
      const vmModule = vmTargetName(
        target,
        VM_MODULE_CTORS,
        vmNamespaces,
        sourceCode,
      )
      if (vmModule) {
        reportIfAllowed(node, 'bannedVm', { name: `new ${vmModule}` })
        return true
      }
      return false
    }

    function checkCallApplyBind(node: AstNode, callee: AstNode): boolean {
      if (callee.type !== 'MemberExpression') {
        return false
      }
      const prop = memberPropName(callee)
      if (!prop || !CALL_APPLY_BIND.has(prop)) {
        return false
      }
      const target = unwrapExpr(callee.object as AstNode)
      const fnName = functionCtorTargetName(
        target,
        sourceCode,
        functionBindings,
      )
      if (fnName) {
        reportIfAllowed(node, 'bannedFunction', { name: fnName })
        return true
      }
      return false
    }

    function checkReflectCall(node: AstNode, callee: AstNode): boolean {
      if (callee.type !== 'MemberExpression') {
        return false
      }
      const method = memberPropName(callee)
      if (method !== 'apply' && method !== 'construct') {
        return false
      }
      if (
        !globalTargetName(
          unwrapExpr(callee.object as AstNode),
          REFLECT_SET,
          sourceCode,
          true,
        )
      ) {
        return false
      }
      const args = node.arguments as readonly AstNode[]
      if (args.length === 0) {
        return false
      }
      const target = unwrapExpr(args[0]!)
      if (method === 'construct') {
        return checkConstructorTarget(node, target, '')
      }
      const fnName = functionCtorTargetName(
        target,
        sourceCode,
        functionBindings,
      )
      if (fnName) {
        reportIfAllowed(node, 'bannedFunction', { name: fnName })
        return true
      }
      return false
    }

    function checkGlobalCall(node: AstNode, callee: AstNode): boolean {
      const fnName = functionCtorTargetName(
        callee,
        sourceCode,
        functionBindings,
      )
      if (fnName) {
        reportIfAllowed(node, 'bannedFunction', { name: fnName })
        return true
      }
      if (globalTargetName(callee, REALM_SET, sourceCode)) {
        reportIfAllowed(node, 'bannedRealm')
        return true
      }
      return false
    }

    return {
      'Program:exit'(node: AstNode) {
        const globalScope = sourceCode.getScope(node)
        const evalVar = globalScope.set.get('eval')
        const refs = evalVar ? evalVar.references : globalScope.through
        for (let i = 0, { length } = refs; i < length; i += 1) {
          const id = refs[i]!.identifier as AstNode
          if (id.name === 'eval' && !isTypeQueryIdentifier(id)) {
            reportIfAllowed(id, 'bannedEval')
          }
        }
      },
      AssignmentExpression(node: AstNode) {
        trackBinding(
          node,
          node.left as AstNode,
          unwrapExpr(node.right as AstNode),
        )
      },
      ImportDeclaration(node: AstNode<'ImportDeclaration'>) {
        const source = node.source.value as string
        if (!VM_SPECIFIERS.has(source)) {
          return
        }
        if (
          (node as { importKind?: string | undefined }).importKind === 'type'
        ) {
          return
        }
        const specifiers = node.specifiers as readonly AstNode[]
        let hasValueSpecifier = specifiers.length === 0
        for (let i = 0, { length } = specifiers; i < length; i += 1) {
          const spec = specifiers[i]!
          if (
            (spec as { importKind?: string | undefined }).importKind === 'type'
          ) {
            continue
          }
          hasValueSpecifier = true
          const local = (spec.local as AstNode).name as string
          if (spec.type === 'ImportSpecifier') {
            const imported =
              identifierName(spec.imported as AstNode) ??
              staticStringValue(spec.imported as AstNode)
            if (imported === 'Script') {
              vmScriptNames.add(local)
            }
          } else {
            vmNamespaces.add(local)
          }
        }
        if (hasValueSpecifier) {
          reportIfAllowed(node, 'bannedVm', { name: source })
        }
      },
      ImportExpression(node: AstNode) {
        const source = staticStringValue(node.source as AstNode)
        if (source !== undefined && VM_SPECIFIERS.has(source)) {
          reportIfAllowed(node, 'bannedVm', { name: source })
        }
      },
      MemberExpression(node: AstNode) {
        if (
          memberPropName(node) === 'eval' &&
          isGlobalReceiver(node.object as AstNode, sourceCode)
        ) {
          reportIfAllowed(node, 'bannedEval')
        }
      },
      VariableDeclarator(node: AstNode) {
        if (!node.init) {
          return
        }
        trackBinding(node, node.id as AstNode, unwrapExpr(node.init as AstNode))
      },
      CallExpression(node: AstNode) {
        const callee = unwrapExpr(node.callee as AstNode)
        if (
          checkCallApplyBind(node, callee) ||
          checkReflectCall(node, callee) ||
          checkGlobalCall(node, callee)
        ) {
          return
        }
        const vmModule = vmTargetName(
          callee,
          VM_MODULE_CTORS,
          vmNamespaces,
          sourceCode,
        )
        if (vmModule) {
          reportIfAllowed(node, 'bannedVm', { name: vmModule })
          return
        }
        const name = unscopedName(callee)
        if (!name) {
          return
        }
        if (name === '_compile') {
          reportIfAllowed(node, 'bannedModuleCompile')
          return
        }
        if (VM_DIRECT_METHODS.has(name)) {
          reportIfAllowed(node, 'bannedVm', { name })
          return
        }
        if (name === 'require' || name === 'getBuiltinModule') {
          const spec = firstStringArg(node)
          if (spec && VM_SPECIFIERS.has(spec)) {
            reportIfAllowed(node, 'bannedVm', { name: spec })
          }
        }
      },
      NewExpression(node: AstNode) {
        checkConstructorTarget(node, unwrapExpr(node.callee as AstNode), 'new ')
      },
    }
  },
}

// Oxlint plugin contract requires default-exported rule object.
// oxlint-disable-next-line pulk/no-default-export -- oxlint plugin contract
export default rule
