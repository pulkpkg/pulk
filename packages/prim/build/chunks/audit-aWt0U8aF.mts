import { readFileSync, readdirSync, statSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import process from "node:process";
import { a as isBundlerHelperAssignment, c as isSourceFile, i as buildLineStarts, l as lineColumnAt, n as PARSE_OPTIONS, o as isExportsInteropGlue, r as TS_EXTENSIONS, s as isObjectPrototypeIdiom } from "./support-BYWj-30r.mts";
import { t as isAmbiguousMethod } from "./ambiguous-methods-B7tDSsg3.mts";
import { t as assertStaticDisambiguation } from "./runtime-xqIFVaCY.mts";
import { a as TYPE_NARROWING_STATIC_CALLS, c as guessReceiverType, i as TRACKED_GLOBALS, l as prototypePrimordialName, n as INTENTIONAL_NON_PRIMORDIAL_STATICS, o as UNAMBIGUOUS_PROTOTYPE_METHODS, r as NODE_MODULE_STATIC_METHODS, s as ctorPrimordialName, u as staticPrimordialName } from "./globals-CF0eLMF3.mts";
import { n as walk, r as __exportAll } from "./acorn-parser-DCSA59cx.mts";
// packages/prim/src/audit/visitors.mts
/**
* @file Acorn-walk visitor table for the primordial audit. Built per
*   `auditDirectory` call from a context object that carries the shared
*   per-file state (`currentFile`), the finding recorders, the exported-name
*   set. Split out of `audit.mts` to keep the
*   orchestrator readable and under the file-size cap.
*/
/**
* Build the acorn-walk visitor table.
*/
function buildVisitors({ aiDisambiguate = false, currentFile, exported, record, recordRedeclaration }) {
	assertStaticDisambiguation(aiDisambiguate);
	function resolveCtorName(globalName) {
		const sktName = ctorPrimordialName(globalName);
		if (exported.has(sktName)) return sktName;
		if (exported.has(globalName)) return globalName;
		return sktName;
	}
	function recordReceiverCall(node, object, property) {
		const methodType = UNAMBIGUOUS_PROTOTYPE_METHODS.get(property.name);
		if (methodType) {
			record(currentFile.relPath, node.start, `${object.name}.${property.name}(...)  [method: ${methodType}]`, prototypePrimordialName(methodType, property.name));
			return;
		}
		if (NODE_MODULE_STATIC_METHODS.has(property.name)) return;
		if (isAmbiguousMethod(property.name)) {
			const guess = guessReceiverType(object.name);
			if (guess) {
				record(currentFile.relPath, node.start, `${object.name}.${property.name}(...)  [guessed: ${guess}]`, prototypePrimordialName(guess, property.name));
				return;
			}
			return;
		}
		const guess = guessReceiverType(object.name);
		if (!guess) return;
		record(currentFile.relPath, node.start, `${object.name}.${property.name}(...)  [guessed: ${guess}]`, prototypePrimordialName(guess, property.name));
	}
	return {
		VariableDeclarator(node, ancestors) {
			if (node.id?.type !== "Identifier" || typeof node.id.name !== "string" || !exported.has(node.id.name)) return;
			const init = node.init;
			if (!init) return;
			if (!(init.type === "Identifier" || init.type === "MemberExpression" && !init.computed)) return;
			if (!isTopLevelDeclaration(ancestors)) return;
			let rhs;
			if (init.type === "Identifier") rhs = init.name;
			else rhs = `${init.object?.type === "Identifier" ? init.object.name : "?"}.${init.property?.type === "Identifier" ? init.property.name : "?"}`;
			recordRedeclaration(currentFile.relPath, node.start, node.id.name, `const ${node.id.name} = ${rhs}`);
		},
		NewExpression(node, _ancestors) {
			if (node.callee?.type !== "Identifier" || !TRACKED_GLOBALS.has(node.callee.name)) return;
			record(currentFile.relPath, node.start, `new ${node.callee.name}(...)`, resolveCtorName(node.callee.name));
		},
		CallExpression(node, _ancestors) {
			if (node.callee?.type !== "MemberExpression") return;
			if (isExportsInteropGlue(node)) return;
			const { object, property } = node.callee;
			if (!object || !property || property.type !== "Identifier") return;
			if (object.type === "Identifier" && TRACKED_GLOBALS.has(object.name)) {
				if (INTENTIONAL_NON_PRIMORDIAL_STATICS.has(`${object.name}.${property.name}`)) return;
				if (TYPE_NARROWING_STATIC_CALLS.has(`${object.name}.${property.name}`)) return;
				record(currentFile.relPath, node.start, `${object.name}.${property.name}(...)`, staticPrimordialName(object.name, property.name));
				return;
			}
			if (object.type === "Identifier") recordReceiverCall(node, object, property);
		},
		MemberExpression(node, ancestors) {
			if (node.computed || node.object?.type !== "Identifier" || !TRACKED_GLOBALS.has(node.object.name) || !node.property?.name) return;
			if (isBundlerHelperAssignment(ancestors)) return;
			if (isInteropMemberContext(node, ancestors)) return;
			const propName = node.property.name;
			if (propName[0] !== propName[0].toLowerCase()) return;
			if (INTENTIONAL_NON_PRIMORDIAL_STATICS.has(`${node.object.name}.${propName}`)) return;
			if (TYPE_NARROWING_STATIC_CALLS.has(`${node.object.name}.${propName}`)) return;
			record(currentFile.relPath, node.start, `${node.object.name}.${propName}`, staticPrimordialName(node.object.name, propName));
		}
	};
}
function isInteropMemberContext(node, ancestors) {
	const parent = nearestAncestor(ancestors, node);
	if (parent) {
		if (parent.type === "CallExpression" && parent.callee === node && isExportsInteropGlue(parent)) return true;
		if (isObjectPrototypeIdiom(parent)) return true;
	}
	return false;
}
function isTopLevelDeclaration(ancestors) {
	let topLevel = false;
	for (let i = ancestors.length - 1; i >= 0; i -= 1) {
		const a = ancestors[i];
		if (a.type === "Program") {
			topLevel = true;
			break;
		}
		if (a.type === "ArrowFunctionExpression" || a.type === "FunctionDeclaration" || a.type === "FunctionExpression") return false;
	}
	if (!topLevel) return false;
	return true;
}
/**
* The nearest ancestor that is not `node` itself.
*
* The walk hands ancestors root-first, and whether the array's last entry is
* the node or its parent varies by walker, so identity is checked rather than
* assumed.
*/
function nearestAncestor(ancestors, node) {
	for (let i = ancestors.length - 1; i >= 0; i -= 1) {
		const candidate = ancestors[i];
		if (candidate !== node) return candidate;
	}
}
// packages/prim/src/audit/index.mts
/**
* @file Walk a directory of JavaScript/TypeScript and emit findings: every site
*   where a primordial would apply, or already does. Each finding records:
*
*   - The primordial that maps to the call site (e.g. `ArrayPrototypeMap`).
*   - Whether that primordial is currently exported from pulk-utilities
*     (`covered`) or not yet (`gap`).
*   - File / line / column / source pattern for human inspection.
*/
var audit_exports = /* @__PURE__ */ __exportAll({ auditDirectory: () => auditDirectory });
const defaultEmitWarning = process.emitWarning.bind(process);
process.emitWarning = function emitWarning(...args) {
	const { 0: warning, 1: name } = args;
	const warningStr = typeof warning === "string" ? warning : warning?.message;
	if ((typeof name === "string" ? name : typeof warning === "string" ? void 0 : warning?.name) === "ExperimentalWarning" && warningStr?.includes("stripTypeScriptTypes")) return;
	return defaultEmitWarning(...args);
};
async function auditDirectory({ aiDisambiguate = false, exported, scanDir, skipDirs = [
	"external",
	"node_modules",
	".cache"
], skipFiles = [
	"primordials.js",
	"primordials.mjs",
	"primordials.cjs",
	"primordials.ts",
	"primordials.mts",
	"primordials.cts"
], targetRoot }) {
	assertStaticDisambiguation(aiDisambiguate);
	const findings = [];
	const seen = /* @__PURE__ */ new Set();
	function record(file, offset, pattern, primordial) {
		if (!primordial) return;
		const lineStarts = currentFile.lineStarts;
		const { line, column } = lineColumnAt(lineStarts, offset);
		const dedupKey = `${file}:${line}:${column}:${primordial}`;
		if (seen.has(dedupKey)) return;
		seen.add(dedupKey);
		findings.push({
			primordial,
			pattern,
			file,
			line,
			column,
			kind: exported.has(primordial) ? "covered" : "gap"
		});
	}
	/**
	* Record a `redeclaration` finding — a top-level `const NAME = expr` where
	* `NAME` matches a primordials export and `expr` reaches a built-in (Error,
	* JSON.parse, Array.isArray, etc.). This is the shape consumers fall back to
	* when they don't know they can import from `./primordials`. The codemod
	* (eventually) rewrites these to a single `import { NAME } from
	* './primordials'` line.
	*/
	function recordRedeclaration(file, offset, name, pattern) {
		const lineStarts = currentFile.lineStarts;
		const { line, column } = lineColumnAt(lineStarts, offset);
		findings.push({
			primordial: name,
			pattern,
			file,
			line,
			column,
			kind: "redeclaration"
		});
	}
	const currentFile = {
		relPath: "",
		lineStarts: [0],
		src: ""
	};
	const visitors = buildVisitors({
		currentFile,
		exported,
		record,
		recordRedeclaration
	});
	const parseFailureFiles = [];
	const stripFailureFiles = [];
	function auditFile(absPath, relPath) {
		const ext = path.extname(absPath);
		const rawSrc = readFileSync(absPath, "utf8");
		let src = rawSrc;
		if (TS_EXTENSIONS.has(ext)) try {
			src = stripTypeScriptTypes(rawSrc, { mode: "strip" });
		} catch {
			stripFailureFiles.push(relPath);
			return;
		}
		currentFile.relPath = relPath;
		currentFile.lineStarts = buildLineStarts(src);
		currentFile.src = src;
		try {
			walk(src, visitors, PARSE_OPTIONS);
		} catch {
			parseFailureFiles.push(relPath);
		}
	}
	function attachParseFailureCount(arr) {
		Object.defineProperty(arr, "parseFailures", {
			value: parseFailureFiles.length,
			enumerable: false,
			configurable: false,
			writable: false
		});
		Object.defineProperty(arr, "parseFailureFiles", {
			value: parseFailureFiles.slice(),
			enumerable: false,
			configurable: false,
			writable: false
		});
		Object.defineProperty(arr, "stripFailures", {
			value: stripFailureFiles.length,
			enumerable: false,
			configurable: false,
			writable: false
		});
		Object.defineProperty(arr, "stripFailureFiles", {
			value: stripFailureFiles.slice(),
			enumerable: false,
			configurable: false,
			writable: false
		});
		return arr;
	}
	function* walkDir(dir) {
		for (const entry of readdirSync(dir)) {
			if (skipDirs.includes(entry) || skipFiles.includes(entry)) continue;
			const abs = path.join(dir, entry);
			if (statSync(abs).isDirectory()) yield* walkDir(abs);
			else if (isSourceFile(entry)) yield abs;
		}
	}
	for (const abs of walkDir(scanDir)) auditFile(abs, path.relative(targetRoot, abs));
	return attachParseFailureCount(findings);
}
export { audit_exports as n, auditDirectory as t };
