/**
 * @file Typed accessor for `@8h/wasm`, the WASM ESTree parser and walker prim
 *   uses. In the Pulk source checkout, `parse` and `walk` load `@8h/wasm` via
 *   `createRequire`. In the standalone consumer bundle, they load a generated
 *   `acorn-parser.cjs` sibling (which embeds the WASM binary) so there is no
 *   runtime package-install requirement.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The package name, used when running from source in the repo.
export const ACORN_PARSER_PACKAGE = '@8h/wasm'

// What the Prim bundle build copies beside its standalone output.
export const ACORN_PARSER_SIBLING_FILE = 'acorn-parser.cjs'

/**
 * Parser options, e.g. `{ ecmaVersion: 'latest', sourceType: 'module' }`. The
 * parser accepts more keys than any one caller sets, so this stays open.
 */
export type AcornParserOptions = Readonly<Record<string, unknown>>

/**
 * Visitor table the walk dispatches on, keyed by AST node type. Node shapes
 * differ per caller, so each caller types its own visitor parameters.
 */
export type AcornParserVisitors = Readonly<Record<string, unknown>>

/**
 * The parser members prim uses.
 */
export interface AcornParser {
  parse: (source: string, options: AcornParserOptions) => unknown
  walk: (
    source: string,
    visitors: AcornParserVisitors,
    options: AcornParserOptions,
  ) => void
}

interface WasmParserModule {
  wasmParse: (
    source: string,
    options?: Record<string, unknown> | undefined,
  ) => unknown
  walk: (
    source: string,
    visitors: Record<string, unknown>,
    options?: Record<string, unknown> | undefined,
  ) => void
}

/**
 * What to require the parser from, given the URL of the module doing the
 * requiring.
 *
 * The Pulk source checkout resolves `@8h/wasm`. The standalone consumer bundle
 * resolves a generated parser sibling, so it has no runtime package-install
 * requirement.
 */
export function acornParserSpecifier(moduleUrl: string): string {
  const directory = path.dirname(fileURLToPath(moduleUrl))
  for (const candidate of [
    path.join(directory, ACORN_PARSER_SIBLING_FILE),
    path.join(path.dirname(directory), ACORN_PARSER_SIBLING_FILE),
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return ACORN_PARSER_PACKAGE
}

const require = createRequire(import.meta.url)
const wasmParser = require(
  acornParserSpecifier(import.meta.url),
) as WasmParserModule

function toWasmOptions(options: AcornParserOptions): Record<string, unknown> {
  return {
    ecmaVersion: options.ecmaVersion ?? 'latest',
    locations: Boolean(options.locations),
    ranges: Boolean(options.ranges),
    sourceType: options.sourceType ?? 'module',
    jsx: options.jsx === true,
    typescript: options.typescript !== false,
  }
}

export function parse(source: string, options: AcornParserOptions): unknown {
  return wasmParser.wasmParse(source, toWasmOptions(options))
}

export function walk(
  source: string,
  visitors: AcornParserVisitors,
  options: AcornParserOptions,
): void {
  wasmParser.walk(
    source,
    visitors as Record<string, unknown>,
    toWasmOptions(options),
  )
}
