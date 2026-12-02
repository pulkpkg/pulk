/**
 * @file TSN build-entry registration and workarounds.
 */

import { Parser } from 'acorn'
import { tsPlugin } from '@sveltejs/acorn-typescript'
import { registerRuntimeTypeScriptValidator } from './syntax.mts'
import { registerRuntimeTarget } from './target.mts'

/**
 * Workaround for `typenoon/tsn#41` (TSN lacks `stripTypeScriptTypes` from
 * `node:module`), using Acorn + `@sveltejs/acorn-typescript` as a JS fallback.
 */
export function validateTsnTypeScriptSyntax(source: string): void {
  Parser.extend(tsPlugin()).parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
  })
}

export function registerTsnRuntime(): void {
  registerRuntimeTarget('tsn')
  registerRuntimeTypeScriptValidator(validateTsnTypeScriptSyntax)
}
