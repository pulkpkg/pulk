/**
 * @file Runtime TypeScript syntax validation dispatcher. Defaults to Node's
 *   built-in `stripTypeScriptTypes` (loaded dynamically so TSN's static import
 *   check never sees `node:module`'s `stripTypeScriptTypes`). Native build
 *   entries register their own validator via
 *   `registerRuntimeTypeScriptValidator`.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

export type TypeScriptSyntaxValidator = (source: string) => void

let activeValidator: TypeScriptSyntaxValidator | undefined

export function registerRuntimeTypeScriptValidator(
  validator: TypeScriptSyntaxValidator | undefined,
): void {
  activeValidator = validator
}

export function checkJavaScriptSyntax(source: string): void {
  const checked = spawnSync('node', ['--check', '--input-type=module'], {
    input: source,
    encoding: 'utf8',
  })
  if (checked.status !== 0) {
    throw new Error(checked.stderr.trim() || 'Syntax check failed')
  }
}

export function validateRuntimeTypeScriptSyntax(source: string): void {
  if (activeValidator) {
    activeValidator(source)
    return
  }
  const mod = process.getBuiltinModule?.('node:module') as
    | {
        stripTypeScriptTypes?: (
          code: string,
          options?: { mode?: 'strip' | 'transform' },
        ) => string
      }
    | undefined
  const strip = mod?.stripTypeScriptTypes
  if (typeof strip !== 'function') {
    throw new Error(
      'Missing stripTypeScriptTypes from node:module for this runtime',
    )
  }
  checkJavaScriptSyntax(strip(source, { mode: 'strip' }))
}
