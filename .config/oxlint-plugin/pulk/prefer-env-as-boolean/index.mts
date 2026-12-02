/*
 * @file Per CLAUDE.md "Environment — boolean coercion": every `PULK_*` env
 *   getter (e.g. `getPulkDebug()`) returns `string | undefined`. Truthy
 *   coercion via `!!`, `Boolean(...)`, or `=== 'true'` / `== '1'` is wrong — CI
 *   commonly exports `PULK_DEBUG=0` (the string `'0'`) to mean OFF, but
 *   `!!'0'` is `true`. Use `envAsBoolean(v)` from
 *   `.pulk/scripts/paths/runtime.mts` which treats only `1` / `true` /
 *   `yes` (case-insensitive) as true. Detects:
 *
 *   - `!!getPulk<X>()`
 *   - `Boolean(getPulk<X>())`
 *   - `getPulk<X>() === 'true'` / `=== '1'` / `== 'true'` / `== '1'` …where
 *     `getPulk<X>` is any identifier whose name starts with `getPulk` and
 *     follows the `getPulk<Pascal>` convention used by
 *     the Pulk environment API. Name-pattern-based; doesn't follow types.
 *     False-positive rate is low because the pulk doesn't name local getters
 *     `getPulk*`. Autofix: rewrites to `envAsBoolean(<call>)` and adds the
 *     import when missing. Allowed (skip):
 *   - `getDebug()` and other non-`getPulk*` getters — those may legitimately
 *     consume the string value (e.g. the `debug` package's `'socket:*'`
 *     namespace).
 */

import {
  appendImportFixes,
  summarizeImportTarget,
  pulkSourceSpecifier,
} from '../../shared/inject-import.mts'

import type { AstNode, RuleContext, RuleFixer } from '../../lib/rule/types.mts'

const TRUTHY_LITERALS = new Set(['1', 'true', 'yes'])

function isPulkGetterCall(node: AstNode): boolean {
  if (node.type !== 'CallExpression') {
    return false
  }
  const callee = (node as { callee?: AstNode | undefined }).callee
  if (!callee || callee.type !== 'Identifier') {
    return false
  }
  const name = (callee as { name?: string | undefined }).name
  if (!name) {
    return false
  }
  return /^getPulk[A-Z]/.test(name)
}

function isTruthyStringLiteral(node: AstNode): boolean {
  if (node.type !== 'Literal') {
    return false
  }
  const v = (node as { value?: unknown | undefined }).value
  return typeof v === 'string' && TRUTHY_LITERALS.has(v)
}

const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Use envAsBoolean from .pulk/scripts/paths/runtime.mts for PULK_* environment coercion. Truthy coercion misclassifies the string "0" as true.',
      category: 'Possible Errors',
      recommended: true,
    },
    fixable: 'code',
    messages: {
      coerce:
        '`{{shape}}` misclassifies "0"/"false" as truthy; use `envAsBoolean({{inner}})`.',
    },
    schema: [],
  },

  create(context: RuleContext) {
    const sourceCode = context.getSourceCode
      ? context.getSourceCode()
      : context.sourceCode
    const module = pulkSourceSpecifier(
      context.filename ?? context.getFilename?.() ?? '',
      '.pulk/scripts/paths/runtime.mts',
    )

    let summary: ReturnType<typeof summarizeImportTarget> | undefined

    function ensureSummary() {
      if (!summary) {
        // localName so a file with its own `envAsBoolean` binding is detected.
        summary = summarizeImportTarget(
          sourceCode.ast,
          'envAsBoolean',
          'envAsBoolean',
          module,
        )
      }
      return summary
    }

    function reportAndFix(
      node: AstNode,
      shape: string,
      innerExpr: AstNode,
    ): void {
      const innerText = sourceCode.getText(innerExpr)
      const s = ensureSummary()
      // A local `envAsBoolean` binding means the rewrite would resolve to it,
      // not the lib, and the import would collide — report without a fix.
      if (s.hasLocal) {
        context.report({
          node,
          messageId: 'coerce',
          data: { shape, inner: innerText },
        })
        return
      }
      context.report({
        node,
        messageId: 'coerce',
        data: { shape, inner: innerText },
        fix(fixer: RuleFixer) {
          return [
            fixer.replaceText(node, `envAsBoolean(${innerText})`),
            ...appendImportFixes(
              s,
              fixer,
              `import { envAsBoolean } from '${module}'`,
              undefined,
            ),
          ]
        },
      })
    }

    return {
      UnaryExpression(node: AstNode<'UnaryExpression'>) {
        if ((node as { operator?: string | undefined }).operator !== '!') {
          return
        }
        const arg = (node as { argument?: AstNode | undefined }).argument
        if (
          !arg ||
          arg.type !== 'UnaryExpression' ||
          (arg as { operator?: string | undefined }).operator !== '!'
        ) {
          return
        }
        const inner = (arg as { argument?: AstNode | undefined }).argument
        if (!inner || !isPulkGetterCall(inner)) {
          return
        }
        reportAndFix(node, '!!getPulkX()', inner)
      },

      CallExpression(node: AstNode<'CallExpression'>) {
        const callee = (node as { callee?: AstNode | undefined }).callee
        if (
          !callee ||
          callee.type !== 'Identifier' ||
          (callee as { name?: string | undefined }).name !== 'Boolean'
        ) {
          return
        }
        const args =
          (node as { arguments?: AstNode[] | undefined }).arguments ?? []
        if (args.length !== 1) {
          return
        }
        const arg = args[0]!
        if (!isPulkGetterCall(arg)) {
          return
        }
        reportAndFix(node, 'Boolean(getPulkX())', arg)
      },

      BinaryExpression(node: AstNode<'BinaryExpression'>) {
        const op = (node as { operator?: string | undefined }).operator
        if (op !== '==' && op !== '===') {
          return
        }
        const left = (node as { left?: AstNode | undefined }).left
        const right = (node as { right?: AstNode | undefined }).right
        if (!left || !right) {
          return
        }
        if (isPulkGetterCall(left) && isTruthyStringLiteral(right)) {
          reportAndFix(node, `getPulkX() ${op} '<literal>'`, left)
          return
        }
        if (isPulkGetterCall(right) && isTruthyStringLiteral(left)) {
          reportAndFix(node, `'<literal>' ${op} getPulkX()`, right)
        }
      },
    }
  },
}

// Oxlint plugin contract requires default-exported rule object.
// oxlint-disable-next-line pulk/no-default-export -- oxlint plugin contract
export default rule
