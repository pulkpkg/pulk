/**
 * @file Perry build-entry registration using native `stripTypeScriptTypes`.
 */

import { stripTypeScriptTypes } from 'node:module'
import {
  checkJavaScriptSyntax,
  registerRuntimeTypeScriptValidator,
} from './syntax.mts'
import { registerRuntimeTarget } from './target.mts'

export function validatePerryTypeScriptSyntax(source: string): void {
  checkJavaScriptSyntax(stripTypeScriptTypes(source, { mode: 'strip' }))
}

export function registerPerryRuntime(): void {
  registerRuntimeTarget('perry')
  registerRuntimeTypeScriptValidator(validatePerryTypeScriptSyntax)
}
