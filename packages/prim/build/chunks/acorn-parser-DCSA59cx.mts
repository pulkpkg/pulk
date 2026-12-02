import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
// \0rolldown/runtime.js
var __defProp = Object.defineProperty;
var __exportAll = (all, flags) => {
	let target = Object.setPrototypeOf({}, null);
	for (var name in all) __defProp(target, name, {
		get: all[name],
		enumerable: true
	});
	if (!(flags & 1)) __defProp(target, Symbol.toStringTag, { value: "Module" });
	return flags & 2 ? target : Object.preventExtensions(target);
};
// packages/prim/src/acorn-parser.mts
/**
* @file Typed accessor for `@8h/wasm`, the WASM ESTree parser and walker prim
*   uses. In the Pulk source checkout, `parse` and `walk` load `@8h/wasm` via
*   `createRequire`. In the standalone consumer bundle, they load a generated
*   `acorn-parser.cjs` sibling (which embeds the WASM binary) so there is no
*   runtime package-install requirement.
*/
const ACORN_PARSER_PACKAGE = "@8h/wasm";
const ACORN_PARSER_SIBLING_FILE = "acorn-parser.cjs";
/**
* What to require the parser from, given the URL of the module doing the
* requiring.
*
* The Pulk source checkout resolves `@8h/wasm`. The standalone consumer bundle
* resolves a generated parser sibling, so it has no runtime package-install
* requirement.
*/
function acornParserSpecifier(moduleUrl) {
	const directory = path.dirname(fileURLToPath(moduleUrl));
	for (const candidate of [path.join(directory, ACORN_PARSER_SIBLING_FILE), path.join(path.dirname(directory), ACORN_PARSER_SIBLING_FILE)]) if (existsSync(candidate)) return candidate;
	return ACORN_PARSER_PACKAGE;
}
const wasmParser = createRequire(import.meta.url)(acornParserSpecifier(import.meta.url));
function toWasmOptions(options) {
	return {
		ecmaVersion: options.ecmaVersion ?? "latest",
		locations: Boolean(options.locations),
		ranges: Boolean(options.ranges),
		sourceType: options.sourceType ?? "module",
		jsx: options.jsx === true,
		typescript: options.typescript !== false
	};
}
function parse(source, options) {
	return wasmParser.wasmParse(source, toWasmOptions(options));
}
function walk(source, visitors, options) {
	wasmParser.walk(source, visitors, toWasmOptions(options));
}
export { walk as n, __exportAll as r, parse as t };
