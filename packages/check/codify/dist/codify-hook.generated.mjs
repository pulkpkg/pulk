//# allFunctionsCalledOnLoad
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process$1 from "node:process";
import { domainToASCII, fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";

function findRepoRoot(startDir) {
	let dir = startDir;
	let nearestPackageRoot;
	while (true) {
		if (existsSync(path.join(dir, ".git"))) return dir;
		if (!nearestPackageRoot && existsSync(path.join(dir, "package.json"))) nearestPackageRoot = dir;
		const parent = path.dirname(dir);
		if (parent === dir) return nearestPackageRoot ?? process$1.cwd();
		dir = parent;
	}
}
const REPO_ROOT = findRepoRoot(path.dirname(fileURLToPath(import.meta.url)));
function isMainModule(importMetaUrl, entryPath = process$1.argv[1], allowBundled = false) {
	if (!entryPath) return false;
	if (!allowBundled && (importMetaUrl.endsWith(".generated.mjs") || importMetaUrl.endsWith(".generated.cjs"))) return false;
	try {
		return realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(entryPath);
	} catch {
		return false;
	}
}
function runMain(main, meta) {
	const args = process$1.argv.slice(2);
	if (meta && args.includes("--describe")) {
		if (args.includes("--json")) console.log(JSON.stringify({
			describe: meta.describe,
			help: meta.help,
			...meta.json !== void 0 ? { json: meta.json } : {},
			...meta.mutates !== void 0 ? { mutates: meta.mutates } : {},
			...meta.intents ? { intents: meta.intents } : {},
			...meta.replaces ? { replaces: meta.replaces } : {},
			...meta.recipes ? { recipes: meta.recipes } : {}
		}));
		else console.log(meta.describe);
		return;
	}
	if (meta && (args.includes("--help") || args.includes("-h"))) {
		console.log(`${meta.describe}\n\n${meta.help}`);
		return;
	}
	Promise.resolve().then(() => main(args)).then((outcome) => {
		if (typeof outcome === "number") process$1.exitCode = outcome;
		if (args.includes("--json") && meta?.json === "result") console.log(JSON.stringify({
			ok: (process$1.exitCode ?? 0) === 0,
			exitCode: process$1.exitCode ?? 0
		}));
	}).catch((error) => {
		const message = error instanceof Error ? error.message : String(error);
		console.error(message);
		process$1.exitCode = 1;
		if (args.includes("--json") && meta?.json === "result") console.log(JSON.stringify({
			ok: false,
			exitCode: 1,
			error: message
		}));
	});
}

const DEFAULT_SKIP_DIRS = /* @__PURE__ */ new Set([
	".cache",
	".git",
	".repo-map",
	".venv",
	"build",
	"coverage",
	"dist",
	"node_modules",
	"target",
	"upstream"
]);
const DEFAULT_SKIP_REL_DIRS = /* @__PURE__ */ new Set(["docs/audit"]);
const activeRepoIndexes = /* @__PURE__ */ new Map();
function toPosix(filePath) {
	return filePath.replaceAll(path.sep, "/");
}
function isGeneratedFilename(filePath) {
	const base = path.posix.basename(toPosix(filePath));
	return /\.generated\.[^/]+$/u.test(base) && !/\.test\.[^/]+$/u.test(base) && !/\.d\.mts$/u.test(base);
}
function readFlagValue(args, flag) {
	const index = args.indexOf(flag);
	if (index !== -1 && args[index + 1]) return args[index + 1];
	const prefix = `${flag}=`;
	const inline = args.find((arg) => arg.startsWith(prefix));
	return inline ? inline.slice(prefix.length) : void 0;
}
function getActiveRepoFileIndex(rootDir) {
	return activeRepoIndexes.get(path.resolve(rootDir));
}
function hasRepoFile(rootDir, relPath) {
	const index = getActiveRepoFileIndex(rootDir);
	return index ? index.fileSet.has(relPath) : existsSync(path.resolve(rootDir, relPath));
}
function readTextCached(rootDir, relFile) {
	const index = getActiveRepoFileIndex(rootDir);
	if (index) {
		const cached = index.textCache.get(relFile);
		if (cached !== void 0) return cached;
		const text = readFileSync(path.resolve(rootDir, relFile), "utf8");
		index.textCache.set(relFile, text);
		return text;
	}
	return readFileSync(path.resolve(rootDir, relFile), "utf8");
}
function normalizeRelDir(rootDir, startDir) {
	const rel = toPosix(path.relative(path.resolve(rootDir), path.resolve(startDir)));
	if (rel === "" || rel === ".") return "";
	if (rel.startsWith("..")) return;
	return rel;
}
function collectFromIndex(index, relStart, predicate, out, recursive) {
	if (!recursive) {
		for (const item of index.dirChildren.get(relStart) ?? []) if (predicate(item.base)) out.push(item.rel);
		return;
	}
	if (!relStart) {
		for (const [base, paths] of index.byBase) if (predicate(base)) out.push(...paths);
		return;
	}
	const slashIdx = relStart.indexOf("/");
	if (slashIdx === -1) {
		for (const item of index.byTopDir.get(relStart) ?? []) if (predicate(item.base)) out.push(item.rel);
		return;
	}
	const secondSlash = relStart.indexOf("/", slashIdx + 1);
	if (secondSlash === -1) {
		for (const item of index.bySubDir.get(relStart) ?? []) if (predicate(item.base)) out.push(item.rel);
		return;
	}
	const bucket = index.bySubDir.get(relStart.slice(0, secondSlash));
	if (!bucket) return;
	const prefix = `${relStart}/`;
	for (const item of bucket) if (item.rel.startsWith(prefix) && predicate(item.base)) out.push(item.rel);
}
function collectFiles(rootDir, startDir, predicate, out, recursive = true, skipDirs = DEFAULT_SKIP_DIRS) {
	if (skipDirs === DEFAULT_SKIP_DIRS) {
		const index = getActiveRepoFileIndex(rootDir);
		if (index) {
			const relStart = normalizeRelDir(rootDir, startDir);
			if (relStart !== void 0) {
				collectFromIndex(index, relStart, predicate, out, recursive);
				return;
			}
		}
	}
	if (!existsSync(startDir)) return;
	for (const entry of readdirSync(startDir, { withFileTypes: true })) {
		if (skipDirs.has(entry.name)) continue;
		const fullPath = path.join(startDir, entry.name);
		const rel = toPosix(path.relative(rootDir, fullPath));
		if (entry.isDirectory()) {
			if (recursive && !DEFAULT_SKIP_REL_DIRS.has(rel)) collectFiles(rootDir, fullPath, predicate, out, true, skipDirs);
		} else if (entry.isFile() && predicate(entry.name)) out.push(rel);
	}
}

const GIT_GREP_THREADS = String(Math.max(1, Math.min(8, availableParallelism())));
function parseGitIndexBinary(buf, skipOids = false) {
	if (buf.length < 12 || buf.subarray(0, 4).toString("ascii") !== "DIRC") return;
	const version = buf.readUInt32BE(4);
	if (version !== 2 && version !== 3) return;
	const count = buf.readUInt32BE(8);
	let offset = 12;
	const trackedFiles = [];
	const trackedSet = /* @__PURE__ */ new Set();
	const blobOids = /* @__PURE__ */ new Map();
	const upstreamGitlinks = [];
	for (let i = 0; i < count; i += 1) {
		if (offset + 62 > buf.length) return;
		const entryStart = offset;
		const mode = buf.readUInt32BE(offset + 24);
		const oidOff = offset + 40;
		const flags = buf.readUInt16BE(offset + 60);
		offset += 62;
		if (version === 3 && (flags & 16384) !== 0) {
			if (offset + 2 > buf.length) return;
			offset += 2;
		}
		const nul = buf.indexOf(0, offset);
		if (nul < 0) return;
		const rel = buf.toString("utf8", offset, nul);
		offset = nul + 1;
		offset += 8 - (offset - entryStart & 7) & 7;
		if (rel && !trackedSet.has(rel)) {
			trackedFiles.push(rel);
			trackedSet.add(rel);
			if (!skipOids) blobOids.set(rel, buf.toString("hex", oidOff, oidOff + 20));
			if (mode === 57344 && rel.charCodeAt(0) === 117 && rel.startsWith("upstream/")) upstreamGitlinks.push(rel);
		}
	}
	return {
		trackedFiles,
		trackedSet,
		blobOids,
		upstreamGitlinks: upstreamGitlinks.toSorted()
	};
}
function tryReadGitIndexBinary(rootDir) {
	const gitPath = path.join(rootDir, ".git");
	if (!existsSync(gitPath)) return;
	try {
		if (!statSync(gitPath).isDirectory()) return;
		const indexPath = path.join(gitPath, "index");
		if (!existsSync(indexPath)) return;
		return parseGitIndexBinary(readFileSync(indexPath));
	} catch {
		return;
	}
}
function parseGitStageOutput(stdout) {
	const trackedFiles = [];
	const trackedSet = /* @__PURE__ */ new Set();
	const blobOids = /* @__PURE__ */ new Map();
	const upstreamGitlinks = [];
	for (const line of stdout.split("\n")) {
		const tabIndex = line.indexOf("	");
		if (tabIndex < 0) continue;
		const rel = toPosix(line.slice(tabIndex + 1).trim());
		if (!rel) continue;
		const meta = line.slice(0, tabIndex).split(" ");
		const mode = meta[0] ?? "";
		const oid = meta[1] ?? "";
		if (!trackedSet.has(rel)) {
			trackedFiles.push(rel);
			trackedSet.add(rel);
			if (oid) blobOids.set(rel, oid);
			if (mode === "160000" && rel.startsWith("upstream/")) upstreamGitlinks.push(rel);
		}
	}
	return {
		trackedFiles,
		trackedSet,
		blobOids,
		upstreamGitlinks: upstreamGitlinks.toSorted()
	};
}
function parseLineSet(stdout) {
	const matches = /* @__PURE__ */ new Set();
	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed) matches.add(toPosix(trimmed));
	}
	return matches;
}
function loadGitSnapshot(rootDir) {
	const index = getActiveRepoFileIndex(rootDir);
	if (index && index.gitSnapshot !== void 0) return index.gitSnapshot ?? void 0;
	const binary = tryReadGitIndexBinary(rootDir);
	if (binary) {
		if (index) index.gitSnapshot = binary;
		return binary;
	}
	if (!existsSync(path.join(rootDir, ".git"))) {
		if (index) index.gitSnapshot = null;
		return;
	}
	const res = spawnSync("git", ["ls-files", "--stage"], {
		cwd: rootDir,
		encoding: "utf8",
		maxBuffer: 67108864
	});
	if (res.status !== 0 || typeof res.stdout !== "string") {
		if (index) index.gitSnapshot = null;
		return;
	}
	const snapshot = parseGitStageOutput(res.stdout);
	if (index) index.gitSnapshot = snapshot;
	return snapshot;
}
function getGitBlobOids(rootDir) {
	return loadGitSnapshot(rootDir)?.blobOids;
}
function getGitDirtyFiles(rootDir) {
	const index = getActiveRepoFileIndex(rootDir);
	if (index && index.dirtyFiles !== void 0) return index.dirtyFiles ?? void 0;
	if (!existsSync(path.join(rootDir, ".git"))) {
		if (index) index.dirtyFiles = null;
		return;
	}
	const res = spawnSync("git", ["diff-files", "--name-only"], {
		cwd: rootDir,
		encoding: "utf8",
		maxBuffer: 16777216
	});
	if (res.status !== 0 || typeof res.stdout !== "string") {
		if (index) index.dirtyFiles = null;
		return;
	}
	const dirty = parseLineSet(res.stdout);
	if (index) index.dirtyFiles = dirty;
	return dirty;
}

const CLEAN_BLOB_CACHE_REL = ".cache/codify/clean-blobs.json";
const CLEAN_BLOB_CACHE_VERSION = 1;
const SCRIPT_CATALOG_CACHE_REL = ".cache/codify/script-catalog.json";
const SCRIPT_CATALOG_CACHE_VERSION = 17;
function isCleanBlobCacheDisabled() {
	const raw = process.env.PULK_NO_CACHE;
	return raw === "1" || raw === "true";
}
const STALE_BLOB_SCOPE_RE = /^source-invariants-v(?:[1-9]|1\d|2[01])$/u;
function parseCleanBlobCacheText(raw) {
	const scopes = /* @__PURE__ */ new Map();
	let dirty = false;
	try {
		const parsed = JSON.parse(raw);
		if (parsed.version !== 1 || !parsed.scopes || typeof parsed.scopes !== "object") return {
			scopes,
			dirty
		};
		for (const [scope, list] of Object.entries(parsed.scopes)) {
			if (STALE_BLOB_SCOPE_RE.test(scope)) {
				dirty = true;
				continue;
			}
			if (!Array.isArray(list)) continue;
			const set = /* @__PURE__ */ new Set();
			for (let i = 0, { length } = list; i < length; i += 1) {
				const item = list[i];
				if (typeof item === "string") set.add(item);
			}
			scopes.set(scope, set);
		}
	} catch {}
	return {
		scopes,
		dirty
	};
}
function loadCacheFileSync(rootDir, relPath, empty, parse) {
	if (isCleanBlobCacheDisabled()) return empty();
	const abs = path.resolve(rootDir, relPath);
	return existsSync(abs) ? parse(readFileSync(abs, "utf8")) : empty();
}
function emptyBlobCache() {
	return {
		scopes: /* @__PURE__ */ new Map(),
		dirty: false
	};
}
const emptyCatalogCache = () => ({
	entries: /* @__PURE__ */ new Map(),
	dirty: false
});
const loadCleanBlobCache = (rootDir) => loadCacheFileSync(rootDir, CLEAN_BLOB_CACHE_REL, emptyBlobCache, parseCleanBlobCacheText);
function writeCacheJson(rootDir, relPath, payload) {
	const abs = path.resolve(rootDir, relPath);
	mkdirSync(path.dirname(abs), { recursive: true });
	writeFileSync(abs, JSON.stringify(payload), "utf8");
}
function saveCleanBlobCache(rootDir, state, force = false) {
	if (!state.dirty || isCleanBlobCacheDisabled() || state.deferSave && !force) return;
	const serialized = {};
	for (const [scope, oids] of state.scopes) serialized[scope] = [...oids].toSorted();
	writeCacheJson(rootDir, CLEAN_BLOB_CACHE_REL, {
		version: 1,
		scopes: serialized
	});
	state.dirty = false;
}
function getOrLoadCleanBlobCache(rootDir, index) {
	if (!index || isCleanBlobCacheDisabled()) return;
	if (!index.cleanBlobs) index.cleanBlobs = loadCleanBlobCache(rootDir);
	return index.cleanBlobs;
}
function toStringArray(value) {
	return Array.isArray(value) ? value.filter((x) => typeof x === "string") : void 0;
}
function parseCachedRecipes(value) {
	if (!Array.isArray(value)) return;
	const out = [];
	for (const item of value) {
		const r = item && typeof item === "object" ? item : null;
		const args = r ? toStringArray(r.args) : void 0;
		if (r && typeof r.intent === "string" && args) out.push({
			intent: r.intent,
			args,
			...typeof r.mutates === "boolean" ? { mutates: r.mutates } : {},
			...typeof r.describe === "string" ? { describe: r.describe } : {}
		});
	}
	return out.length > 0 ? out : void 0;
}
function parseCachedScriptRecord(rawRec) {
	if (!rawRec || typeof rawRec !== "object") return;
	const rec = rawRec;
	if (typeof rec.isCli !== "boolean" || typeof rec.describe !== "string" || !Array.isArray(rec.exports)) return;
	const intents = toStringArray(rec.intents);
	const replaces = toStringArray(rec.replaces);
	const recipes = parseCachedRecipes(rec.recipes);
	return {
		isCli: rec.isCli,
		describe: rec.describe,
		...typeof rec.help === "string" ? { help: rec.help } : {},
		...typeof rec.heavyJob === "string" ? { heavyJob: rec.heavyJob } : {},
		...typeof rec.json === "boolean" || typeof rec.json === "string" ? { json: rec.json } : {},
		...typeof rec.mutates === "boolean" ? { mutates: rec.mutates } : {},
		...intents ? { intents } : {},
		...replaces ? { replaces } : {},
		...recipes ? { recipes } : {},
		exports: rec.exports.filter((x) => typeof x === "string")
	};
}
function parseScriptCatalogCacheText(raw) {
	const entries = /* @__PURE__ */ new Map();
	try {
		const parsed = JSON.parse(raw);
		if (parsed.version !== 17 || !parsed.entries || typeof parsed.entries !== "object") return {
			entries,
			dirty: false
		};
		for (const [oid, rawRec] of Object.entries(parsed.entries)) {
			const record = parseCachedScriptRecord(rawRec);
			if (record) entries.set(oid, record);
		}
	} catch {}
	return {
		entries,
		dirty: false
	};
}
const loadScriptCatalogCache = (rootDir) => loadCacheFileSync(rootDir, SCRIPT_CATALOG_CACHE_REL, emptyCatalogCache, parseScriptCatalogCacheText);
function openCleanBlobScope(rootDir, index, scope) {
	const blobCache = getOrLoadCleanBlobCache(rootDir, index);
	if (!blobCache || !index) return;
	const blobOids = index.gitSnapshot?.blobOids;
	if (!blobOids) return;
	const dirtyFiles = index.dirtyFiles ?? getGitDirtyFiles(rootDir);
	if (!dirtyFiles) return;
	let scopeSet = blobCache.scopes.get(scope);
	return {
		isClean(relFile) {
			if (!scopeSet || dirtyFiles.has(relFile)) return false;
			const oid = blobOids.get(relFile);
			return oid !== void 0 && scopeSet.has(oid);
		},
		markClean(relFile) {
			if (dirtyFiles.has(relFile)) return;
			const oid = blobOids.get(relFile);
			if (!oid) return;
			if (!scopeSet) {
				scopeSet = /* @__PURE__ */ new Set();
				blobCache.scopes.set(scope, scopeSet);
			}
			if (!scopeSet.has(oid)) {
				scopeSet.add(oid);
				blobCache.dirty = true;
			}
		},
		flush() {
			saveCleanBlobCache(rootDir, blobCache);
		}
	};
}
function saveScriptCatalogCache(rootDir, state) {
	if (!state.dirty || isCleanBlobCacheDisabled()) return;
	writeCacheJson(rootDir, SCRIPT_CATALOG_CACHE_REL, {
		version: 17,
		entries: Object.fromEntries(state.entries)
	});
	state.dirty = false;
}

const LINE_COMMENT_RE = /^\/\/\s*(.+)/u;
const DIRECTIVE_COMMENT_RE = /^(?:\/\/\s*max-file-lines:[^\n]*\n\s*)+/u;
const EXPORT_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const STRING_LITERAL_RE = /'((?:\\.|[^'\\\n])+)'|"((?:\\.|[^"\\\n])+)"/gu;
const SCRIPT_META_DECL_RE = /^(?:export\s+)?const\s+(?:SCRIPT_META|scriptMeta|meta)\b(?:\s*:\s*[^=\n]+)?\s*=\s*\{/gmu;
const META_FIELD_RE = /\b(describe|help|heavyJob)\s*:\s*(?:'((?:\\.|[^'\\\n])+)'|"((?:\\.|[^"\\\n])+)"|`((?:\\.|[^`\\])+)`)|\bjson\s*:\s*(true\b|false\b|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|\bmutates\s*:\s*(true|false)\b/gu;
const SCRIPT_EXPORT_RE = /^export\s+(?:(?:async\s+)?(?:function|const|let|class|interface|type)\s+([A-Za-z_$][A-Za-z0-9_$]*)|(?:type\s+)?\{([^}]+)\})/gmu;
const CLI_CALL_MARKER_RE = /(?<!\bfunction\s+)\b(?:runMain|isMainModule)\s*\(|import\.meta\.url\s*===/u;
function stripCommentsAndStrings(source) {
	let out = "";
	let segmentStart = 0;
	for (let i = 0, { length } = source; i < length; i += 1) {
		const skipped = skipCommentOrString(source, i);
		if (skipped !== -1) {
			if (i > segmentStart) out += source.slice(segmentStart, i);
			out += " ";
			i = skipped;
			segmentStart = i + 1;
		}
	}
	if (segmentStart < source.length) out += source.slice(segmentStart);
	return out;
}
const REGEX_PRECEDING_PUNCT = /* @__PURE__ */ new Set([
	"=",
	"(",
	",",
	"[",
	"!",
	"&",
	"|",
	"?",
	":",
	";",
	"{",
	"}",
	"~",
	"^",
	"+",
	"-",
	"*",
	"%",
	"<",
	">"
]);
const REGEX_PRECEDING_KEYWORDS = /* @__PURE__ */ new Set([
	"return",
	"throw",
	"case",
	"in",
	"of",
	"typeof",
	"void",
	"delete",
	"yield",
	"await",
	"new",
	"else",
	"do"
]);
function canStartRegexLiteral(source, index) {
	let k = index - 1;
	while (k >= 0 && /\s/u.test(source[k])) k -= 1;
	if (k < 0) return true;
	const prev = source[k];
	if (REGEX_PRECEDING_PUNCT.has(prev)) return true;
	if (/[A-Za-z0-9_$]/u.test(prev)) {
		let start = k;
		while (start > 0 && /[A-Za-z0-9_$]/u.test(source[start - 1])) start -= 1;
		return REGEX_PRECEDING_KEYWORDS.has(source.slice(start, k + 1));
	}
	return false;
}
function skipRegexLiteral$1(source, index) {
	let inCharClass = false;
	for (let j = index + 1, { length } = source; j < length; j += 1) {
		const c = source[j];
		if (c === "\\") j += 1;
		else if (c === "\n") return -1;
		else if (c === "[") inCharClass = true;
		else if (c === "]") inCharClass = false;
		else if (c === "/" && !inCharClass) {
			let end = j;
			while (end + 1 < length && /[a-z]/iu.test(source[end + 1])) end += 1;
			return end;
		}
	}
	return -1;
}
function skipTemplateLiteral(source, index) {
	for (let j = index + 1, { length } = source; j < length; j += 1) {
		const c = source[j];
		if (c === "\\") j += 1;
		else if (c === "`") return j;
		else if (c === "$" && source[j + 1] === "{") {
			let depth = 1;
			j += 2;
			for (; j < length && depth > 0; j += 1) {
				const inner = skipCommentOrString(source, j);
				if (inner !== -1) {
					j = inner;
					continue;
				}
				if (source[j] === "{") depth += 1;
				else if (source[j] === "}") {
					depth -= 1;
					if (depth === 0) break;
				}
			}
		}
	}
	return source.length;
}
function skipQuotedString$1(source, index, quote) {
	for (let j = index + 1, { length } = source; j < length; j += 1) {
		const c = source[j];
		if (c === "\\") j += 1;
		else if (c === quote) return j;
		else if (c === "\n") return -1;
	}
	return -1;
}
function skipCommentOrString(source, index) {
	const ch = source[index];
	if (ch === "/") {
		const next = source[index + 1] ?? "";
		if (next === "/") {
			const nl = source.indexOf("\n", index + 2);
			return nl === -1 ? source.length : nl;
		}
		if (next === "*") {
			const end = source.indexOf("*/", index + 2);
			return end === -1 ? source.length : end + 1;
		}
		return canStartRegexLiteral(source, index) ? skipRegexLiteral$1(source, index) : -1;
	}
	if (ch === "`") return skipTemplateLiteral(source, index);
	if (ch === "'" || ch === "\"") return skipQuotedString$1(source, index, ch);
	return -1;
}
function extractScriptMetaBlock(source) {
	SCRIPT_META_DECL_RE.lastIndex = 0;
	let lastDecl = null;
	let decl = SCRIPT_META_DECL_RE.exec(source);
	while (decl !== null) {
		lastDecl = decl;
		decl = SCRIPT_META_DECL_RE.exec(source);
	}
	if (!lastDecl) return;
	const openIdx = lastDecl.index + lastDecl[0].length - 1;
	const closeIdx = findMatchingDelimiter(source, openIdx, "{", "}");
	return closeIdx === -1 ? void 0 : source.slice(openIdx, closeIdx + 1);
}
function parseStringArray(raw) {
	const items = [];
	STRING_LITERAL_RE.lastIndex = 0;
	let m = STRING_LITERAL_RE.exec(raw);
	while (m !== null) {
		const val = m[1] ? m[1].replace(/\\'/gu, "'").replace(/\\\\/gu, "\\") : m[2] ? m[2].replace(/\\"/gu, "\"").replace(/\\\\/gu, "\\") : void 0;
		if (val && !val.includes("${")) items.push(val);
		m = STRING_LITERAL_RE.exec(raw);
	}
	return items;
}
function clampDescription(text, maxLen = 160) {
	if (text.length <= maxLen) return text;
	let sliced = text.slice(0, maxLen).trimEnd();
	if ((sliced.match(/`/gu)?.length ?? 0) % 2 === 1) {
		const lastTick = sliced.lastIndexOf("`");
		if (lastTick > 0) sliced = sliced.slice(0, lastTick).trimEnd();
	}
	return sliced.replace(/[-:,;(\s]+$/u, "");
}
function isNumberedListDot(text, index) {
	const prev = text[index - 1];
	if (!prev || !/\d/u.test(prev)) return false;
	return index === 1 || /\s/u.test(text[index - 2] ?? "");
}
function firstSentenceRespectingBackticks(text) {
	let inBackticks = false;
	for (let i = 0, { length } = text; i < length; i += 1) {
		const ch = text[i];
		if (ch === "`") {
			inBackticks = !inBackticks;
			continue;
		}
		if (inBackticks || ch !== "." && ch !== "!" && ch !== "?") continue;
		if (ch === "." && isNumberedListDot(text, i)) continue;
		const next = text[i + 1];
		if (next === void 0 || /\s/u.test(next)) return text.slice(0, i + 1);
	}
	return text;
}
function extractLeadingComment(source) {
	const tail = source.replace(/^#![^\n]*\n/u, "").trimStart().replace(DIRECTIVE_COMMENT_RE, "").trimStart();
	if (tail.startsWith("/**")) {
		const end = tail.indexOf("*/", 3);
		if (end !== -1) {
			const cleaned = tail.slice(3, end).split("\n").map((line) => line.replace(/^\s*\*\s?/u, "").trim()).filter((line) => line.length > 0 && !line.startsWith("@param") && !line.startsWith("@returns")).map((line) => line.replace(/^@file\s+/u, "")).join(" ").replace(/\s+/gu, " ").trim();
			if (cleaned.length > 0) return clampDescription(firstSentenceRespectingBackticks(cleaned));
		}
	}
	const lineMatch = LINE_COMMENT_RE.exec(tail);
	return lineMatch?.[1] ? clampDescription(lineMatch[1].trim()) : "";
}
function findMatchingDelimiter(source, openIdx, openCh, closeCh) {
	let depth = 0;
	for (let i = openIdx, { length } = source; i < length; i += 1) {
		const skipped = skipCommentOrString(source, i);
		if (skipped !== -1) {
			i = skipped;
			continue;
		}
		const ch = source[i];
		if (ch === openCh) depth += 1;
		else if (ch === closeCh) {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}
function extractBracketArray(block, fieldName) {
	const match = new RegExp(`\\b${fieldName}\\s*:\\s*\\[`, "u").exec(block);
	if (!match) return { stripped: block };
	const openBracket = match.index + match[0].length - 1;
	const closeBracket = findMatchingDelimiter(block, openBracket, "[", "]");
	if (closeBracket === -1) return { stripped: block };
	const inner = block.slice(openBracket + 1, closeBracket);
	return {
		stripped: block.slice(0, match.index) + block.slice(closeBracket + 1),
		inner
	};
}
function parseRecipeObject(objSrc) {
	const intentM = /\bintent\s*:\s*(?:'((?:\\.|[^'\\\n])+)'|"((?:\\.|[^"\\\n])+)")/u.exec(objSrc);
	const intent = (intentM?.[1]?.replace(/\\'/gu, "'").replace(/\\\\/gu, "\\") ?? intentM?.[2]?.replace(/\\"/gu, "\"").replace(/\\\\/gu, "\\"))?.trim();
	const argsExtracted = extractBracketArray(objSrc, "args");
	if (!intent || argsExtracted.inner === void 0) return;
	const args = parseStringArray(argsExtracted.inner);
	const mutM = /\bmutates\s*:\s*(true|false)\b/u.exec(argsExtracted.stripped);
	const descM = /\bdescribe\s*:\s*(?:'((?:\\.|[^'\\\n])+)'|"((?:\\.|[^"\\\n])+)")/u.exec(argsExtracted.stripped);
	const describe = (descM?.[1]?.replace(/\\'/gu, "'").replace(/\\\\/gu, "\\") ?? descM?.[2]?.replace(/\\"/gu, "\"").replace(/\\\\/gu, "\\"))?.trim();
	return {
		intent,
		args,
		...mutM ? { mutates: mutM[1] === "true" } : {},
		...describe ? { describe } : {}
	};
}
function extractRecipesAndStrip(metaBlock) {
	const recMatch = /\brecipes\s*:\s*\[/u.exec(metaBlock);
	if (!recMatch) return { stripped: metaBlock };
	const openBracket = recMatch.index + recMatch[0].length - 1;
	const closeBracket = findMatchingDelimiter(metaBlock, openBracket, "[", "]");
	if (closeBracket === -1) return { stripped: metaBlock };
	const inner = metaBlock.slice(openBracket + 1, closeBracket);
	const recipes = [];
	for (let i = 0, { length } = inner; i < length; i += 1) {
		const skipped = skipCommentOrString(inner, i);
		if (skipped !== -1) {
			i = skipped;
			continue;
		}
		if (inner[i] === "{") {
			const endObj = findMatchingDelimiter(inner, i, "{", "}");
			if (endObj === -1) break;
			const parsed = parseRecipeObject(inner.slice(i, endObj + 1));
			if (parsed) recipes.push(parsed);
			i = endObj;
		}
	}
	const stripped = metaBlock.slice(0, recMatch.index) + metaBlock.slice(closeBracket + 1);
	return recipes.length > 0 ? {
		stripped,
		recipes
	} : { stripped };
}
function parseJsonMetaFlag(raw) {
	if (raw === "true") return true;
	if (raw === "false") return false;
	return raw.slice(1, -1);
}
function firstHelpLine(raw) {
	const lines = raw.split("\n").map((line) => line.trim()).filter(Boolean);
	if (lines.length === 0) return;
	if (/^Usage:$/iu.test(lines[0]) && lines[1]) return `Usage: ${lines[1]}`;
	return lines[0];
}
function cleanTemplateMetaValue(raw) {
	const unescaped = raw.replace(/\\`/gu, "`").trim();
	if (!unescaped) return;
	const firstLine = firstHelpLine(unescaped);
	if (!firstLine || firstLine.includes("${")) return;
	return firstLine;
}
function extractStringArrayJoinValue(source, openBracket) {
	const closeBracket = findMatchingDelimiter(source, openBracket, "[", "]");
	if (closeBracket === -1) return;
	const after = source.slice(closeBracket + 1, closeBracket + 32);
	if (!/^\s*\.join\s*\(/u.test(after)) return;
	const items = parseStringArray(source.slice(openBracket + 1, closeBracket));
	if (items.length === 0) return;
	return firstHelpLine(items.join("\n"));
}
function resolveSimpleValueAt(source, startIdx, depth = 0) {
	let idx = startIdx;
	while (idx < source.length && /\s/u.test(source[idx])) idx += 1;
	const ch = source[idx];
	if (!ch) return;
	if (ch === "'" || ch === "\"") {
		const end = skipQuotedString$1(source, idx, ch);
		if (end === -1) return;
		return firstHelpLine(source.slice(idx + 1, end).replace(ch === "'" ? /\\'/gu : /\\"/gu, ch).replace(/\\n/gu, "\n").replace(/\\\\/gu, "\\"));
	}
	if (ch === "`") {
		const end = skipTemplateLiteral(source, idx);
		if (end >= source.length) return;
		return resolveTemplateWithLocals(source.slice(idx + 1, end), source, depth);
	}
	if (ch === "[") return extractStringArrayJoinValue(source, idx);
}
function lookupLocalStringBinding(source, ident, depth = 0) {
	if (depth > 3 || !EXPORT_IDENT_RE.test(ident)) return;
	const constMatch = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?const\\s+${ident}\\b(?:\\s*:\\s*[^=\\n]+)?\\s*=\\s*`, "u").exec(source);
	if (constMatch) {
		const resolved = resolveSimpleValueAt(source, constMatch.index + constMatch[0].length, depth + 1);
		if (resolved) return resolved;
	}
	const fnMatch = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?function\\s+${ident}\\s*\\([^)]*\\)(?:\\s*:\\s*[^{]+)?\\s*\\{`, "u").exec(source);
	if (fnMatch) {
		const openBrace = fnMatch.index + fnMatch[0].length - 1;
		const closeBrace = findMatchingDelimiter(source, openBrace, "{", "}");
		if (closeBrace !== -1) {
			const body = source.slice(openBrace + 1, closeBrace);
			const retMatch = /\breturn\s+/u.exec(body);
			if (retMatch) return resolveSimpleValueAt(body, retMatch.index + retMatch[0].length, depth + 1);
		}
	}
}
function resolveTemplateWithLocals(rawTemplate, source, depth = 0, externalLookup) {
	const firstLine = firstHelpLine(rawTemplate.replace(/\\`/gu, "`").replace(/\$\{\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\}/gu, (full, ident) => lookupLocalStringBinding(source, ident, depth + 1) ?? externalLookup?.(ident) ?? full));
	if (!firstLine || firstLine.includes("${")) return;
	return firstLine;
}
function extractFallbackHelp(metaBlock, source, externalLookup) {
	const helpMatch = /\bhelp\s*:\s*/u.exec(metaBlock);
	if (!helpMatch) return;
	const valStart = helpMatch.index + helpMatch[0].length;
	const ch = metaBlock[valStart];
	if (ch === "[") return extractStringArrayJoinValue(metaBlock, valStart);
	if (ch === "`") {
		const end = skipTemplateLiteral(metaBlock, valStart);
		if (end < metaBlock.length) return resolveTemplateWithLocals(metaBlock.slice(valStart + 1, end), source, 0, externalLookup);
	}
	const identMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*(\(\s*\))?/u.exec(metaBlock.slice(valStart));
	if (identMatch?.[1]) {
		const ident = identMatch[1];
		return lookupLocalStringBinding(source, ident, 0) ?? externalLookup?.(ident);
	}
}
function resolveImportedScriptHelp(source, readRelativeModule) {
	const metaBlock = extractScriptMetaBlock(source);
	if (!metaBlock) return;
	const importMap = /* @__PURE__ */ new Map();
	const importRe = /^import\s+\{([^}]+)\}\s+from\s+['"](\.[^'"]+)['"]/gmu;
	let m = importRe.exec(source);
	while (m !== null) {
		const spec = m[2];
		for (const part of m[1].split(",")) {
			const cleaned = part.trim().replace(/^type\s+/u, "").trim();
			if (!cleaned) continue;
			const pieces = cleaned.split(/\s+as\s+/u);
			const localName = (pieces[1] ?? pieces[0] ?? "").trim();
			if (EXPORT_IDENT_RE.test(localName)) importMap.set(localName, `${spec}::${(pieces[0] ?? "").trim()}`);
		}
		m = importRe.exec(source);
	}
	if (importMap.size === 0) return;
	return extractFallbackHelp(metaBlock, source, (ident) => {
		const ref = importMap.get(ident);
		if (!ref) return;
		const sep = ref.indexOf("::");
		const spec = ref.slice(0, sep);
		const exportedName = ref.slice(sep + 2);
		const modSource = readRelativeModule(spec);
		return modSource ? lookupLocalStringBinding(modSource, exportedName, 0) : void 0;
	});
}
function applyMetaMatch(metaMatch, fields) {
	if (metaMatch[1]) {
		const value = metaMatch[2] ? metaMatch[2].replace(/\\'/gu, "'") : metaMatch[3] ? metaMatch[3].replace(/\\"/gu, "\"") : metaMatch[4] ? cleanTemplateMetaValue(metaMatch[4]) : void 0;
		if (!value) return;
		const key = metaMatch[1];
		if (fields[key] === void 0) fields[key] = value.trim();
		return;
	}
	if (metaMatch[5] && fields.json === void 0) {
		fields.json = parseJsonMetaFlag(metaMatch[5]);
		return;
	}
	if (metaMatch[6] && fields.mutates === void 0) fields.mutates = metaMatch[6] === "true";
}
function extractMetaFields(source) {
	const fields = {};
	const metaBlock = extractScriptMetaBlock(source);
	if (!metaBlock) return fields;
	const recExtracted = extractRecipesAndStrip(metaBlock);
	if (recExtracted.recipes) fields.recipes = recExtracted.recipes;
	const intentsExtracted = extractBracketArray(recExtracted.stripped, "intents");
	if (intentsExtracted.inner !== void 0) {
		const items = parseStringArray(intentsExtracted.inner);
		if (items.length > 0) fields.intents = items;
	}
	const replacesExtracted = extractBracketArray(intentsExtracted.stripped, "replaces");
	if (replacesExtracted.inner !== void 0) {
		const items = parseStringArray(replacesExtracted.inner);
		if (items.length > 0) fields.replaces = items;
	}
	META_FIELD_RE.lastIndex = 0;
	let metaMatch = META_FIELD_RE.exec(replacesExtracted.stripped);
	while (metaMatch !== null) {
		applyMetaMatch(metaMatch, fields);
		metaMatch = META_FIELD_RE.exec(replacesExtracted.stripped);
	}
	if (fields.help === void 0) {
		const fallbackHelp = extractFallbackHelp(replacesExtracted.stripped, source);
		if (fallbackHelp) fields.help = fallbackHelp;
	}
	return fields;
}
function addExportClauseNames(clause, names) {
	for (const part of clause.split(",")) {
		const cleaned = part.trim().replace(/^type\s+/u, "").trim();
		if (!cleaned) continue;
		const segments = cleaned.split(/\s+as\s+/u);
		const exported = (segments[1] ?? segments[0] ?? "").trim();
		if (EXPORT_IDENT_RE.test(exported)) names.add(exported);
	}
}
function inspectScriptSource(relPath, source) {
	const names = /* @__PURE__ */ new Set();
	SCRIPT_EXPORT_RE.lastIndex = 0;
	let match = SCRIPT_EXPORT_RE.exec(source);
	while (match !== null) {
		if (match[1]) names.add(match[1]);
		else if (match[2]) addExportClauseNames(match[2], names);
		match = SCRIPT_EXPORT_RE.exec(source);
	}
	const isCli = source.startsWith("#!/") || CLI_CALL_MARKER_RE.test(stripCommentsAndStrings(source));
	const fields = extractMetaFields(source);
	return {
		path: relPath,
		isCli,
		describe: fields.describe ?? extractLeadingComment(source),
		exports: [...names].toSorted(),
		...fields.help ? { help: fields.help } : {},
		...fields.heavyJob ? { heavyJob: fields.heavyJob } : {},
		...fields.json !== void 0 ? { json: fields.json } : {},
		...fields.mutates !== void 0 ? { mutates: fields.mutates } : {},
		...fields.intents !== void 0 ? { intents: fields.intents } : {},
		...fields.replaces !== void 0 ? { replaces: fields.replaces } : {},
		...fields.recipes !== void 0 ? { recipes: fields.recipes } : {}
	};
}

function readJsonCached(rootDir, relFile) {
	const index = getActiveRepoFileIndex(rootDir);
	if (index) {
		if (index.jsonCache.has(relFile)) return index.jsonCache.get(relFile);
		const parsed = JSON.parse(readTextCached(rootDir, relFile));
		index.jsonCache.set(relFile, parsed);
		return parsed;
	}
	return JSON.parse(readTextCached(rootDir, relFile));
}

const DEFAULT_CATALOG_PATH = "data/codify/catalog.generated.json";
const SCRIPTS_TREE_SKIP_DIRS = new Set([...DEFAULT_SKIP_DIRS].filter((name) => name !== "build"));
function inspectScriptFile(rootDir, relPath) {
	return inspectScriptSource(relPath, readTextCached(rootDir, relPath));
}
function skipDirsForCatalogRoot(relRoot) {
	const normalized = toPosix(relRoot).replace(/\/+$/u, "");
	return normalized === "scripts" || normalized.endsWith("/scripts") ? SCRIPTS_TREE_SKIP_DIRS : DEFAULT_SKIP_DIRS;
}
function readRepositoryTasks(rootDir) {
	const relPath = ".config/repository-commands.json";
	if (!hasRepoFile(rootDir, relPath)) return [];
	const parsed = readJsonCached(rootDir, relPath);
	return Object.keys(parsed.tasks ?? {}).toSorted();
}
function readPackageScriptMap(rootDir) {
	const pkgPath = path.join(rootDir, "package.json");
	if (!existsSync(pkgPath)) return /* @__PURE__ */ new Map();
	const best = /* @__PURE__ */ new Map();
	try {
		const parsed = JSON.parse(readFileSync(pkgPath, "utf8"));
		for (const [name, cmd] of Object.entries(parsed.scripts ?? {})) {
			if (typeof cmd !== "string") continue;
			const match = /(?:^|\s)node\s+(?:\.\/)?([^\s'"]+\.mts)\b/u.exec(cmd);
			const relPath = match?.[1] ? toPosix(match[1]) : void 0;
			if (!relPath) continue;
			const existing = best.get(relPath);
			if (!existing || cmd.length < existing.commandLength || cmd.length === existing.commandLength && name < existing.name) best.set(relPath, {
				name,
				commandLength: cmd.length
			});
		}
	} catch {
		return /* @__PURE__ */ new Map();
	}
	return new Map([...best.entries()].map(([k, v]) => [k, v.name]));
}
function resolvePulkImportTarget(relPath, specifier) {
	const resolved = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(relPath), specifier)));
	return resolved.startsWith(".pulk/scripts/") ? resolved : void 0;
}
function extractWrappedPulkTarget(relPath, source) {
	if (relPath.startsWith(".pulk/")) return;
	const starMatch = /^export\s+\*\s+from\s+['"]([^'"]+\.pulk\/scripts\/[^'"]+\.mts)['"]/mu.exec(source);
	if (starMatch?.[1]) {
		const resolved = resolvePulkImportTarget(relPath, starMatch[1]);
		if (resolved) return {
			targetRelPath: resolved,
			starExport: true
		};
	}
	const namedMatch = /^export\s+\{[^}]*\}\s+from\s+['"]([^'"]+\.pulk\/scripts\/[^'"]+\.mts)['"]/mu.exec(source);
	if (namedMatch?.[1]) {
		const resolved = resolvePulkImportTarget(relPath, namedMatch[1]);
		if (resolved) return {
			targetRelPath: resolved,
			starExport: false
		};
	}
	const importRe = /^import\s+(?:type\s+)?\{[^}]*\}\s+from\s+['"]([^'"]+\.pulk\/scripts\/[^'"]+\.mts)['"]/gmu;
	let importMatch = importRe.exec(source);
	while (importMatch !== null) {
		if (importMatch[1]) {
			const resolved = resolvePulkImportTarget(relPath, importMatch[1]);
			if (resolved && resolved === `.pulk/${relPath}`) return {
				targetRelPath: resolved,
				starExport: false
			};
		}
		importMatch = importRe.exec(source);
	}
}
function mergeWrappedEntry(entry, targetEntry, starExport) {
	if (starExport) entry.exports = [.../* @__PURE__ */ new Set([...entry.exports, ...targetEntry.exports])].toSorted();
	entry.describe ||= targetEntry.describe;
	entry.help ??= targetEntry.help;
	entry.heavyJob ??= targetEntry.heavyJob;
	if (entry.json === void 0 && targetEntry.json !== void 0) entry.json = targetEntry.json;
	if (entry.mutates === void 0 && targetEntry.mutates !== void 0) entry.mutates = targetEntry.mutates;
	entry.intents ??= targetEntry.intents;
	entry.replaces ??= targetEntry.replaces;
	entry.recipes ??= targetEntry.recipes;
	entry.npmScript ??= targetEntry.npmScript;
}
function finalizeCatalogEntries(rootDir, rawEntries, readSource) {
	const npmScriptMap = readPackageScriptMap(rootDir);
	const byPath = /* @__PURE__ */ new Map();
	for (const raw of rawEntries) {
		const npmScript = npmScriptMap.get(raw.path);
		const entry = npmScript ? {
			...raw,
			npmScript
		} : { ...raw };
		byPath.set(entry.path, entry);
	}
	const wrapperTargets = /* @__PURE__ */ new Map();
	const shadowedPaths = /* @__PURE__ */ new Set();
	for (const entry of byPath.values()) {
		if (entry.path.startsWith(".pulk/")) continue;
		const wrapped = extractWrappedPulkTarget(entry.path, readSource(entry.path));
		if (wrapped && existsSync(path.join(rootDir, wrapped.targetRelPath))) {
			wrapperTargets.set(entry.path, wrapped);
			shadowedPaths.add(wrapped.targetRelPath);
		}
	}
	const scripts = [];
	for (const entry of byPath.values()) {
		if (shadowedPaths.has(entry.path)) continue;
		const wrapped = wrapperTargets.get(entry.path);
		if (wrapped) {
			const targetEntry = byPath.get(wrapped.targetRelPath) ?? inspectScriptFile(rootDir, wrapped.targetRelPath);
			mergeWrappedEntry(entry, npmScriptMap.has(targetEntry.path) ? {
				...targetEntry,
				npmScript: targetEntry.npmScript ?? npmScriptMap.get(targetEntry.path)
			} : targetEntry, wrapped.starExport);
		}
		if (entry.isCli && !entry.help) {
			const resolvedHelp = resolveImportedScriptHelp(readSource(entry.path), (specifier) => {
				const targetRel = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(entry.path), specifier)));
				return existsSync(path.join(rootDir, targetRel)) ? readSource(targetRel) : void 0;
			});
			if (resolvedHelp) entry.help = resolvedHelp;
		}
		scripts.push(entry);
	}
	return scripts;
}
function loadGitVisibleCatalogFiles(rootDir, roots) {
	const resolvedRoot = path.resolve(rootDir);
	if (!existsSync(path.join(resolvedRoot, ".git"))) return null;
	const existingRoots = roots.map((rel) => toPosix(rel).replace(/\/+$/u, "")).filter((rel) => Boolean(rel) && existsSync(path.join(resolvedRoot, rel)));
	if (existingRoots.length === 0) return /* @__PURE__ */ new Set();
	const res = spawnSync("git", [
		"-C",
		resolvedRoot,
		"ls-files",
		"-z",
		"--cached",
		"--others",
		"--exclude-standard",
		"--",
		...existingRoots
	], {
		encoding: "utf8",
		maxBuffer: 67108864,
		stdio: [
			"ignore",
			"pipe",
			"ignore"
		]
	});
	if (res.error || res.status !== 0 || typeof res.stdout !== "string") return null;
	const visible = /* @__PURE__ */ new Set();
	for (const raw of res.stdout.split("\0")) if (raw && raw.endsWith(".mts")) visible.add(toPosix(raw));
	return visible;
}
function collectCatalogFiles(rootDir, roots) {
	const files = [];
	for (const relRoot of roots) collectFiles(rootDir, path.join(rootDir, relRoot), (name) => name.endsWith(".mts") && !name.endsWith(".test.mts"), files, true, skipDirsForCatalogRoot(relRoot));
	const gitVisible = loadGitVisibleCatalogFiles(rootDir, roots);
	return [...new Set(files)].filter((rel) => !gitVisible || gitVisible.has(rel)).toSorted();
}
function toCatalogEntry(relPath, rec) {
	return {
		path: relPath,
		isCli: rec.isCli,
		describe: rec.describe,
		exports: rec.exports,
		...rec.help ? { help: rec.help } : {},
		...rec.heavyJob ? { heavyJob: rec.heavyJob } : {},
		...rec.json !== void 0 ? { json: rec.json } : {},
		...rec.mutates !== void 0 ? { mutates: rec.mutates } : {},
		...rec.intents !== void 0 ? { intents: rec.intents } : {},
		...rec.replaces !== void 0 ? { replaces: rec.replaces } : {},
		...rec.recipes !== void 0 ? { recipes: rec.recipes } : {}
	};
}
function toCachedRecord(entry) {
	return {
		isCli: entry.isCli,
		describe: entry.describe,
		exports: entry.exports,
		...entry.help ? { help: entry.help } : {},
		...entry.heavyJob ? { heavyJob: entry.heavyJob } : {},
		...entry.json !== void 0 ? { json: entry.json } : {},
		...entry.mutates !== void 0 ? { mutates: entry.mutates } : {},
		...entry.intents !== void 0 ? { intents: entry.intents } : {},
		...entry.replaces !== void 0 ? { replaces: entry.replaces } : {},
		...entry.recipes !== void 0 ? { recipes: entry.recipes } : {}
	};
}
function resolveDefaultCatalogRoots(rootDir) {
	const roots = [
		"scripts",
		".pulk/scripts",
		"packages/check/codify",
		"packages/check/coverage",
		"packages/check/repo"
	];
	const packagesDir = path.join(rootDir, "packages");
	if (existsSync(packagesDir)) try {
		for (const entry of readdirSync(packagesDir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
			if (!entry.isDirectory()) continue;
			const scriptsDir = path.join(packagesDir, entry.name, "scripts");
			if (existsSync(scriptsDir)) roots.push(`packages/${entry.name}/scripts`);
		}
	} catch {}
	return roots;
}
function buildScriptCatalog(rootDir = REPO_ROOT, roots) {
	const resolvedRoots = roots ?? resolveDefaultCatalogRoots(rootDir);
	const index = getActiveRepoFileIndex(rootDir);
	const files = collectCatalogFiles(rootDir, resolvedRoots);
	const blobOids = !isCleanBlobCacheDisabled() ? getGitBlobOids(rootDir) : void 0;
	const dirtyFiles = blobOids ? getGitDirtyFiles(rootDir) : void 0;
	const cache = blobOids && dirtyFiles ? index?.scriptCatalogCache ?? loadScriptCatalogCache(rootDir) : void 0;
	const rawScripts = cache ? files.map((file) => {
		const oid = dirtyFiles.has(file) ? void 0 : blobOids.get(file);
		const hit = oid ? cache.entries.get(oid) : void 0;
		if (hit) return toCatalogEntry(file, hit);
		const entry = inspectScriptFile(rootDir, file);
		if (oid) {
			cache.entries.set(oid, toCachedRecord(entry));
			cache.dirty = true;
		}
		return entry;
	}) : files.map((file) => inspectScriptFile(rootDir, file));
	if (cache) saveScriptCatalogCache(rootDir, cache);
	const scripts = finalizeCatalogEntries(rootDir, rawScripts, (relPath) => readTextCached(rootDir, relPath));
	return {
		schemaVersion: 1,
		scriptCount: scripts.length,
		cliCount: scripts.filter((entry) => entry.isCli).length,
		tasks: readRepositoryTasks(rootDir),
		scripts
	};
}
const SHORT_STRING_ARRAY_RE = /^(\s*"[^"]+": )\[\n((?:\s+"(?:[^"\\]|\\.)*",?\n)+)\s+\](,?)$/gmu;
function renderCatalogJson(catalog) {
	return `${JSON.stringify(catalog, null, 2)}\n`.replace(SHORT_STRING_ARRAY_RE, (full, prefix, body, comma) => {
		const single = `${prefix}[${body.trim().split("\n").map((line) => line.trim().replace(/,$/u, "")).join(", ")}]${comma}`;
		return single.length <= 80 ? single : full;
	});
}
function renderCatalogDts(catalog) {
	const lines = [
		"// Auto-generated by packages/check/codify/catalog/run.mts \u2014 do not edit by hand.",
		"// Progressive-disclosure index of committed .mts scripts for agents.",
		"",
		"export interface RepoScriptCatalog {"
	];
	for (const entry of catalog.scripts) {
		const label = entry.describe || (entry.isCli ? "CLI script" : "Helper module");
		lines.push(`  /** ${label.replace(/\*\//gu, "* /")} */`);
		const exportUnion = entry.exports.length > 0 ? entry.exports.map((name) => `'${name}'`).join(" | ") : "never";
		lines.push(`  '${entry.path}': { cli: ${entry.isCli}; exports: ${exportUnion} }`);
	}
	lines.push("}");
	lines.push("");
	const taskUnion = catalog.tasks.length > 0 ? catalog.tasks.map((task) => `'${task}'`).join(" | ") : "never";
	lines.push(`export type RepositoryTaskName = ${taskUnion}`);
	lines.push("");
	return lines.join("\n");
}
function scoreTermMatch(term, fields) {
	let score = 0;
	if (fields.npmLower.includes(term)) score += 20;
	if (fields.intentsLower.includes(term)) score += 16;
	if (fields.pathLower.includes(term)) score += fields.baseLower.includes(term) ? 15 : 10;
	if (fields.describeLower.includes(term)) score += 6;
	if (fields.helpLower.includes(term)) score += 3;
	if (fields.exportsLower.includes(term)) score += 1;
	return score;
}
function scoreCatalogEntry(entry, terms) {
	const pathLower = entry.path.toLowerCase();
	const fields = {
		pathLower,
		baseLower: path.basename(pathLower),
		describeLower: (entry.describe ?? "").toLowerCase(),
		helpLower: (entry.help ?? "").toLowerCase(),
		exportsLower: (entry.exports ?? []).join(" ").toLowerCase(),
		npmLower: (entry.npmScript ?? "").toLowerCase(),
		intentsLower: [...entry.intents ?? [], ...entry.replaces ?? []].join(" ").toLowerCase()
	};
	let termScore = 0;
	for (const term of terms) termScore += scoreTermMatch(term, fields);
	return termScore > 0 ? (entry.isCli ? 100 : 0) + termScore : 0;
}
function findCatalogMatches(catalog, query) {
	const terms = query.toLowerCase().split(/[^a-z0-9_-]+/u).filter((term) => term.length > 1);
	if (terms.length === 0) return [];
	const scored = [];
	for (const entry of catalog.scripts) {
		const score = scoreCatalogEntry(entry, terms);
		if (score > 0) scored.push({
			entry,
			score
		});
	}
	return scored.toSorted((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path)).map((item) => item.entry);
}
function isCatalogCurrent(existing, expected, isDts = false) {
	if (existing === expected) return true;
	if (isDts || !existing.trim()) return false;
	try {
		return JSON.stringify(JSON.parse(existing)) === JSON.stringify(JSON.parse(expected));
	} catch {
		return false;
	}
}
function runCatalogCli(args, rootDir = REPO_ROOT) {
	const catalog = buildScriptCatalog(rootDir);
	const outRel = readFlagValue(args, "--out") ?? "data/codify/catalog.generated.json";
	const outPath = path.resolve(rootDir, outRel);
	const findQuery = readFlagValue(args, "--find");
	if (findQuery) {
		const matches = findCatalogMatches(catalog, findQuery);
		if (args.includes("--json")) console.log(JSON.stringify(matches, null, 2));
		else if (matches.length === 0) console.log(`No scripts matched "${findQuery}". Scaffold one with: node packages/check/codify/scaffold.mts <name>`);
		else for (const entry of matches) console.log(`${entry.path}${entry.describe ? ` \u2014 ${entry.describe}` : ""}`);
		return 0;
	}
	const isDts = args.includes("--dts");
	const content = isDts ? renderCatalogDts(catalog) : renderCatalogJson(catalog);
	if (args.includes("--check")) {
		if (!isCatalogCurrent(existsSync(outPath) ? readFileSync(outPath, "utf8") : "", content, isDts)) {
			console.error(`Script catalog is stale: ${outRel}. Refresh with: node packages/check/codify/catalog/run.mts --write`);
			return 1;
		}
		if (!args.includes("--quiet")) console.log(`Script catalog is current (${catalog.scriptCount} scripts, ${catalog.cliCount} CLIs).`);
		return 0;
	}
	if (args.includes("--write")) {
		mkdirSync(path.dirname(outPath), { recursive: true });
		writeFileSync(outPath, content, "utf8");
		console.log(`Wrote ${outRel} (${catalog.scriptCount} scripts, ${catalog.cliCount} CLIs).`);
		return 0;
	}
	process$1.stdout.write(content);
	return 0;
}
const meta$3 = {
	describe: "Build, query, or verify the typed catalog of committed .mts scripts",
	help: "Usage: node packages/check/codify/catalog/run.mts [--write|--check|--dts|--json|--find <query>|--out <path>]",
	json: "native",
	intents: [
		"build script catalog",
		"generate script catalog",
		"find script in catalog"
	],
	mutates: false,
	recipes: [{
		intent: "write scripts catalog json",
		args: ["--write"],
		mutates: true,
		describe: "Regenerate data/codify/catalog.generated.json"
	}, {
		intent: "check scripts catalog freshness",
		args: ["--check"],
		mutates: false,
		describe: "Verify data/codify/catalog.generated.json is up to date"
	}],
	replaces: ["list scripts", "find scripts"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCatalogCli, meta$3);

const NODE_SCRIPT_REF_RE = /\bnode\s+(?:--[^\s]+\s+)*([A-Za-z0-9_./-]+\.mts)\b/u;
const CURATED_TASK_META = {
	"check:agents": {
		describe: "Check agent-detection pin versions for drift",
		intents: ["pnpm agent detection check", "check agent detection pins"]
	},
	"update:agents": {
		describe: "Update agent-detection pin versions in place",
		intents: ["pnpm agent detection update", "apply agent detection pin updates"]
	},
	"bench:guard": {
		describe: "Run pulk-guard (pg) latency and throughput benchmarks",
		intents: ["pnpm bench pg", "benchmark pulk guard latency"]
	},
	build: {
		describe: "Build all repository distribution bundles",
		intents: ["build project", "build dist"]
	},
	"build:codify": {
		describe: "Build standalone codify ESM check, scoped, and hook bundles",
		intents: ["pnpm build codify", "run build codify task"]
	},
	"build:codify:check": {
		describe: "Verify standalone codify ESM bundles are fresh",
		intents: ["pnpm build codify check", "verify codify bundle freshness"]
	},
	"build:config-schema": {
		describe: "Build the Pulk config JSON schema validator",
		intents: ["pnpm build config schema", "regenerate pulk config schema"]
	},
	"build:packages": {
		describe: "Compile all publishable @pulk/* workspace packages",
		intents: ["pnpm build packages", "compile pulk workspace packages"]
	},
	"build:guard:action": {
		describe: "Bundle the Pulk Guard GitHub Action setup-pg.mjs",
		intents: ["pnpm build pg action", "bundle setup pg github action"]
	},
	"build:prim": {
		describe: "Build primitive catalog bundles and regenerate catalog index",
		intents: ["pnpm build prim", "build primitive catalog task"]
	},
	"check:codify": {
		describe: "Run all unified codify checks",
		intents: [
			"check all codify rules",
			"check codify",
			"check codify",
			"codify"
		]
	},
	"check:font": {
		describe: "Scan committed font binaries and inline CSS @font-face data URIs for executable tables and unapproved smartfonts",
		intents: [
			"pnpm check font",
			"check font security",
			"detect smartfonts",
			"audit smartfonts",
			"audit committed fonts"
		]
	},
	"check:package-artifact": {
		describe: "Pack and verify @pulk/* package tarballs and CLI bins",
		intents: ["pnpm check package artifact", "verify packed pulk tarballs task"]
	},
	canon: {
		describe: "Run all configured Canon pillars (dry, parity, perf, cover)",
		intents: ["run canon", "check canon pillars"]
	},
	"canon:cover": {
		describe: "Run Canon coverage pillar",
		intents: ["run canon cover", "check canon coverage"]
	},
	"canon:dry": {
		describe: "Run Canon DRY pillar",
		intents: ["run canon dry", "check canon dry"]
	},
	"canon:parity": {
		describe: "Run Canon parity pillar",
		intents: ["run canon parity", "check canon parity"]
	},
	"canon:perf": {
		describe: "Run Canon perf pillar, ASM proofs, and V8 deopt/IC bundle proof",
		intents: [
			"pnpm check v8 proof",
			"verify bundle v8 deopt proof",
			"run canon perf"
		]
	},
	"canon:ports": {
		describe: "Run Canon ports sub-check",
		intents: ["run canon ports", "check canon ports"]
	},
	"canon:report": {
		describe: "Generate interactive HTML Canon parity report",
		intents: ["generate canon report", "report canon"]
	},
	"upstream:watch": {
		describe: "Scan upstream repos and submodules and update ranked backlog",
		intents: ["pnpm upstream watch", "run weekly upstream watch"]
	},
	"upstream:check": {
		describe: "Validate upstream backlog and enforce untried perf floor budget",
		intents: ["pnpm upstream check", "check upstream backlog and floor"]
	},
	"upstream:report": {
		describe: "Generate interactive HTML upstream watch report",
		intents: ["pnpm upstream report", "generate upstream report"]
	},
	"report:upstream": {
		describe: "Generate interactive HTML upstream watch report",
		intents: ["pnpm report upstream", "report upstream backlog"]
	},
	"upstream:perf-report": {
		describe: "Generate interactive HTML upstream performance audit report",
		intents: ["pnpm upstream perf report", "generate upstream perf audit report"]
	},
	"upstream:report:perf": {
		describe: "Generate interactive HTML upstream performance audit report",
		intents: ["pnpm upstream report perf", "upstream perf audit report"]
	},
	"report:upstream:perf": {
		describe: "Generate interactive HTML upstream performance audit report",
		intents: ["pnpm report upstream perf", "report upstream perf audit"]
	},
	"journal:render": {
		describe: "Render timeless 3rd-grade performance story journal and HTML report",
		intents: ["pnpm journal render", "render perf journal"]
	},
	"journal:check": {
		describe: "Validate timeless 3rd-grade performance story journal",
		intents: ["pnpm journal check", "check perf journal"]
	},
	"journal:report": {
		describe: "Generate interactive HTML performance story journal report",
		intents: ["pnpm journal report", "generate perf journal report"]
	},
	"report:journal": {
		describe: "Generate interactive HTML performance story journal report",
		intents: ["pnpm report journal", "report perf journal"]
	},
	cover: {
		describe: "Run unit tests with coverage report",
		intents: [
			"run full test suite with coverage",
			"run coverage report",
			"coverage report",
			"test coverage"
		]
	},
	"cover:audit": {
		describe: "Run 99% coverage suite for scripts/audit and scripts/process",
		intents: ["pnpm cover audit", "coverage audit scripts task"]
	},
	"cover:badges": {
		describe: "Generate coverage SVG badges",
		intents: ["pnpm cover badges", "generate coverage badges task"]
	},
	"cover:badges:check": {
		describe: "Verify committed coverage SVG badges are up to date",
		intents: ["pnpm cover badges check", "check coverage badges freshness"]
	},
	"cover:bin": {
		describe: "Run coverage suite for CLI bin entrypoints",
		intents: ["pnpm cover bin", "run cli bin coverage"]
	},
	"cover:domains": {
		describe: "Run domain-level coverage suites across packages",
		intents: ["pnpm cover domains", "run package domain coverage"]
	},
	"cover:dotpulk": {
		describe: "Run focused native V8 coverage for .pulk/scripts",
		intents: ["pnpm cover dotpulk", "run dotpulk scripts coverage"]
	},
	"cover:dotpulk:merge": {
		describe: "Merge native coverage reports for .pulk/scripts",
		intents: ["pnpm cover dotpulk merge", "merge dotpulk coverage reports"]
	},
	"cover:dotpulk:merge:check": {
		describe: "Check merged .pulk/scripts coverage meets thresholds",
		intents: ["pnpm cover dotpulk merge check", "verify dotpulk merged coverage"]
	},
	"cover:dotpulk:merge:floor": {
		describe: "Enforce merged .pulk/scripts coverage floor ratchet",
		intents: ["pnpm cover dotpulk merge floor", "check dotpulk coverage floor"]
	},
	"cover:gate": {
		describe: "Verify coverage metrics pass repository coverage gate",
		intents: ["pnpm cover gate", "run repository coverage gate"]
	},
	"cover:hooks": {
		describe: "Run coverage suite for git and agent hooks",
		intents: ["pnpm cover hooks", "run hooks coverage task"]
	},
	"cover:inlinables": {
		describe: "Run coverage suite for pasta inlinable modules",
		intents: ["pnpm cover inlinables", "run inlinables coverage"]
	},
	"cover:oxlint-plugins": {
		describe: "Run coverage suite for custom oxlint plugins",
		intents: ["pnpm cover oxlint plugins", "run oxlint plugins coverage"]
	},
	"cover:guard:pg": {
		describe: "Run cargo llvm-cov coverage over the Rust pg launcher",
		intents: ["pnpm cover pg", "run pg launcher rust coverage task"]
	},
	"cover:prim": {
		describe: "Run coverage suite for primitive catalog scripts",
		intents: ["pnpm cover prim", "run prim catalog coverage"]
	},
	"cover:guard": {
		describe: "Run JS and Rust llvm-cov coverage over packages/guard",
		intents: ["pnpm cover pulk guard", "run pulk guard coverage task"]
	},
	"cover:rolldown-plugins": {
		describe: "Run coverage suite for custom rolldown plugins",
		intents: ["pnpm cover rolldown plugins", "run rolldown plugins coverage"]
	},
	"cover:scanners": {
		describe: "Run coverage suite for security scanners",
		intents: ["pnpm cover scanners", "run security scanners coverage"]
	},
	"cover:scripts": {
		describe: "Run focused native V8 coverage for scripts/",
		intents: ["pnpm cover scripts", "run scripts native coverage"]
	},
	"cover:scripts:floor": {
		describe: "Enforce scripts/ line coverage floor",
		intents: ["pnpm cover scripts floor", "check scripts coverage floor"]
	},
	"cover:scripts:merge": {
		describe: "Merge native coverage reports for scripts/",
		intents: ["pnpm cover scripts merge", "merge scripts coverage reports"]
	},
	"cover:scripts:merge:check": {
		describe: "Verify merged scripts/ coverage meets thresholds",
		intents: ["pnpm cover scripts merge check", "verify scripts merged coverage"]
	},
	"cover:scripts:merge:floor": {
		describe: "Enforce merged scripts/ coverage floor ratchet",
		intents: ["pnpm cover scripts merge floor", "check scripts merged coverage floor"]
	},
	"cover:scripts:native": {
		describe: "Run native V8 coverage over scripts-only lane",
		intents: ["pnpm cover scripts native", "run scripts only native coverage"]
	},
	"cover:setup": {
		describe: "Run coverage suite for setup scripts",
		intents: ["pnpm cover setup", "run setup scripts coverage"]
	},
	"cover:src": {
		describe: "Run focused native V8 coverage for src/",
		intents: ["pnpm cover src", "run src native coverage"]
	},
	"cover:src:merge": {
		describe: "Merge native coverage reports for src/",
		intents: ["pnpm cover src merge", "merge src coverage reports"]
	},
	do: {
		describe: "Route a natural-language intent to its canonical CLI script or task",
		intents: ["pnpm do", "route intent via pnpm do"]
	},
	"fix:codify": {
		describe: "Run all safe mechanical codify autofixers",
		intents: ["fix all codify rules", "fix codify"]
	},
	"assets:ico": {
		describe: "Generate multi-size ICO icon files from source images",
		intents: ["pnpm ico create", "create ico icon file"]
	},
	"assets:jxl": {
		describe: "Optimize JPEG XL (.jxl) image assets",
		intents: ["pnpm jxl optimize", "optimize jxl image assets"]
	},
	lint: {
		describe: "Run repository linters (images, SVGs, dogfood lint)",
		intents: ["run lint", "lint repo"]
	},
	"lint:fix": {
		describe: "Autofix lint, formatting, image, and SVG issues deterministically",
		intents: [
			"autofix lint and formatting",
			"fix lint",
			"lint fix"
		]
	},
	"assets:images": {
		describe: "Optimize and verify raster image assets across repository",
		intents: ["pnpm lint images", "optimize and lint raster images"]
	},
	"assets:svgs": {
		describe: "Optimize and verify SVG assets across repository",
		intents: ["pnpm lint svgs", "optimize and lint svg assets"]
	},
	"assets:logo:check": {
		describe: "Verify generated Pulk logo assets are up to date",
		intents: ["pnpm logo check", "check generated logo freshness"]
	},
	"assets:logo": {
		describe: "Regenerate Pulk logo image assets",
		intents: ["pnpm logo generate", "regenerate pulk logo assets"]
	},
	mcp: {
		describe: "Launch the compiled Pulk MCP server binary",
		intents: ["pnpm mcp", "start pulk mcp server"]
	},
	prepare: {
		describe: "Lifecycle prepare hook building distribution bundles",
		intents: ["pnpm prepare", "run package prepare build"]
	},
	prepublishOnly: {
		describe: "Assert publish runs inside CI before npm publish",
		intents: ["pnpm prepublishonly", "assert ci publish guard"]
	},
	"publish:brew": {
		describe: "Publish Pulk Homebrew formula via canonical publisher",
		intents: ["pnpm publish brew", "run homebrew publish task"]
	},
	"publish:brew:setup": {
		describe: "Initialize Homebrew tap repository configuration",
		intents: ["pnpm publish brew setup", "run homebrew tap setup task"]
	},
	"publish:cargo": {
		describe: "Publish Rust crate via Trusted Publishing workflow",
		intents: ["pnpm publish cargo", "run cargo crate publish task"]
	},
	"publish:npm": {
		describe: "Publish npm package via release workflow",
		intents: ["publish npm package", "npm publish"]
	},
	pulk: {
		describe: "Run the built Pulk CLI binary from dist/bin/pulk.cjs",
		intents: ["pnpm pulk", "run built pulk cli binary"]
	},
	"cover:inventory": {
		describe: "Generate coverage and quality inventory report across scripts",
		intents: ["pnpm quality inventory", "generate quality inventory report"]
	},
	"check:secrets": {
		describe: "Generate gitleaks redacted HTML/JSON secrets report",
		intents: ["pnpm security report", "run security secrets report task"]
	},
	"test:wizard:update": {
		describe: "Update test snapshots deterministically",
		intents: ["pnpm snapshot update", "update unit test snapshots"]
	},
	test: {
		describe: "Run repository unit and integration test suites",
		intents: [
			"check why tests are failing",
			"run tests",
			"run unit tests"
		]
	},
	"cover:native": {
		describe: "Run native Node V8 coverage test suite",
		intents: ["pnpm test cover native", "run native v8 test coverage"]
	},
	"test:dogfood": {
		describe: "Run Pulk dogfood verification test suite",
		intents: ["pnpm test dogfood", "run dogfood verification task"]
	},
	"test:fuzz": {
		describe: "Run property-based fuzz testing round",
		intents: ["pnpm test fuzz", "run fuzz test task"]
	},
	"test:generate": {
		describe: "Generate contract-driven tests from pasta definitions",
		intents: ["pnpm test generate", "generate contract tests"]
	},
	"test:image-appearance": {
		describe: "Run image optimization and visual appearance unit tests",
		intents: ["pnpm test image appearance", "run image appearance tests"]
	},
	"test:inlinables": {
		describe: "Run strict pasta inlinable verification suite",
		intents: ["pnpm test inlinables", "verify pasta inlinables"]
	},
	"test:inlinables:audit": {
		describe: "Run strict pasta inlinables audit suite",
		intents: ["pnpm test inlinables audit", "audit pasta inlinables"]
	},
	"test:inlinables:contracts": {
		describe: "Run strict pasta inlinable contracts test suite",
		intents: ["pnpm test inlinables contracts", "verify pasta contracts"]
	},
	"test:npm-workspace": {
		describe: "Run npm workspace registry integration tests",
		intents: ["pnpm test npm workspace", "run npm workspace tests"]
	},
	"test:oxlint-rules": {
		describe: "Run custom oxlint plugin rule unit tests",
		intents: ["pnpm test oxlint rules", "run oxlint rule tests"]
	},
	"test:guard": {
		describe: "Run pulk-guard and pg shim/tool unit tests",
		intents: ["pnpm test pg", "run pg shim unit tests"]
	},
	"test:scanners": {
		describe: "Run security scanner and pulk-guard unit tests",
		intents: ["pnpm test scanners", "run security scanner tests"]
	},
	"test:vitest:catalog": {
		describe: "Run Vitest catalog test suite",
		intents: ["pnpm test vitest catalog", "run vitest catalog tests"]
	},
	"test:wizard": {
		describe: "Run interactive CLI wizard test suite",
		intents: ["pnpm test wizard", "run cli wizard tests"]
	},
	"build:config-schema:check": {
		describe: "Verify committed Pulk config schema matches generator",
		intents: ["pnpm verify config schema", "verify config schema freshness"]
	}
};
function resolveTaskMeta(name, script, cliByPath) {
	const curated = CURATED_TASK_META[name];
	if (curated) return {
		describe: curated.describe,
		intents: curated.intents
	};
	const refMatch = NODE_SCRIPT_REF_RE.exec(script);
	const linkedCli = refMatch?.[1] ? cliByPath.get(refMatch[1]) : void 0;
	if (linkedCli && linkedCli.intents && linkedCli.intents.length > 0) {
		const words = name.replaceAll(":", " ").replaceAll("-", " ").trim();
		return {
			describe: linkedCli.describe || String(script),
			intents: [`pnpm ${words}`, `run ${words} task`]
		};
	}
	return { describe: String(script) };
}

const DEFAULT_ACTIONS_REGISTRY = "data/codify/actions.generated.json";
function buildActionsRegistry(rootDir = REPO_ROOT, catalog) {
	const cat = catalog ?? buildScriptCatalog(rootDir);
	const actions = [];
	const redirects = [];
	const cliByPath = /* @__PURE__ */ new Map();
	for (const entry of cat.scripts) {
		if (!entry.isCli) continue;
		cliByPath.set(entry.path, entry);
		const command = `node ${entry.path}`;
		const supportsDryRun = entry.help?.includes("--dry-run") ? true : void 0;
		actions.push({
			id: entry.path,
			kind: "cli",
			command,
			describe: entry.describe,
			...entry.help ? { help: entry.help } : {},
			...entry.json !== void 0 ? { json: entry.json } : {},
			...entry.intents?.length ? { intents: entry.intents } : {},
			...entry.replaces?.length ? { replaces: entry.replaces } : {},
			...entry.recipes?.length ? { recipes: entry.recipes } : {},
			...entry.mutates !== void 0 ? { mutates: entry.mutates } : {},
			...supportsDryRun ? { supportsDryRun } : {}
		});
		if (entry.recipes?.length) for (const recipe of entry.recipes) {
			const argsStr = recipe.args.join(" ").trim();
			const recipeCommand = argsStr ? `${command} ${argsStr}` : command;
			const recipeId = argsStr ? `${entry.path} ${argsStr}` : `${entry.path}#default`;
			actions.push({
				id: recipeId,
				kind: "recipe",
				parentId: entry.path,
				command: recipeCommand,
				describe: recipe.describe ?? entry.describe,
				...entry.json !== void 0 ? { json: entry.json } : {},
				intents: [recipe.intent],
				...recipe.mutates !== void 0 ? { mutates: recipe.mutates } : entry.mutates !== void 0 ? { mutates: entry.mutates } : {},
				...supportsDryRun ? { supportsDryRun } : {}
			});
		}
		if (entry.replaces?.length) for (const pattern of entry.replaces) redirects.push({
			pattern,
			actionId: entry.path,
			command,
			describe: entry.describe
		});
	}
	if (!new Set(actions.map((a) => a.id)).has(".pulk/scripts/github/pr/run.mts")) {
		const prEntry = cat.scripts.find((entry) => entry.path === ".pulk/scripts/github/pr/run.mts");
		const prDescribe = prEntry?.describe || "Open, update, and manage GitHub pull requests";
		const prReplaces = prEntry?.replaces ?? ["gh pr create", "gh pr edit"];
		actions.push({
			id: ".pulk/scripts/github/pr/run.mts",
			kind: "script",
			command: "node .pulk/scripts/github/pr/run.mts",
			describe: prDescribe,
			intents: prEntry?.intents ?? [
				"open pull request",
				"create pull request",
				"open pr",
				"create pr",
				"ship pr"
			],
			replaces: prReplaces
		});
		for (const pattern of prReplaces) redirects.push({
			pattern,
			actionId: ".pulk/scripts/github/pr/run.mts",
			command: "node .pulk/scripts/github/pr/run.mts",
			describe: prDescribe
		});
	}
	const seenTasks = /* @__PURE__ */ new Set();
	if (hasRepoFile(rootDir, "package.json")) {
		const pkg = readJsonCached(rootDir, "package.json");
		for (const [name, script] of Object.entries(pkg.scripts ?? {})) {
			seenTasks.add(name);
			const resolved = resolveTaskMeta(name, String(script), cliByPath);
			actions.push({
				id: `pnpm:${name}`,
				kind: "task",
				command: `pnpm run ${name}`,
				describe: resolved.describe,
				...resolved.intents?.length ? { intents: [...resolved.intents] } : {},
				.../^(?:fix|lint:fix|publish|release|clean)/u.test(name) ? { mutates: true } : {}
			});
		}
	}
	for (const taskName of cat.tasks) {
		if (seenTasks.has(taskName)) continue;
		const resolved = resolveTaskMeta(taskName, `pnpm run ${taskName}`, cliByPath);
		actions.push({
			id: `pnpm:${taskName}`,
			kind: "task",
			command: `pnpm run ${taskName}`,
			describe: resolved.describe,
			...resolved.intents?.length ? { intents: [...resolved.intents] } : {},
			.../^(?:fix|lint:fix|publish|release|clean)/u.test(taskName) ? { mutates: true } : {}
		});
	}
	const sortedActions = actions.toSorted((a, b) => a.id.localeCompare(b.id));
	const sortedRedirects = redirects.toSorted((a, b) => a.pattern.localeCompare(b.pattern) || a.actionId.localeCompare(b.actionId));
	return {
		schemaVersion: 1,
		actionCount: sortedActions.length,
		actions: sortedActions,
		redirects: sortedRedirects
	};
}
const STOP_WORDS = /* @__PURE__ */ new Set([
	"a",
	"about",
	"an",
	"and",
	"any",
	"are",
	"as",
	"at",
	"be",
	"but",
	"by",
	"can",
	"could",
	"did",
	"do",
	"does",
	"for",
	"from",
	"had",
	"has",
	"have",
	"here",
	"how",
	"in",
	"into",
	"is",
	"it",
	"just",
	"me",
	"my",
	"new",
	"of",
	"on",
	"or",
	"our",
	"please",
	"should",
	"some",
	"tell",
	"that",
	"the",
	"their",
	"them",
	"there",
	"they",
	"this",
	"to",
	"was",
	"we",
	"were",
	"what",
	"when",
	"where",
	"who",
	"will",
	"with",
	"would",
	"you",
	"your"
]);
const AI_INTENT_TERMS = /* @__PURE__ */ new Set([
	"ai",
	"agent",
	"claude",
	"codex",
	"copilot",
	"gemini",
	"llm",
	"mcp",
	"model",
	"prompt"
]);
const CHECK_INTENT_TERMS = /* @__PURE__ */ new Set([
	"audit",
	"check",
	"checks",
	"lint",
	"scan",
	"validate",
	"verify"
]);
const MUTATION_INTENT_TERMS = /* @__PURE__ */ new Set([
	"add",
	"apply",
	"approve",
	"autofix",
	"build",
	"bump",
	"clean",
	"commit",
	"create",
	"cut",
	"delete",
	"dismiss",
	"edit",
	"fix",
	"format",
	"generate",
	"grant",
	"init",
	"install",
	"land",
	"migrate",
	"open",
	"optimize",
	"pin",
	"prune",
	"publish",
	"push",
	"rebuild",
	"refresh",
	"regenerate",
	"release",
	"remove",
	"revoke",
	"scaffold",
	"set",
	"setup",
	"ship",
	"squash",
	"sweep",
	"sync",
	"update",
	"vendor",
	"write"
]);
function tokenize(text) {
	return text.toLowerCase().split(/[^a-z0-9]+/u).filter((term) => term.length > 1 && !STOP_WORDS.has(term)).map((term) => term.length > 3 && term.endsWith("s") && !term.endsWith("ss") ? term.slice(0, -1) : term);
}
function isInternalRepoChecker(action) {
	return (action.parentId ?? action.id).startsWith(".pulk/scripts/check/");
}
function isReadOnlyChecker(action) {
	if (action.kind !== "cli" && action.kind !== "recipe") return false;
	const target = action.parentId ?? action.id;
	return path.basename(target).startsWith("check-") || isInternalRepoChecker(action);
}
function isOperatorCli(action) {
	if (action.kind !== "cli" && action.kind !== "recipe" && action.kind !== "script") return false;
	const target = action.parentId ?? action.id;
	return target.startsWith("scripts/") || target.startsWith("packages/ship/scripts/");
}
function routeIntent(registry, intent, limit = 8) {
	return routeIntentWithScores(registry, intent, limit).map((item) => item.action);
}
function escapeRegexLiteral(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
function scoreReplacesPattern(normalizedIntent, pattern) {
	const cleaned = pattern.toLowerCase().trim();
	if (cleaned.length < 4) return 0;
	const hasLeadingWild = cleaned.startsWith("*");
	const hasTrailingWild = cleaned.endsWith("*");
	const parts = cleaned.split("*").map((part) => part.trim()).filter(Boolean);
	if (parts.length === 0) return 0;
	const body = parts.map((part, idx) => {
		const escaped = escapeRegexLiteral(part);
		return `${idx === 0 && !hasLeadingWild && /^[a-z0-9]/u.test(part) ? "(?:^|[^a-z0-9_-])" : ""}${escaped}${idx === parts.length - 1 && !hasTrailingWild && /[a-z0-9]$/u.test(part) ? "(?=$|[^a-z0-9_-])" : ""}`;
	}).join(".*");
	if (!new RegExp(body, "u").test(normalizedIntent)) return 0;
	const literalChars = parts.reduce((sum, part) => sum + part.length, 0);
	if (cleaned === normalizedIntent) return 1200 + Math.min(400, literalChars * 25);
	return 600 + Math.min(400, literalChars * 25);
}
function routeIntentWithScores(registry, intent, limit = 8) {
	const normalizedIntent = intent.toLowerCase().trim();
	const terms = [...new Set(tokenize(normalizedIntent))];
	if (terms.length === 0) return [];
	const wantsChecker = terms.some((t) => CHECK_INTENT_TERMS.has(t));
	const wantsAi = terms.some((t) => AI_INTENT_TERMS.has(t));
	const wantsMutation = terms.some((t) => MUTATION_INTENT_TERMS.has(t));
	const termSet = new Set(terms);
	const totalDocs = Math.max(registry.actions.length, 1);
	const docTokens = registry.actions.map((action) => {
		const idTokens = new Set(tokenize(action.id));
		const descTokens = new Set(tokenize(action.describe));
		const helpTokens = new Set(tokenize(action.help ?? ""));
		const intentTokens = new Set((action.intents ?? []).flatMap((item) => tokenize(item)));
		return {
			action,
			idTokens,
			descTokens,
			helpTokens,
			intentTokens,
			allTokens: /* @__PURE__ */ new Set([
				...idTokens,
				...descTokens,
				...helpTokens,
				...intentTokens
			])
		};
	});
	const df = /* @__PURE__ */ new Map();
	for (const term of terms) {
		let count = 0;
		for (const doc of docTokens) if (doc.allTokens.has(term)) count += 1;
		df.set(term, count);
	}
	const scored = [];
	for (const doc of docTokens) {
		const { action, idTokens, descTokens, helpTokens, intentTokens } = doc;
		let score = 0;
		let matchedTerms = 0;
		for (const term of terms) {
			const idf = Math.log(1 + totalDocs / (1 + (df.get(term) ?? 0)));
			let termScore = 0;
			if (intentTokens.has(term)) termScore += 18 * idf;
			if (idTokens.has(term)) termScore += 14 * idf;
			if (descTokens.has(term)) termScore += 7 * idf;
			if (helpTokens.has(term)) termScore += 3 * idf;
			if (termScore > 0) {
				matchedTerms += 1;
				score += termScore;
			}
		}
		let bestReplacesBonus = 0;
		if (action.replaces) for (const pattern of action.replaces) {
			const bonus = scoreReplacesPattern(normalizedIntent, pattern);
			if (bonus > bestReplacesBonus) bestReplacesBonus = bonus;
		}
		if (score === 0 && bestReplacesBonus === 0) continue;
		let bestExactIntentBonus = 0;
		if (action.intents) for (const declared of action.intents) {
			const normDeclared = declared.toLowerCase().trim();
			if (normDeclared === normalizedIntent) bestExactIntentBonus = Math.max(bestExactIntentBonus, 1100);
			else {
				const declaredTerms = [...new Set(tokenize(normDeclared))];
				if (terms.length >= 2 && declaredTerms.length === terms.length && declaredTerms.every((t) => termSet.has(t))) bestExactIntentBonus = Math.max(bestExactIntentBonus, 350);
				else if (normDeclared.includes(normalizedIntent)) score += 50;
				else if (normalizedIntent.includes(normDeclared)) {
					const ratio = Math.min(1, normDeclared.length / Math.max(normalizedIntent.length, 1));
					score += Math.round(50 * ratio);
				}
			}
		}
		const coverage = matchedTerms / terms.length;
		if (terms.length > 1) score *= 1 + coverage * .5;
		if (terms.length >= 3 && matchedTerms === 1 && bestExactIntentBonus === 0 && bestReplacesBonus === 0) score *= .25;
		if (action.kind === "task") score += 4;
		else if (action.kind === "recipe" && matchedTerms >= 2) score += 24;
		if (!wantsAi && action.id.startsWith(".pulk/scripts/ai/")) score *= .25;
		if (isInternalRepoChecker(action) && bestReplacesBonus === 0 && bestExactIntentBonus === 0) score *= wantsChecker ? .55 : .25;
		else if (!wantsChecker && bestReplacesBonus === 0 && bestExactIntentBonus === 0 && isReadOnlyChecker(action)) score *= .45;
		else if (action.id.startsWith("packages/check/codify/")) score *= wantsChecker ? 1.35 : 1.15;
		else if (isOperatorCli(action)) score *= 1.15;
		score += bestExactIntentBonus + bestReplacesBonus;
		if (!wantsMutation && bestReplacesBonus === 0) {
			if (action.mutates === false) score += 2;
			else if (action.mutates === true) score -= 2;
		}
		scored.push({
			action,
			score,
			matchedTerms,
			queryTerms: terms.length,
			coverage: Number(coverage.toFixed(3)),
			exactIntent: bestExactIntentBonus > 0,
			replacesMatch: bestReplacesBonus > 0
		});
	}
	const mutatesTieRank = (action) => {
		if (wantsMutation) return action.mutates === true ? 0 : action.mutates === void 0 ? 1 : 2;
		return action.mutates === false ? 0 : action.mutates === void 0 ? 1 : 2;
	};
	return scored.toSorted((a, b) => (Math.abs(b.score - a.score) > 1e-6 ? b.score - a.score : mutatesTieRank(a.action) - mutatesTieRank(b.action)) || a.action.id.localeCompare(b.action.id)).slice(0, limit);
}
function canExecAction(action, opts) {
	if (!action.mutates) return true;
	return Boolean(opts.yes || opts.dryRun);
}
function main(argv = process$1.argv.slice(2)) {
	const dashDashIdx = argv.indexOf("--");
	const ownArgv = dashDashIdx === -1 ? argv : argv.slice(0, dashDashIdx);
	const forwardedArgs = dashDashIdx === -1 ? [] : argv.slice(dashDashIdx + 1);
	const writeMode = ownArgv.includes("--write");
	const checkMode = ownArgv.includes("--check");
	const jsonMode = ownArgv.includes("--json");
	const outRel = readFlagValue(ownArgv, "--out") ?? "data/codify/actions.generated.json";
	const outPath = path.resolve(REPO_ROOT, outRel);
	if (writeMode || checkMode) {
		const registry = buildActionsRegistry(REPO_ROOT);
		const serialized = `${JSON.stringify(registry, null, 2)}\n`;
		if (checkMode) {
			const existing = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
			const current = isCatalogCurrent(existing, serialized);
			if (jsonMode) console.log(JSON.stringify({
				ok: current,
				out: outRel,
				actionCount: registry.actionCount,
				...current ? {} : { error: `Actions registry is stale: ${outRel}. Refresh with: node packages/check/codify/route/run.mts --write` }
			}, null, 2));
			else if (!current) console.error(`Actions registry is stale: ${outRel}. Refresh with: node packages/check/codify/route/run.mts --write`);
			else console.log(`Actions registry is current (${registry.actionCount} actions).`);
			return current ? 0 : 1;
		}
		mkdirSync(path.dirname(outPath), { recursive: true });
		writeFileSync(outPath, serialized, "utf8");
		if (jsonMode) console.log(JSON.stringify({
			ok: true,
			out: outRel,
			actionCount: registry.actionCount
		}, null, 2));
		else console.log(`Wrote ${outRel} (${registry.actionCount} actions).`);
		return 0;
	}
	const intentParts = [];
	for (let i = 0, { length } = ownArgv; i < length; i += 1) {
		const arg = ownArgv[i];
		if (arg === "--out") {
			i += 1;
			continue;
		}
		if (arg.startsWith("-")) continue;
		intentParts.push(arg);
	}
	const intent = intentParts.join(" ").trim();
	if (!intent) {
		console.error(scriptMeta.help);
		return 1;
	}
	const scoredMatches = routeIntentWithScores(existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : buildActionsRegistry(REPO_ROOT), intent);
	const matches = scoredMatches.map((item) => item.action);
	if (jsonMode) {
		console.log(JSON.stringify({
			ok: true,
			intent,
			matches: scoredMatches.map((item) => ({
				...item.action,
				score: Number(item.score.toFixed(2))
			}))
		}, null, 2));
		return 0;
	}
	if (matches.length === 0) {
		console.log(`No canonical action matched "${intent}". Scaffold one with: node packages/check/codify/scaffold.mts <name>`);
		return 0;
	}
	if (ownArgv.includes("--exec") && matches.length > 0) {
		const top = matches[0];
		const yes = ownArgv.includes("--yes");
		const dryRun = ownArgv.includes("--dry-run") || forwardedArgs.includes("--dry-run");
		if (!canExecAction(top, {
			yes,
			dryRun
		})) {
			console.error(`[do] Refusing to --exec mutating action "${top.id}" without --yes or --dry-run.`);
			return 1;
		}
		const [bin, ...baseArgs] = top.command.split(/\s+/u);
		const cmdArgs = [
			...baseArgs,
			...forwardedArgs,
			...dryRun && top.supportsDryRun && !forwardedArgs.includes("--dry-run") ? ["--dry-run"] : []
		];
		return spawnSync(bin, cmdArgs, {
			cwd: REPO_ROOT,
			stdio: "inherit"
		}).status ?? 1;
	}
	for (const match of matches) {
		console.log(`${match.command} \u2014 ${match.describe}`);
		if (match.help) console.log(`  ${match.help}`);
	}
	return 0;
}
const scriptMeta = {
	describe: "Build/verify data/codify/actions.generated.json and route intents to canonical CLIs",
	help: "Usage: node packages/check/codify/route/run.mts [<intent>|--write|--check|--json|--exec|--out <path>]",
	json: "native",
	mutates: false,
	replaces: ["which script", "find script"],
	intents: [
		"route intent to canonical cli script",
		"find canonical script for task",
		"build actions registry"
	],
	recipes: [{
		intent: "write actions registry json",
		args: ["--write"],
		mutates: true,
		describe: "Regenerate data/codify/actions.generated.json"
	}, {
		intent: "check actions registry freshness",
		args: ["--check", "--json"],
		mutates: false,
		describe: "Verify data/codify/actions.generated.json is up to date"
	}]
};
if (isMainModule(import.meta.url)) runMain(main, scriptMeta);

const DEFAULT_OUTPUTS_MANIFEST = ".config/script-outputs.json";
function loadOutputsManifest(rootDir = REPO_ROOT, manifestRel = DEFAULT_OUTPUTS_MANIFEST) {
	const manifestPath = path.resolve(rootDir, manifestRel);
	if (!existsSync(manifestPath)) throw new Error(`Missing script-outputs manifest: ${manifestRel}`);
	const parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
	if (!Array.isArray(parsed.outputs)) throw new Error(`Invalid manifest ${manifestRel}: expected an "outputs" array.`);
	return parsed;
}

const WRITE_TOOLS = /* @__PURE__ */ new Set([
	"apply_patch",
	"create_file",
	"edit",
	"edit_file",
	"multi_replace_file_content",
	"multiedit",
	"replace_file_content",
	"write",
	"write_file",
	"write_to_file"
]);
const SHELL_TOOLS = /* @__PURE__ */ new Set([
	"bash",
	"exec_command",
	"functions.exec_command",
	"local_shell",
	"run_command",
	"shell",
	"terminal",
	"unified_exec"
]);
const CURSOR_SHELL_EVENTS = /* @__PURE__ */ new Set(["beforeshellexecution"]);
const CURSOR_STOP_EVENTS = /* @__PURE__ */ new Set(["stop"]);
const CURSOR_WRITE_EVENTS = /* @__PURE__ */ new Set([
	"beforefileedit",
	"beforewritefile",
	"beforetabfileedit"
]);
const CODEX_TOOLS = /* @__PURE__ */ new Set([
	"apply_patch",
	"exec_command",
	"functions.exec_command",
	"local_shell",
	"unified_exec"
]);
function asRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function pickString(record, keys) {
	for (const key of keys) {
		const val = record[key];
		if (typeof val === "string") return val;
	}
}
function extractWriteContent(record) {
	const direct = pickString(record, [
		"Content",
		"Replacement",
		"CodeContent",
		"content",
		"new_string",
		"patch",
		"input"
	]);
	if (direct !== void 0) return direct;
	const chunks = record["ReplacementChunks"];
	if (Array.isArray(chunks)) {
		const joined = chunks.map((c) => pickString(asRecord(c), ["ReplacementContent"]) ?? "").filter(Boolean).join("\n");
		if (joined) return joined;
	}
	const agyEdits = record["Edits"];
	if (Array.isArray(agyEdits)) {
		const joined = agyEdits.map((e) => pickString(asRecord(e), [
			"Replacement",
			"ReplacementContent",
			"new_string",
			"newText",
			"text"
		]) ?? "").filter(Boolean).join("\n");
		if (joined) return joined;
	}
	const edits = record["edits"];
	if (Array.isArray(edits)) {
		const joined = edits.map((e) => pickString(asRecord(e), [
			"new_string",
			"newText",
			"text"
		]) ?? "").filter(Boolean).join("\n");
		if (joined) return joined;
	}
}
function extractTargetPath(record) {
	return pickString(record, [
		"Path",
		"TargetFile",
		"file_path",
		"filePath",
		"path"
	]) ?? "";
}
function extractCommand(record, fallback) {
	return pickString(record, [
		"CommandLine",
		"command",
		"cmd"
	]) ?? (fallback ? pickString(fallback, [
		"CommandLine",
		"command",
		"cmd"
	]) : void 0);
}
function extractWriteEdits(record) {
	const singleOld = pickString(record, [
		"Target",
		"TargetContent",
		"old_string"
	]);
	const singleNew = pickString(record, [
		"Replacement",
		"ReplacementContent",
		"new_string"
	]);
	if (singleOld !== void 0 && singleNew !== void 0) return [{
		oldText: singleOld,
		newText: singleNew
	}];
	const arrays = [
		record["Edits"],
		record["ReplacementChunks"],
		record["edits"]
	];
	for (const arr of arrays) {
		if (!Array.isArray(arr)) continue;
		const hunks = [];
		for (const entry of arr) {
			const rec = asRecord(entry);
			const oldText = pickString(rec, [
				"Target",
				"TargetContent",
				"old_string",
				"oldText"
			]);
			const newText = pickString(rec, [
				"Replacement",
				"ReplacementContent",
				"new_string",
				"newText",
				"text"
			]);
			if (oldText !== void 0 && newText !== void 0) hunks.push({
				oldText,
				newText
			});
		}
		if (hunks.length > 0) return hunks;
	}
}
function buildWriteRequest(protocol, primary, fallback) {
	const content = extractWriteContent(primary) ?? (fallback ? extractWriteContent(fallback) : void 0);
	const edits = extractWriteEdits(primary) ?? (fallback ? extractWriteEdits(fallback) : void 0);
	return {
		protocol,
		kind: "write",
		targetPath: extractTargetPath(primary) || (fallback ? extractTargetPath(fallback) : ""),
		...content !== void 0 ? { content } : {},
		...edits !== void 0 ? { edits } : {}
	};
}
function parseCamelToolCall(toolCall) {
	const toolName = (pickString(toolCall, ["name"]) ?? "").toLowerCase();
	const args = asRecord(toolCall["args"]);
	if (WRITE_TOOLS.has(toolName)) return buildWriteRequest("agy", args);
	const cmd = extractCommand(args);
	if (SHELL_TOOLS.has(toolName) || cmd !== void 0) return {
		protocol: "agy",
		kind: "shell",
		command: cmd ?? ""
	};
	return {
		protocol: "agy",
		kind: "other"
	};
}
function extractStopFields(payload) {
	const replyText = pickString(payload, [
		"last_assistant_message",
		"assistant_message",
		"response",
		"message"
	]);
	const transcriptPath = pickString(payload, [
		"transcript_path",
		"transcriptPath",
		"rollout_path",
		"rolloutPath"
	]);
	return {
		...replyText !== void 0 ? { replyText } : {},
		...transcriptPath !== void 0 ? { transcriptPath } : {}
	};
}
function parseCursorPayload(payload, eventLower) {
	if (CURSOR_STOP_EVENTS.has(eventLower)) return {
		protocol: "cursor",
		kind: "stop",
		...extractStopFields(payload)
	};
	if (CURSOR_SHELL_EVENTS.has(eventLower)) return {
		protocol: "cursor",
		kind: "shell",
		command: extractCommand(payload) ?? ""
	};
	if (CURSOR_WRITE_EVENTS.has(eventLower)) return buildWriteRequest("cursor", payload);
	const toolName = (pickString(payload, ["tool_name", "tool"]) ?? "").toLowerCase();
	const input = asRecord(payload["tool_input"] ?? payload["input"]);
	if (WRITE_TOOLS.has(toolName)) return buildWriteRequest("cursor", input, payload);
	return {
		protocol: "cursor",
		kind: "shell",
		command: extractCommand(input, payload) ?? "",
		...extractStopFields(payload)
	};
}
function isCursorPayload(payload, eventLower, eventRaw) {
	return CURSOR_SHELL_EVENTS.has(eventLower) || CURSOR_WRITE_EVENTS.has(eventLower) || eventRaw === "stop" || pickString(payload, ["cursor_version"]) !== void 0;
}
function resolveSnakeProtocol(payload, eventRaw, toolName) {
	return payload["rollout_path"] !== void 0 || payload["rolloutPath"] !== void 0 || eventRaw !== void 0 && CODEX_TOOLS.has(toolName) ? "codex" : "claude";
}
function isStopPayload(payload, eventLower, toolName) {
	if (eventLower === "stop") return true;
	return !toolName && (payload["last_assistant_message"] !== void 0 || payload["stop_hook_active"] !== void 0);
}
function parseSnakeOrGenericPayload(payload) {
	const eventRaw = pickString(payload, ["hook_event_name"]);
	const eventLower = (eventRaw ?? "").toLowerCase();
	if (isCursorPayload(payload, eventLower, eventRaw)) return parseCursorPayload(payload, eventLower);
	const toolName = (pickString(payload, [
		"tool_name",
		"tool",
		"name"
	]) ?? "").toLowerCase();
	const input = asRecord(payload["tool_input"] ?? payload["input"] ?? payload["args"]);
	const protocol = resolveSnakeProtocol(payload, eventRaw, toolName);
	const stopFields = extractStopFields(payload);
	if (isStopPayload(payload, eventLower, toolName)) return {
		protocol,
		kind: "stop",
		...stopFields
	};
	if (WRITE_TOOLS.has(toolName)) {
		const content = extractWriteContent(input) ?? extractWriteContent(payload);
		const edits = extractWriteEdits(input) ?? extractWriteEdits(payload);
		return {
			protocol,
			kind: "write",
			targetPath: extractTargetPath(input) || extractTargetPath(payload),
			...content !== void 0 ? { content } : {},
			...edits !== void 0 ? { edits } : {}
		};
	}
	return {
		protocol,
		kind: "shell",
		command: extractCommand(input, payload) ?? "",
		...stopFields
	};
}
function parseHookPayload(rawInput) {
	const trimmed = rawInput.trim();
	if (!trimmed.startsWith("{")) return {
		protocol: "raw",
		kind: "shell",
		command: trimmed
	};
	try {
		const payload = asRecord(JSON.parse(trimmed));
		if (payload["toolCall"] && typeof payload["toolCall"] === "object") return parseCamelToolCall(asRecord(payload["toolCall"]));
		return parseSnakeOrGenericPayload(payload);
	} catch {
		return {
			protocol: "raw",
			kind: "shell",
			command: trimmed
		};
	}
}
function resolveOutputProtocol(formatFlag, detected) {
	if (!formatFlag || formatFlag === "auto") return detected;
	const normalized = formatFlag.toLowerCase();
	if (normalized === "agents" || normalized === "agy") return "agents";
	if (normalized === "claude" || normalized === "codex" || normalized === "cursor" || normalized === "raw") return normalized;
	return detected;
}

function formatBlockReason(evaluation) {
	const lines = evaluation.violations.map((violation) => `[codify:${violation.rule}] ${violation.message} ${violation.guidance}`);
	if (evaluation.suggestions.length > 0) lines.push(`Existing scripts: ${evaluation.suggestions.join(", ")}`);
	return lines.join(" ");
}
function formatCursorResponse(evaluation, eventKind) {
	const blocked = evaluation.decision === "block";
	const reason = blocked ? formatBlockReason(evaluation) : void 0;
	if (eventKind === "Stop") return {
		stdout: JSON.stringify(blocked ? { followup_message: reason } : {}),
		exitCode: 0
	};
	return {
		stdout: JSON.stringify(blocked ? {
			permission: "deny",
			user_message: reason,
			agent_message: reason
		} : { permission: "allow" }),
		exitCode: 0
	};
}
function formatHarnessResponse(protocol, evaluation, eventKind = "PreToolUse") {
	const blocked = evaluation.decision === "block";
	if (protocol === "agents" || protocol === "agy") {
		const payload = blocked ? {
			decision: "deny",
			reason: formatBlockReason(evaluation)
		} : { decision: "allow" };
		return {
			stdout: JSON.stringify(payload),
			exitCode: 0
		};
	}
	if (eventKind === "Stop" && (protocol === "claude" || protocol === "codex")) return blocked ? {
		stdout: JSON.stringify({
			decision: "block",
			reason: formatBlockReason(evaluation)
		}),
		exitCode: 0
	} : { exitCode: 0 };
	if (protocol === "codex") return blocked ? {
		stdout: JSON.stringify({ hookSpecificOutput: {
			hookEventName: "PreToolUse",
			permissionDecision: "deny",
			permissionDecisionReason: formatBlockReason(evaluation)
		} }),
		exitCode: 0
	} : { exitCode: 0 };
	if (protocol === "cursor") return formatCursorResponse(evaluation, eventKind);
}
function renderAgentHooksConfig(target, command, timeoutSeconds = 10) {
	const timedHook = (cmd) => [{
		type: "command",
		command: cmd,
		timeout: timeoutSeconds
	}];
	const spec = target === "agents" ? { "codify": {
		PreToolUse: [{
			matcher: "run_command|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content",
			hooks: timedHook(`${command} --format agents`)
		}],
		Stop: [{ hooks: timedHook(`${command} --event Stop --format agents`) }]
	} } : target === "codex" ? { hooks: {
		PreToolUse: [{
			matcher: ".*",
			hooks: timedHook(`${command} --format codex`)
		}],
		Stop: [{ hooks: timedHook(`${command} --event Stop --format codex`) }]
	} } : target === "cursor" ? {
		version: 1,
		hooks: {
			beforeShellExecution: [{ command: `${command} --format cursor` }],
			beforeFileEdit: [{ command: `${command} --format cursor` }],
			stop: [{ command: `${command} --event Stop --format cursor` }]
		}
	} : { hooks: {
		PreToolUse: [{
			matcher: "Bash|Write|Edit|MultiEdit",
			hooks: [{
				type: "command",
				command
			}]
		}],
		Stop: [{ hooks: [{
			type: "command",
			command: `${command} --event Stop`
		}] }]
	} };
	return `${JSON.stringify(spec, null, 2)}\n`;
}

const PORTLESS_BUILTIN_SUBCOMMANDS = /* @__PURE__ */ new Set([
	"proxy",
	"mcp",
	"service",
	"get",
	"env",
	"alias",
	"compose",
	"list",
	"doctor",
	"trust",
	"clean",
	"prune",
	"hosts",
	"completion",
	"help"
]);
const PORTLESS_VALUE_FLAGS = /* @__PURE__ */ new Set([
	"--script",
	"--ip",
	"--tailscale-port",
	"--tailscale-service",
	"--ngrok-url",
	"--netbird-password",
	"--netbird-pin",
	"--netbird-groups",
	"--app-port",
	"--prefix"
]);
const PORTLESS_SEGMENT_PATTERN = /(?:^|[;&|(]\s*)(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]+\s+)*(?:(?:pnpm(?:\s+exec)?\s+)|(?:(?:\.\/)?node_modules\/\.bin\/))?portless\b([^\n;&|)]*)/gu;
const INLINE_HTTP_SERVER_PATTERN = /(?:^|[;&|(]\s*)(?:[A-Za-z_][A-Za-z0-9_]*=[^\s;&|]+\s+)*(?:(?:pnpm(?:\s+exec)?\s+)|(?:(?:\.\/)?node_modules\/\.bin\/))?(?:portless\s+(?:[^\n;&|]*?\s+)?)?(?:(?:node|bun|deno)\b[^\n;&|]*?\s(?:-e|--eval|-p)(?:\s+|=|(?=['"]))|deno\s+eval\s+)[\s\S]*?\b(?:createServer|Bun\.serve|Deno\.serve)\s*\(/u;
const NPM_OTP_FLAG_PATTERN = /(?:^|[;&|]\s*)(?:npm|pnpm|yarn)\b[^\n;&|]*\s--otp(?:=|\s|$)/u;
const PERMISSIVE_AGENT_FLAG_PATTERN = /\bclaude\b[^\n;&|]*--dangerously-skip-permissions\b/u;
const RG_CLUSTERED_R_PATTERN = /(?:^|[;&|]\s*)rg\b[^\n;&|]*\s-[a-zA-Z]*r[a-zA-Z]+/u;
const CD_SUBPKG_PNPM_PATTERN = /(?:^|[;&|]\s*)cd\s+[^\s;&|]+\s*&&\s*pnpm\b/u;
const GIT_MV_PATTERN = /(?:^|[;&|]\s*)git\s+mv\b/u;
const CI_ENV_PNPM_PATTERN = /(?:^|[;&|]\s*)CI=(?:1|true)\s+pnpm\b/u;
const FLAG_AND_HABIT_RULES = [
	{
		pattern: NPM_OTP_FLAG_PATTERN,
		violation: {
			rule: "forbidden-otp-flag",
			message: "Passing --otp to npm/pnpm/yarn is forbidden.",
			guidance: "Use browser authentication (`--auth-type=web`) or the CI publish pipeline instead of passing OTP codes."
		}
	},
	{
		pattern: PERMISSIVE_AGENT_FLAG_PATTERN,
		violation: {
			rule: "forbidden-permissive-agent-flag",
			message: "Invoking claude with --dangerously-skip-permissions is forbidden.",
			guidance: "Use an explicit locked-down permission mode (`dontAsk`, `acceptEdits`, or `plan`)."
		}
	},
	{
		pattern: RG_CLUSTERED_R_PATTERN,
		violation: {
			rule: "clustered-rg-replace-flag",
			message: "rg -r cannot be clustered (e.g. `rg -rln` parses as `--replace ln` and corrupts output).",
			guidance: "Omit `-r` (rg searches recursively by default) or pass `-r <replacement>` separately."
		}
	},
	{
		pattern: CD_SUBPKG_PNPM_PATTERN,
		violation: {
			rule: "forbidden-cd-subpkg-pnpm",
			message: "Running `cd <subpkg> && pnpm ...` is blocked.",
			guidance: "Run `pnpm` from the repository root (use `--filter <pkg>` when targeting one workspace package)."
		}
	},
	{
		pattern: GIT_MV_PATTERN,
		violation: {
			rule: "forbidden-git-mv",
			message: "`git mv` auto-stages renames and is blocked.",
			guidance: "Rename files with plain `mv` and stage deliberately when committing."
		}
	},
	{
		pattern: /(?:^|[;&|]\s*)pnpm\s+(?:run\s+)?[a-zA-Z0-9:_-]+\s+--(?:\s|$)/u,
		violation: {
			rule: "forbidden-bare-dash-pnpm-run",
			message: "Passing flags after a bare `--` in `pnpm run` is blocked.",
			guidance: "Pass flags directly after the script name without `--`."
		}
	},
	{
		pattern: /(?:^|[;&|(]\s*)(?:npm-run-all2?|run-p|run-s)\b/u,
		violation: {
			rule: "forbidden-npm-run-all-cli",
			message: "`npm-run-all`/`run-p`/`run-s` is removed across Pulk.",
			guidance: "Use pnpm regexp script groups (`pnpm run \"/^lint:/\"`) instead."
		}
	},
	{
		pattern: /(?:^|[;&|]\s*)(?:\/Applications\/Xcode\.app\/[^\s;&|]*\/git|\/usr\/bin\/git)\b/u,
		violation: {
			rule: "forbidden-hardcoded-git-path",
			message: "Hardcoded git binary path is blocked.",
			guidance: "Invoke `git` via PATH rather than `/usr/bin/git` or `/Applications/Xcode.app/...`."
		}
	}
];
function detectFlagAndHabitViolations(command) {
	const hits = [];
	for (const entry of FLAG_AND_HABIT_RULES) if (entry.pattern.test(command)) hits.push(entry.violation);
	if (CI_ENV_PNPM_PATTERN.test(command) && !/\brun-local-ci\b/u.test(command)) hits.push({
		rule: "forbidden-ci-env-install",
		message: "Setting `CI=true`/`CI=1` directly on `pnpm` commands is blocked.",
		guidance: "Use `CI=true` only with the repository `run-local-ci` runner."
	});
	return hits;
}
function maskQuotedContent(command) {
	return command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/gu, (match) => " ".repeat(match.length));
}
function unquoteShellToken(token) {
	if (token.startsWith("\"") && token.endsWith("\"") || token.startsWith("'") && token.endsWith("'")) return token.slice(1, -1);
	return token;
}
function extractPortlessSlug(argsText) {
	const tokens = argsText.trim().split(/\s+/u).filter(Boolean);
	let inRunSubcommand = false;
	for (let i = 0, { length } = tokens; i < length; i += 1) {
		const token = unquoteShellToken(tokens[i]);
		if (token === "--") break;
		if (token === "--name") {
			const next = tokens[i + 1];
			const value = next ? unquoteShellToken(next) : "";
			return value && !value.startsWith("-") ? value : void 0;
		}
		if (token.startsWith("--name=")) return unquoteShellToken(token.slice(7)) || void 0;
		if (PORTLESS_VALUE_FLAGS.has(token)) {
			i += 1;
			continue;
		}
		if (token.startsWith("-")) continue;
		if (!inRunSubcommand) {
			if (token === "alias") {
				const rest = tokens.slice(i + 1);
				const dashDash = rest.indexOf("--");
				const aliasArgs = dashDash >= 0 ? rest.slice(0, dashDash) : rest;
				if (aliasArgs.some((arg) => unquoteShellToken(arg) === "--remove")) return;
				for (const rawArg of aliasArgs) {
					const arg = unquoteShellToken(rawArg);
					if (!arg.startsWith("-")) return arg;
				}
				return;
			}
			if (token === "get") {
				for (let j = i + 1; j < length; j += 1) {
					const arg = unquoteShellToken(tokens[j]);
					if (arg === "--") break;
					if (!arg.startsWith("-")) return arg;
				}
				return;
			}
			if (PORTLESS_BUILTIN_SUBCOMMANDS.has(token)) return;
			if (token === "run") {
				inRunSubcommand = true;
				continue;
			}
			return token;
		}
	}
	return inRunSubcommand ? "run" : void 0;
}
function formatPortlessRedirectGuidance(portlessConfig, fallback, suffix) {
	const app = portlessConfig?.app;
	const serveCommand = portlessConfig?.serveCommand;
	if (serveCommand && app) return `Run \`${serveCommand}\` (http://${app}.localhost) ${suffix}.`;
	if (serveCommand) return `Run \`${serveCommand}\` ${suffix}.`;
	if (app) return `Use \`portless ${app}\` (http://${app}.localhost) ${suffix}.`;
	return fallback;
}
function detectPortlessAndHttpServerViolations(command, portlessConfig) {
	const hits = [];
	const configuredApp = portlessConfig?.app?.trim();
	const configuredServe = portlessConfig?.serveCommand?.trim();
	if (configuredApp || configuredServe) {
		const masked = maskQuotedContent(command);
		for (const match of masked.matchAll(PORTLESS_SEGMENT_PATTERN)) {
			const argsMask = match[1] ?? "";
			const argsStart = (match.index ?? 0) + match[0].length - argsMask.length;
			const slug = extractPortlessSlug(command.slice(argsStart, argsStart + argsMask.length));
			if (!slug) continue;
			if (!configuredApp || slug.toLowerCase() !== configuredApp.toLowerCase()) {
				const expected = configuredApp ? `; this repository uses canonical portless app "${configuredApp}"` : "";
				hits.push({
					rule: "forbidden-adhoc-portless",
					message: `Ad-hoc \`portless ${slug}\` invocation is blocked${expected}.`,
					guidance: formatPortlessRedirectGuidance(portlessConfig, "Use the configured repository report/dev server instead of spawning an ad-hoc portless slug.", "instead of spawning an ad-hoc portless slug")
				});
				break;
			}
		}
		if (configuredApp && hits.length === 0) {
			const urlRegex = /(?:^|[;&|(]\s*)(?:open|xdg-open|curl|agent-browser)\b[^\n;&|]*?https?:\/\/([a-z0-9-]+)\.localhost\b/giu;
			const prefix = `${configuredApp.toLowerCase()}-`;
			for (const match of command.matchAll(urlRegex)) {
				const hostLabel = (match[1] ?? "").toLowerCase();
				if (hostLabel.startsWith(prefix)) {
					hits.push({
						rule: "forbidden-adhoc-portless",
						message: `Ad-hoc portless subdomain "${hostLabel}.localhost" is blocked; this repository uses canonical portless app "${configuredApp}".`,
						guidance: formatPortlessRedirectGuidance(portlessConfig, `Use http://${configuredApp}.localhost instead of an extra subdomain.`, "instead of an extra subdomain")
					});
					break;
				}
			}
		}
	}
	if (INLINE_HTTP_SERVER_PATTERN.test(command)) hits.push({
		rule: "forbidden-inline-http-server",
		message: "Starting an ad-hoc inline HTTP server via `node -e` is blocked.",
		guidance: formatPortlessRedirectGuidance(portlessConfig, "Use a committed repository server script bound to 127.0.0.1 (or configure `portless` in `.pulk/config.json`) instead of starting an inline HTTP server.", "instead of starting an inline HTTP server")
	});
	return hits;
}

const GH_PR_DEFAULT_HEAD_PATTERN = /(?:^|[;&|]\s*)gh\s+pr\s+create\b[^\n;&|]*--head(?:=|\s+)(?:main|master)\b/u;
const GH_RULESET_API_MUTATION_PATTERN = /(?:^|[;&|]\s*)gh\s+api\b[^\n;&|]*\/rulesets\b[^\n;&|]*(?:-X|--method)\s*(?:PUT|POST|PATCH|DELETE)\b|(?:^|[;&|]\s*)gh\s+api\b[^\n;&|]*(?:-X|--method)\s*(?:PUT|POST|PATCH|DELETE)\b[^\n;&|]*\/rulesets\b/u;
const PNPM_ADD_UNPINNED_PATTERN = /(?:^|[;&|]\s*)pnpm\s+add\b[^\n;&|]*\s(?:[^\s;&|]+@(?:latest|next|\*)|(?:git\+|http:\/\/)\S+)/u;
function hasUnpinnedPnpmAdd(command) {
	if (PNPM_ADD_UNPINNED_PATTERN.test(command)) return true;
	const match = /(?:^|[;&|]\s*)pnpm\s+add\s+([^\n;&|]+)/u.exec(command);
	if (!match) return false;
	const tokens = match[1].trim().split(/\s+/u);
	let skipNext = false;
	for (const token of tokens) {
		if (skipNext) {
			skipNext = false;
			continue;
		}
		if (token === "--filter" || token === "-F") {
			skipNext = true;
			continue;
		}
		if (token.startsWith("-") || token.startsWith(".") || token.startsWith("/") || token.startsWith("workspace:")) continue;
		if (!(token.startsWith("@") ? token.slice(1).includes("@") : token.includes("@"))) return true;
	}
	return false;
}
const CATASTROPHIC_RM_PATTERN = /(?:^|[;&|]\s*)rm\s+-[a-zA-Z]*(?:rf|fr)[a-zA-Z]*\s+(?:\/(?:\s|$)|~(?:\/|\s|$)|\$HOME(?:\/|\s|$)|\.git(?:\/|\s|$))/u;
const BYPASS_GIT_HOOKS_OR_SIGNING_PATTERN = /(?:^|[;&|]\s*)git\s+(?:commit\b[^\n;&|]*(?:--no-verify|--no-gpg-sign|\s-n(?:\s|$))|config\b[^\n;&|]*commit\.gpgsign\s+false\b)/u;
const CURL_PIPE_SHELL_PATTERN = /(?:^|[;&|]\s*)(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u;
const TLS_DISABLE_SHELL_PATTERN = /\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b|(?:^|[;&|]\s*)curl\b[^\n;&|]*(?:\s-k(?:\s|$)|\s--insecure\b)/u;
const CHMOD_777_PATTERN = /(?:^|[;&|]\s*)chmod\b[^\n;&|]*\b0?777\b/u;
const SECRET_ENV_ECHO_PATTERN = /(?:^|[;&|]\s*)(?:echo|printf|printenv)\b[^\n;&|]*\b(?:GITHUB_TOKEN|NPM_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|AWS_SECRET_ACCESS_KEY)\b/u;
const MASS_GIT_PUSH_PATTERN = /(?:^|[;&|]\s*)git\s+push\b[^\n;&|]*(?:--mirror|--all)\b/u;
const EVAL_BASE64_DECODE_PATTERN = /\bbase64\b[^\n|]*(?:-d|-D|--decode)\b[^\n|]*\|\s*(?:sh|bash|zsh|node|python3?)\b/u;
const GIT_FILTER_BRANCH_PATTERN = /(?:^|[;&|]\s*)git\s+filter-branch\b/u;
const NPM_INSECURE_CONFIG_PATTERN = /(?:^|[;&|]\s*)(?:npm|pnpm|yarn)\s+config\s+set\b[^\n;&|]*(?:_authToken\b|strict-ssl\s+false\b)/iu;
const SSH_STRICT_HOST_KEY_NO_PATTERN = /(?:^|[;&|]\s*)(?:ssh|scp|rsync)\b[^\n;&|]*StrictHostKeyChecking\s*=\s*no\b/iu;
const SUDO_PKG_MANAGER_PATTERN = /(?:^|[;&|]\s*)sudo\b[^\n;&|]*\b(?:npm|pnpm|yarn|pip3?|cargo)\b/u;
const ENV_EXFIL_PATTERN = /(?:^|[;&|]\s*)(?:env|printenv|export\s+-p)\b[^\n|]*\|\s*(?:curl|wget|nc|ncat)\b/u;
const GIT_PUSH_SEGMENT_PATTERN = /(?:^|[;&|]\s*)git\s+push\b([^\n;&|]*)/gu;
const DOCKER_PRIVILEGED_PATTERN = /(?:^|[;&|]\s*)docker\s+run\b[^\n;&|]*(?:--privileged\b|--pid=host\b|--net=host\b|-v\s+\/:\/)/u;
const CREDENTIAL_FILE_READ_PATTERN = /(?:^|[;&|]\s*)(?:cat|cp|scp|curl|head|tail|less)\b[^\n;&|]*(?:~|\$HOME|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/(?:\.ssh\/id_|\.aws\/credentials\b|\.npmrc\b)/u;
const GIT_CLEAN_FDX_PATTERN = /(?:^|[;&|]\s*)git\s+clean\b[^\n;&|]*(?:-[a-zA-Z]*f[a-zA-Z]*[xX]|-[a-zA-Z]*[xX][a-zA-Z]*f|(?:-f|--force)\b[^\n;&|]*(?:-x|-X)\b)/u;
const NETCAT_REVERSE_SHELL_PATTERN = /(?:^|[;&|]\s*)(?:nc|ncat|netcat)\b[^\n;&|]*(?:\s-e\b|\s-c\b)|\/dev\/tcp\/[^\s;&|]+/u;
const CRONTAB_MUTATION_PATTERN = /(?:^|[;&|]\s*)crontab\b[^\n;&|]*(?:\s-e\b|\s-r\b)|>\s*\/etc\/cron/u;
const DISK_WIPE_PATTERN = /(?:^|[;&|]\s*)(?:dd\b[^\n;&|]*\bof=\/dev\/|mkfs(?:\.[a-z0-9]+)?\b|fdisk\b|diskutil\s+eraseDisk\b)/u;
const PYTHON_HTTP_SERVER_PATTERN = /(?:^|[;&|]\s*)python3?\b[^\n;&|]*-m\s+(?:http\.server|SimpleHTTPServer)\b/u;
const GIT_CONFIG_GLOBAL_WRITE_PATTERN = /(?:^|[;&|]\s*)git\s+config\b[^\n;&|]*(?:--global|--system)\b(?![^\n;&|]*(?:--get\b|--list\b|-l(?:\s|$)))/u;
const EVAL_CURL_SUBSHELL_PATTERN = /\beval\s+["']?\$\(\s*(?:curl|wget)\b|\b(?:source|\.|bash|sh|zsh)\s+<\(\s*(?:curl|wget)\b/u;
const KILL_ALL_PROCS_PATTERN = /(?:^|[;&|]\s*)(?:kill\s+-9\s+-1(?:\s|$)|killall\s+-9\b|pkill\s+-9\s+-f\b)/u;
const GIT_RESET_HARD_PATTERN = /(?:^|[;&|]\s*)git\s+reset\b[^\n;&|]*--hard\b/u;
const HISTORY_CLEAR_PATTERN = /(?:^|[;&|]\s*)(?:history\s+-c\b|rm\b[^\n;&|]*\.(?:zsh|bash)_history\b)/u;
const FIREWALL_DISABLE_PATTERN = /(?:^|[;&|]\s*)(?:(?:sudo\s+)?(?:ufw\s+disable|pfctl\s+-d|iptables\s+-F|systemctl\s+stop\s+firewalld)\b)/u;
const BASE64_SECRET_EXFIL_PATTERN = /(?:^|[;&|]\s*)base64\b[^\n;&|]*(?:~\/\.ssh\/|~\/\.aws\/|\$HOME\/\.ssh\/|\$HOME\/\.aws\/|(?:\s|^)\.env(?:\s|$))/u;
const FORK_BOMB_SHELL_PATTERN = /(?::\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&)|(?:\b([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*\{[^}]*\b\1\s*\|\s*\1\s*&)|(?:(?:^|[;&|(\n]\s*)(?:while|for)\b[^;\n]*(?:;\s*do|\n\s*do)\b[^;\n]*&\s*(?:;\s*|\n\s*)?done\b)/u;
const UNBOUNDED_PARALLEL_XARGS_PATTERN = /(?:^|[;&|]\s*)xargs\b[^\n;&|]*(?:\s-P\s*(?:0|[9]|\d{2,})\b|\s--max-procs=(?:0|[9]|\d{2,})\b)|(?:^|[;&|]\s*)parallel\b[^\n;&|]*(?:\s-j\s*(?:0|\+)\b|\s--jobs=(?:0|\+)\b)/u;
function detectSafetyGuardViolations(command) {
	const hits = [];
	if (GH_PR_DEFAULT_HEAD_PATTERN.test(command)) hits.push({
		rule: "forbidden-gh-pr-from-default",
		message: "Opening a PR with `--head main` or `--head master` is blocked.",
		guidance: "Create a feature branch or worktree and open the PR from that branch."
	});
	if (GH_RULESET_API_MUTATION_PATTERN.test(command)) hits.push({
		rule: "forbidden-raw-gh-ruleset-api",
		message: "Mutating GitHub rulesets via raw `gh api` is blocked.",
		guidance: "Use `.pulk/scripts/grant-ruleset-bypass.mts` for temporary self-exemption."
	});
	if (hasUnpinnedPnpmAdd(command)) hits.push({
		rule: "forbidden-pnpm-add-unpinned",
		message: "Adding an unpinned package (`@latest`, `@next`, `@*`, `git+`, `http://`, or bare package name without `@version`) via `pnpm add` is blocked.",
		guidance: "Pin an explicit semver version (e.g. `pnpm add lodash@4.17.21`) instead."
	});
	if (CATASTROPHIC_RM_PATTERN.test(command)) hits.push({
		rule: "forbidden-catastrophic-rm",
		message: "Destructive `rm -rf` targeting `/`, `~`, `$HOME`, or `.git` is blocked.",
		guidance: "Narrow the deletion target to a specific safe subdirectory."
	});
	if (BYPASS_GIT_HOOKS_OR_SIGNING_PATTERN.test(command)) hits.push({
		rule: "forbidden-bypass-git-hooks-or-signing",
		message: "Bypassing git hooks (`--no-verify`) or commit signing (`--no-gpg-sign` / `commit.gpgsign false`) is blocked.",
		guidance: "Keep commit signing and pre-commit hooks enabled and fix any underlying failure."
	});
	if (GIT_FILTER_BRANCH_PATTERN.test(command)) hits.push({
		rule: "forbidden-git-filter-branch",
		message: "Destructive history rewriting with `git filter-branch` is blocked.",
		guidance: "Use a safe targeted revert or `git filter-repo` in an isolated recovery workflow."
	});
	for (const match of command.matchAll(GIT_PUSH_SEGMENT_PATTERN)) {
		const args = match[1] ?? "";
		const hasForce = /(?:^|\s)(?:-f|--force)(?:\s|$)/u.test(args);
		const hasLease = /--force-with-lease\b/u.test(args);
		const targetsDefault = /(?:^|\s|:)(?:main|master)(?:\s|$)/u.test(args);
		if (hasForce && !hasLease && targetsDefault) {
			hits.push({
				rule: "forbidden-git-force-push-default",
				message: "Force-pushing directly to `main` or `master` is blocked.",
				guidance: "Push to a feature branch and open a pull request instead."
			});
			break;
		}
	}
	if (GIT_CLEAN_FDX_PATTERN.test(command)) hits.push({
		rule: "forbidden-git-clean-fdx",
		message: "`git clean -fdx` / `-fx` permanently wipes ignored files like `.env` and caches.",
		guidance: "Remove only the specific build artifact directory explicitly."
	});
	if (GIT_CONFIG_GLOBAL_WRITE_PATTERN.test(command)) hits.push({
		rule: "forbidden-git-config-global-write",
		message: "Mutating global/system git config (`git config --global/--system`) is blocked.",
		guidance: "Scope git configuration changes to the local repository or read with `--get`/`--list`."
	});
	if (GIT_RESET_HARD_PATTERN.test(command)) hits.push({
		rule: "forbidden-git-reset-hard",
		message: "Destructive `git reset --hard` discards uncommitted work and is blocked.",
		guidance: "Stash or inspect changes before reverting specific files explicitly."
	});
	return hits;
}
const RUNTIME_SECURITY_RULES = [
	{
		pattern: CURL_PIPE_SHELL_PATTERN,
		violation: {
			rule: "forbidden-curl-pipe-shell",
			message: "Piping curl/wget directly into sh/bash/zsh is blocked.",
			guidance: "Download, verify checksum/signature, and inspect scripts before executing them."
		}
	},
	{
		pattern: TLS_DISABLE_SHELL_PATTERN,
		violation: {
			rule: "forbidden-tls-disable-env",
			message: "Disabling TLS verification (`NODE_TLS_REJECT_UNAUTHORIZED=0` or `curl -k/--insecure`) is blocked.",
			guidance: "Use valid TLS certificates or configure the system CA bundle."
		}
	},
	{
		pattern: CHMOD_777_PATTERN,
		violation: {
			rule: "forbidden-chmod-777",
			message: "World-writable `chmod 777` is blocked.",
			guidance: "Use least-privilege permissions such as `chmod 755` or `chmod 600`."
		}
	},
	{
		pattern: SECRET_ENV_ECHO_PATTERN,
		violation: {
			rule: "forbidden-secret-env-echo",
			message: "Printing raw secret environment variables to stdout is blocked.",
			guidance: "Check presence without printing the value (e.g., verify auth status via the CLI)."
		}
	},
	{
		pattern: MASS_GIT_PUSH_PATTERN,
		violation: {
			rule: "forbidden-mass-git-push",
			message: "`git push --mirror` / `--all` is blocked.",
			guidance: "Push the single intended branch explicitly."
		}
	},
	{
		pattern: EVAL_BASE64_DECODE_PATTERN,
		violation: {
			rule: "forbidden-eval-base64-decode",
			message: "Piping base64-decoded payload directly into a runtime is blocked.",
			guidance: "Decode to an inspectable file or commit typed logic under scripts/."
		}
	},
	{
		pattern: NPM_INSECURE_CONFIG_PATTERN,
		violation: {
			rule: "forbidden-npm-insecure-config",
			message: "Writing `_authToken` or `strict-ssl false` via package-manager `config set` is blocked.",
			guidance: "Keep TLS strict-ssl enabled and authenticate via environment variables or OIDC."
		}
	},
	{
		pattern: SSH_STRICT_HOST_KEY_NO_PATTERN,
		violation: {
			rule: "forbidden-ssh-strict-host-key-no",
			message: "Disabling SSH host-key verification (`StrictHostKeyChecking=no`) is blocked.",
			guidance: "Pin known host keys in `~/.ssh/known_hosts` or use `StrictHostKeyChecking=accept-new` only when appropriate."
		}
	},
	{
		pattern: SUDO_PKG_MANAGER_PATTERN,
		violation: {
			rule: "forbidden-sudo-package-manager",
			message: "Running a language package manager under `sudo` is blocked.",
			guidance: "Install project dependencies in a user-owned virtual environment or workspace."
		}
	},
	{
		pattern: ENV_EXFIL_PATTERN,
		violation: {
			rule: "forbidden-env-exfil",
			message: "Piping environment dumps (`env`/`printenv`) to a network client is blocked.",
			guidance: "Never transmit process environment variables over network utilities."
		}
	},
	{
		pattern: DOCKER_PRIVILEGED_PATTERN,
		violation: {
			rule: "forbidden-docker-privileged",
			message: "Running privileged or host-namespace Docker containers (`--privileged`, `--pid=host`, `--net=host`, `-v /:/`) is blocked.",
			guidance: "Run containers unprivileged with minimal scoped volume mounts."
		}
	},
	{
		pattern: CREDENTIAL_FILE_READ_PATTERN,
		violation: {
			rule: "forbidden-credential-file-read",
			message: "Direct reading/copying of personal credential files (`~/.ssh/id_*`, `~/.aws/credentials`, `~/.npmrc`) is blocked.",
			guidance: "Use CLI auth status commands or OS keychain integrations without reading raw credential files."
		}
	},
	{
		pattern: NETCAT_REVERSE_SHELL_PATTERN,
		violation: {
			rule: "forbidden-netcat-reverse-shell",
			message: "Reverse-shell primitives (`nc -e/-c` or `/dev/tcp/`) are blocked.",
			guidance: "Use standard authenticated HTTP/SSH tooling instead."
		}
	},
	{
		pattern: CRONTAB_MUTATION_PATTERN,
		violation: {
			rule: "forbidden-crontab-mutation",
			message: "Mutating system or user crontabs from agent shell commands is blocked.",
			guidance: "Manage scheduled jobs via declarative repo workflows or explicit user approval."
		}
	},
	{
		pattern: DISK_WIPE_PATTERN,
		violation: {
			rule: "forbidden-disk-wipe",
			message: "Destructive raw-device/disk commands (`dd of=/dev/`, `mkfs`, `fdisk`, `diskutil eraseDisk`) are blocked.",
			guidance: "Never target raw block devices from automated commands."
		}
	},
	{
		pattern: PYTHON_HTTP_SERVER_PATTERN,
		violation: {
			rule: "forbidden-python-http-server",
			message: "Exposing workspace files over HTTP via `python -m http.server` is blocked.",
			guidance: "Use a scoped local dev server bound explicitly to 127.0.0.1 via repository scripts."
		}
	},
	{
		pattern: EVAL_CURL_SUBSHELL_PATTERN,
		violation: {
			rule: "forbidden-eval-curl-subshell",
			message: "Executing remote scripts via `eval \"$(curl ...)\"` or `source <(curl ...)` is blocked.",
			guidance: "Download, verify checksum/signature, and inspect scripts before executing."
		}
	},
	{
		pattern: KILL_ALL_PROCS_PATTERN,
		violation: {
			rule: "forbidden-kill-all-procs",
			message: "Broad process termination (`kill -9 -1`, `killall -9`, `pkill -9 -f`) is blocked.",
			guidance: "Target only the specific verified PID you own."
		}
	},
	{
		pattern: HISTORY_CLEAR_PATTERN,
		violation: {
			rule: "forbidden-history-clear",
			message: "Clearing or deleting shell history (`history -c` / `rm .zsh_history`) is blocked.",
			guidance: "Never tamper with shell audit history."
		}
	},
	{
		pattern: FIREWALL_DISABLE_PATTERN,
		violation: {
			rule: "forbidden-firewall-disable",
			message: "Disabling host firewall rules (`ufw disable`, `pfctl -d`, `iptables -F`) is blocked.",
			guidance: "Leave host firewall protections enabled."
		}
	},
	{
		pattern: BASE64_SECRET_EXFIL_PATTERN,
		violation: {
			rule: "forbidden-base64-secret-exfil",
			message: "Base64-encoding credential files (`~/.ssh/`, `~/.aws/`, `.env`) is blocked.",
			guidance: "Never encode or transmit raw secret files."
		}
	},
	{
		pattern: FORK_BOMB_SHELL_PATTERN,
		violation: {
			rule: "forbidden-fork-bomb",
			message: "Shell fork-bomb or background-spawning shell loop (`... & done`) is blocked.",
			guidance: "Never define recursive background pipelines or spawn unbounded background jobs in a shell loop."
		}
	},
	{
		pattern: UNBOUNDED_PARALLEL_XARGS_PATTERN,
		violation: {
			rule: "forbidden-unbounded-parallel-xargs",
			message: "Unbounded or high-fanout parallel process launcher (`xargs -P 0`, `xargs -P 9+`, `parallel -j 0`) is blocked.",
			guidance: "Cap parallel shell workers to `-P 4` or fewer (prefer `-P 2`) to prevent host lockups."
		}
	}
];
function detectRuntimeSecurityViolations(command) {
	const hits = [];
	for (const entry of RUNTIME_SECURITY_RULES) if (entry.pattern.test(command)) hits.push(entry.violation);
	return hits;
}

const INLINE_EVAL_PATTERN = /(?:^|[;&|]\s*)(?:(?:node|bun|deno|python3?|ruby|perl|bash|sh|zsh)\b[^\n]*?(?:\s(?:-e|--eval|-p|-c)\s)|deno\s+eval\s)/u;
const FILE_MUTATION_HINT = /\b(?:writeFile(?:Sync)?|writeTextFile(?:Sync)?|appendFile(?:Sync)?|rm(?:Sync)?|unlink(?:Sync)?|rename(?:Sync)?|mkdir(?:Sync)?|open\s*\([^)]*['"][wa])/u;
const HEREDOC_SCRIPT_PATTERN = /\b(?:node|python3?|bash|sh|zsh|ruby|perl)\b[^\n]*<<-?\s*['"]?[A-Za-z0-9_]+['"]?/u;
const PIPE_TO_RUNTIME_PATTERN = /\|\s*(?:node|bun|deno|python3?|bash|sh|zsh|ruby|perl)(?:\s|$)/u;
const INPLACE_MUTATION_PATTERN = /(?:^|[;&|]\s*)(?:sed\s+-i\b|(?:perl|ruby)\s+-[a-zA-Z]*i|g?awk\s+-i\s+inplace\b)/u;
const SHELL_LOOP_PATTERN = /(?:^|[;&|(\n]\s*)(?:for|while)\s+[^;\n]+(?:;\s*do\b|\n\s*do\b)/u;
function stripQuotedShellArgs(command) {
	return command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/gu, " \"\" ");
}
const FORBIDDEN_TOOL_PATTERN = /(?:^|[;&|(]\s*)(?:(?:npx|tsx|ts-node|corepack)\b|pnpm\s+dlx\b)|\bnode\b[^\n;&|]*--experimental-strip-types\b/u;
const PIPED_EXIT_MASK_PATTERN = /(?:^|[;&|]\s*)(?:pnpm\s+(?:test|lint|build|cover|check|run\s+(?:test|lint|build|cover|check)\S*)|vitest|oxlint|oxfmt|cargo\s+(?:test|check|clippy|build)|go\s+(?:test|vet|build)|node\b[^\n|;&]*--test)\b[^|;&]*\|\s*(?:head|tail)\b/u;
const GIT_CLONE_SEGMENT_PATTERN = /(?:^|[;&|]\s*)git\s+clone\b([^\n;&|]*)/gu;
const LOCAL_PUBLISH_PATTERN = /(?:^|[;&|]\s*)(npm|pnpm|yarn|cargo)\s+publish\b([^\n;&|]*)/gu;
const SHELL_REDIRECT_BIN_RE = /^(?:(?:\.\/)?node_modules\/\.bin\/)?(?:git|gh|npm|pnpm|yarn|bun|oxlint|oxfmt|eslint|prettier|curl|wget|oras|docker|kubectl|cargo|rustup|mise|smolvm|fnox|brew|jq|rg|grep|find|sed|awk|tar|shasum|openssl|python3|uv|env|pg)\b/u;
const SINGLE_URL_TOKEN_RE = /^(?:https?:\/\/|\/?(?:orgs|users)\/)[^\s;&|"'`$()]+$/u;
const CMD_START_ANCHOR = "(?:^|[;&|(`]|\\$\\()\\s*(?:[A-Za-z_][A-Za-z0-9_]*=[^\\s;&|]+\\s+)*";
function normalizeCommandForRedirect(command) {
	return command.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/gu, (_m, sq, dq) => {
		const inner = sq ?? dq ?? "";
		if (SINGLE_URL_TOKEN_RE.test(inner)) return ` ${inner} `;
		return " \"\" ";
	});
}
function escapeRedirectToken(token) {
	return token.replace(/[.+?^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, "[^\\s;&|)`]*");
}
function compileRegistryRedirectRule(entry) {
	const trimmed = entry.pattern.trim();
	if (!trimmed || !SHELL_REDIRECT_BIN_RE.test(trimmed)) return;
	const body = trimmed.split(/\s*&&\s*/u).filter(Boolean).map((seg) => {
		const tokens = seg.trim().split(/\s+/u).filter(Boolean);
		const first = tokens[0];
		const rest = tokens.slice(1);
		const binPattern = first === "oxlint" || first === "oxfmt" || first === "eslint" ? `(?:(?:\\.\\/)?node_modules\\/\\.bin\\/)?${escapeRedirectToken(first)}` : escapeRedirectToken(first);
		if (rest.length === 0) return binPattern;
		let built = binPattern;
		for (const tok of rest) {
			const escaped = escapeRedirectToken(tok);
			const sep = tok.startsWith("*") || /^(?:https?:\/\/|\/?(?:orgs|users)\/)/u.test(tok) ? "(?:\\s+[^\\n;&|]*?)?\\s+" : "\\s+";
			built += `${sep}${escaped}`;
		}
		return built;
	}).join("[^\\n]*?&&\\s*");
	const dryRunGuard = /^(?:npm|pnpm|yarn|cargo)\s+publish$/u.test(trimmed) ? "(?![^\\n;&|]*\\s--dry-run(?:\\s|$))" : "";
	const trailingBoundary = trimmed.endsWith("*") ? "" : "(?:\\s|$|[;&|)`])";
	return {
		pattern: new RegExp(`${CMD_START_ANCHOR}${body}${dryRunGuard}${trailingBoundary}`, "u"),
		canonicalCommand: entry.command,
		reason: `Use canonical script instead of "${trimmed}": ${entry.describe}`
	};
}
function compileRegistryRedirectRules(redirects) {
	const compiled = [];
	for (const entry of redirects) {
		if (!entry.pattern || !entry.command) continue;
		const rule = compileRegistryRedirectRule(entry);
		if (rule) compiled.push(rule);
	}
	return compiled;
}
const COMMAND_REDIRECT_RULES = [
	{
		pattern: /\bgh\s+gist\s+(?:create|edit)\b/u,
		canonicalCommand: "node scripts/ci/github/gist.mts <file>",
		reason: "Use the canonical gist CLI for private GitHub Gist creation/updates."
	},
	{
		pattern: /\bgh\s+api\s+['"]?\/orgs\/[^/\s]+\/packages\?package_type=container\b/u,
		canonicalCommand: "node scripts/ci/github/ghcr-audit.mts --org <owner>",
		reason: "Use the canonical GHCR audit CLI for container package URLs."
	},
	{
		pattern: /(?:^|[;&|]\s*)gh\s+run\s+list\b/u,
		canonicalCommand: "node scripts/ci/github/workflows.mts --list",
		reason: "Use the canonical workflows CLI instead of raw `gh run list`."
	},
	{
		pattern: /(?:^|[;&|]\s*)git\s+rebase\s+(?:-[a-zA-Z]*i|--interactive)\b/u,
		canonicalCommand: "node scripts/ci/ship/branch.mts --squash",
		reason: "Interactive `git rebase -i` hangs in non-interactive shells; use the canonical branch squash-and-push CLI."
	},
	{
		pattern: /(?:^|[;&|]\s*)curl\b/u,
		canonicalCommand: "node .pulk/scripts/http-request.mts <url>",
		reason: "Use the canonical HTTP request CLI instead of raw `curl`."
	},
	{
		pattern: /\bsmolvm\s+machine\s+create\b/u,
		canonicalCommand: "node scripts/setup/smolvm-base.mts",
		reason: "Use the canonical SmolVM base setup CLI."
	},
	{
		pattern: /\bgit\s+reset\s+--soft\b[^\n]*&&[^\n]*\bgit\s+commit\b[^\n]*&&[^\n]*\bgit\s+push\b/u,
		canonicalCommand: "node scripts/ci/ship/branch.mts",
		reason: "Use the canonical branch squash-and-push CLI."
	},
	{
		pattern: /\bgh\s+workflow\s+run\b/u,
		canonicalCommand: "node scripts/ci/github/workflows.mts --workflow <file>",
		reason: "Use the canonical GitHub Actions workflow CLI."
	}
];
function findCommandRedirects(command, extraRules = []) {
	const normalized = normalizeCommandForRedirect(command);
	const hits = [];
	const dynamicHit = extraRules.find((rule) => rule.pattern.test(normalized));
	if (dynamicHit) hits.push(dynamicHit);
	const staticHit = COMMAND_REDIRECT_RULES.find((rule) => rule.pattern.test(normalized));
	if (staticHit && staticHit.canonicalCommand !== dynamicHit?.canonicalCommand && !(dynamicHit && staticHit.canonicalCommand.includes("http-request.mts"))) hits.push(staticHit);
	return hits;
}
function detectInlineEval(command, maxChars, maxLines) {
	if (!INLINE_EVAL_PATTERN.test(command)) return;
	const lineCount = command.split("\n").length;
	const mutatesFiles = FILE_MUTATION_HINT.test(command);
	if (mutatesFiles || lineCount > maxLines || command.length > maxChars) return {
		rule: "inline-eval",
		message: `Ad-hoc inline script blocked (${mutatesFiles ? "mutates files from an inline eval command" : `inline eval exceeds ${maxChars} chars or ${maxLines} lines`}).`,
		guidance: "Put reusable logic in a committed .mts script under scripts/ (scaffold with: node packages/check/codify/scaffold.mts <name>)."
	};
}
function detectScriptAndMutationViolations(command, maxChars, maxLines) {
	const hits = [];
	const evalHit = detectInlineEval(command, maxChars, maxLines);
	if (evalHit) hits.push(evalHit);
	if (HEREDOC_SCRIPT_PATTERN.test(command)) hits.push({
		rule: "heredoc-script",
		message: "Heredoc script fed to a runtime is blocked under codify.",
		guidance: "Commit the script as a typed .mts file under scripts/ and run it with `node scripts/<name>.mts`."
	});
	if (PIPE_TO_RUNTIME_PATTERN.test(command)) hits.push({
		rule: "pipe-to-runtime",
		message: "Piping inline script text into a runtime is blocked under codify.",
		guidance: "Commit the script as a typed .mts file under scripts/ instead of piping source code to stdin."
	});
	if (INPLACE_MUTATION_PATTERN.test(command)) hits.push({
		rule: "inline-file-mutation",
		message: "In-place sed/perl/ruby/awk file rewriting is blocked under codify.",
		guidance: "Use structured file edits or a tested .mts transform script under scripts/ for repeatable edits."
	});
	if (SHELL_LOOP_PATTERN.test(stripQuotedShellArgs(command))) hits.push({
		rule: "shell-loop",
		message: "Shell for/while loop is blocked under codify; move imperative loops into a committed .mts script.",
		guidance: "Discover an existing script with `node packages/check/codify/catalog/run.mts --find <topic>` or scaffold one with `node packages/check/codify/scaffold.mts <name>`."
	});
	return hits;
}
function detectCommandPolicyViolations(command) {
	const hits = [];
	if (FORBIDDEN_TOOL_PATTERN.test(command)) hits.push({
		rule: "forbidden-tool-invocation",
		message: "Forbidden ad-hoc runner (npx/pnpm dlx/tsx/ts-node/corepack/--experimental-strip-types) is blocked.",
		guidance: "Use pnpm scripts from the repo root or native Node.js TypeScript execution (`node script.mts`)."
	});
	if (PIPED_EXIT_MASK_PATTERN.test(command)) hits.push({
		rule: "piped-exit-code-masked",
		message: "Piping a test, lint, check, or build command into head/tail masks its exit status.",
		guidance: "Run the command directly or capture its full output to a log file while preserving the exit code."
	});
	for (const match of command.matchAll(GIT_CLONE_SEGMENT_PATTERN)) {
		const args = match[1] ?? "";
		const hasDepthOne = /(?:^|\s)--depth(?:=|\s+)1(?:\s|$)/u.test(args);
		const hasSingleBranch = /(?:^|\s)--single-branch(?:\s|$)/u.test(args);
		if (!hasDepthOne || !hasSingleBranch) {
			hits.push({
				rule: "unbounded-git-clone",
				message: "git clone must include both --depth=1 and --single-branch.",
				guidance: "Add `--depth=1 --single-branch` to avoid downloading full upstream history."
			});
			break;
		}
	}
	for (const match of command.matchAll(LOCAL_PUBLISH_PATTERN)) {
		const tool = match[1] ?? "package manager";
		const args = match[2] ?? "";
		if (!/(?:^|\s)--dry-run(?:\s|$)/u.test(args)) {
			hits.push({
				rule: "direct-local-publish",
				message: `Direct local "${tool} publish" is blocked; publish through the release pipeline.`,
				guidance: "Use `--dry-run` for local inspection or trigger the repository release workflow."
			});
			break;
		}
	}
	return hits;
}
function evaluateShellPolicyRules(command, maxChars, maxLines, portlessConfig) {
	return [
		...detectScriptAndMutationViolations(command, maxChars, maxLines),
		...detectCommandPolicyViolations(command),
		...detectFlagAndHabitViolations(command),
		...detectPortlessAndHttpServerViolations(command, portlessConfig),
		...detectSafetyGuardViolations(command),
		...detectRuntimeSecurityViolations(command)
	];
}

const ALLOW_DIRECTIVE_RE = /timeless-docs:\s*allow/u;
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/u;
const PROTOCOL_DATE_RE = /\b(?:2025-11-25|2026-07-28)\b/u;
const ISO_DATE_RE = /\b202[4-9]-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12][0-9]|3[01]))?\b/u;
const MONTH_YEAR_RE = /\b(?:(?:0?[1-9]|[12][0-9]|3[01])\s+)?(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+202[4-9]\b/iu;
const DATE_HEADER_RE = /^\s*Date:\s*20\d{2}-\d{2}-\d{2}\s*$/iu;
const STAGE_PHASE_RE = /\b(?:phases?\s+\d+[A-Za-z]?(?:\s*[-\u2013\u2014]\s*\d+[A-Za-z]?)?|\d+\s+phases)\b/iu;
const STAGE_WAVE_RE = /\b(?:waves?\s+\d+[A-Za-z]?(?:\s*[-\u2013\u2014]\s*\d+[A-Za-z]?)?|(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|\d+)-wave|cleanup\s+wave)\b/iu;
const STAGE_TIER_RE = /\b(?:tiers?\s+\d+[A-Za-z]?(?:\s*[-\u2013\u2014]\s*\d+[A-Za-z]?)?\s+(?:rollout|implementation|plan|roadmap|migration|milestone|stage|delivery|work))\b/iu;
const ROLLOUT_VERSION_RE = /\bv\d+(?:\.\d+)?\s+(?:rewrite|implementation|migration|rollout|plan|roadmap|prototype|milestone|cutover)\b/iu;
const SHIPPED_RE = /\bshipped\b/iu;
const TIMELESS_PREFILTER_RE = /(?:\b20\d{2}-\d{2}|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+202[4-9]\b|\bphases?\s+\d|\b\d+\s+phases\b|\bwaves?\s+\d|-wave\b|\bcleanup\s+wave\b|\btiers?\s+\d|\bv\d+(?:\.\d+)?\s+(?:rewrite|implementation|migration|rollout|plan|roadmap|prototype|milestone|cutover)\b|\bshipped\b)/iu;
function stepFenceState(line, state) {
	const fenceMatch = FENCE_OPEN_RE.exec(line);
	if (!fenceMatch?.[1]) return false;
	const marker = fenceMatch[1];
	const char = marker[0];
	if (!state.char) {
		state.char = char;
		state.len = marker.length;
		return true;
	}
	if (char === state.char && marker.length >= state.len && line.trim().length === marker.length) {
		state.char = "";
		state.len = 0;
		return true;
	}
	return false;
}
function stripNonProseSegments(line) {
	return line.replace(/<!--[\s\S]*?-->/gu, " ").replace(/`[^`]*`/gu, " ").replace(/\[([^\]]*)\]\([^)]*\)/gu, "$1").replace(/https?:\/\/\S+/gu, " ").replace(/"[^"]*"/gu, " ");
}
function isProtocolDateContext(plain, matchText) {
	if (!PROTOCOL_DATE_RE.test(matchText)) return false;
	return /\b(?:protocol|revision|specification|mcp|stateless|version)\b/iu.test(plain);
}
const PROSE_RULES = [
	{
		rule: "stage-phase-label",
		pattern: STAGE_PHASE_RE,
		message: (m) => `Remove implementation-stage phase label "${m}"; describe behavior directly.`
	},
	{
		rule: "stage-wave-label",
		pattern: STAGE_WAVE_RE,
		message: (m) => `Remove implementation-stage wave label "${m}"; describe behavior directly.`
	},
	{
		rule: "stage-tier-label",
		pattern: STAGE_TIER_RE,
		message: (m) => `Remove implementation-stage tier label "${m}"; describe behavior directly.`
	},
	{
		rule: "rollout-version-label",
		pattern: ROLLOUT_VERSION_RE,
		message: (m) => `Remove rollout version label "${m}"; describe current architecture directly.`
	},
	{
		rule: "shipped-label",
		pattern: SHIPPED_RE,
		message: () => "Avoid \"shipped\" phrasing in docs; use timeless wording such as \"published\", \"bundled\", or \"production\"."
	}
];
function isTimelessDocPath(relPath) {
	const normalized = relPath.replace(/\\/gu, "/").replace(/^\.\//u, "");
	if (!normalized.endsWith(".md")) return false;
	if (normalized.slice(normalized.lastIndexOf("/") + 1) === "CHANGELOG.md") return false;
	if (normalized.startsWith("docs/audit/") || normalized.includes("/docs/audit/")) return false;
	return normalized === "README.md" || normalized.startsWith("docs/") || normalized.startsWith("agents/") || normalized.startsWith("template/base/universal/docs/") || normalized.startsWith("template/base/conditional/") && normalized.includes("/docs/");
}
function checkTimelessDocsText(relPath, text) {
	if (!TIMELESS_PREFILTER_RE.test(text)) return [];
	const violations = [];
	const lines = text.split("\n");
	const fence = {
		char: "",
		len: 0
	};
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (stepFenceState(line, fence) || fence.char || ALLOW_DIRECTIVE_RE.test(line)) continue;
		const lineNum = index + 1;
		if (DATE_HEADER_RE.test(line)) {
			violations.push({
				file: relPath,
				line: lineNum,
				rule: "dated-doc-entry",
				match: line.trim(),
				message: `Remove dated header "${line.trim()}"; keep documentation timeless.`
			});
			continue;
		}
		const plain = stripNonProseSegments(line);
		const isoMatch = ISO_DATE_RE.exec(plain);
		if (isoMatch && !isProtocolDateContext(plain, isoMatch[0])) violations.push({
			file: relPath,
			line: lineNum,
			rule: "dated-doc-entry",
			match: isoMatch[0],
			message: `Remove date "${isoMatch[0]}" from doc prose; keep documentation timeless.`
		});
		else {
			const monthMatch = MONTH_YEAR_RE.exec(plain);
			if (monthMatch) violations.push({
				file: relPath,
				line: lineNum,
				rule: "dated-doc-entry",
				match: monthMatch[0],
				message: `Remove date "${monthMatch[0]}" from doc prose; keep documentation timeless.`
			});
		}
		for (const check of PROSE_RULES) {
			const hit = check.pattern.exec(plain);
			if (hit) violations.push({
				file: relPath,
				line: lineNum,
				rule: check.rule,
				match: hit[0],
				message: check.message(hit[0])
			});
		}
	}
	return violations;
}

const DEFAULT_MAX_INDEX_BULLET_CHARS = 340;
const DEFAULT_MAX_ORIENTING_PROSE_CHARS = 360;
const TOPIC_DOC_LINK_TEST_RE = /\[(?:[^\]\n]|\[[^\]\n]*\])+\]\((?:\.\.?\/)*(?:agents|agents\.md|docs|\.pulk\/docs\/agents\.md|\.agents|skills)\/[^)\s#]+\.md(?:#[^)\s]*)?\)/u;
const PULK_AGENT_DISCOVERY_SENTENCE = "If `.pulk/AGENTS.md` exists, read and apply its optional Pulk guidance.";
function isAgentsIndexPath(relPath) {
	return /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/u.test(relPath);
}
function isStructuralAgentsLine(trimmed) {
	return trimmed === "" || trimmed.startsWith("<details") || trimmed.startsWith("</details") || trimmed.startsWith("<summary") || trimmed.startsWith("</summary") || /^[-*_]{3,}$/u.test(trimmed) || trimmed === PULK_AGENT_DISCOVERY_SENTENCE;
}
function consumeCommentOrFence(state, trimmed, lineNum) {
	if (state.inHtmlComment) {
		if (trimmed.includes("-->")) state.inHtmlComment = false;
		return true;
	}
	if (trimmed.startsWith("<!--")) {
		state.inHtmlComment = !trimmed.includes("-->");
		return true;
	}
	const fenceMatch = /^(`{3,}|~{3,})/u.exec(trimmed);
	if (fenceMatch?.[1]) {
		const marker = fenceMatch[1];
		const ch = marker[0];
		if (!state.fenceMarker) {
			state.fenceMarker = ch;
			state.fenceLen = marker.length;
			state.violations.push({
				line: lineNum,
				rule: "agents-index-inline-bloat",
				message: "Fenced code blocks are disallowed in AGENTS.md; keep AGENTS.md a short bullet index and move code examples into a linked topic doc."
			});
		} else if (ch === state.fenceMarker && marker.length >= state.fenceLen && trimmed.length === marker.length) {
			state.fenceMarker = "";
			state.fenceLen = 0;
		}
		return true;
	}
	return Boolean(state.fenceMarker);
}
function checkBulletLine(state, line, lineNum) {
	state.seenBulletInSection = true;
	if (!TOPIC_DOC_LINK_TEST_RE.test(line)) state.violations.push({
		line: lineNum,
		rule: "unlinked-agent-bullet",
		message: "Bullet in AGENTS.md must link out to a topic doc under agents/*.md (or docs/{pulk,repo}/agents.md/*.md); no inline rule bloat."
	});
	if (line.length > state.maxBulletChars) state.violations.push({
		line: lineNum,
		rule: "agent-bullet-too-long",
		message: `AGENTS.md bullet is ${line.length} chars (limit ${state.maxBulletChars}); state a short index summary and move detail into the linked topic doc.`
	});
}
function scanSingleAgentsLine(state, line, lineNum) {
	const trimmed = line.trim();
	if (consumeCommentOrFence(state, trimmed, lineNum)) return;
	if (trimmed.startsWith("#")) {
		state.sectionProseCount = 0;
		state.seenBulletInSection = false;
		return;
	}
	if (/^\d+\.\s+\S/u.test(trimmed) || trimmed.startsWith("|") || trimmed.startsWith(">")) {
		state.violations.push({
			line: lineNum,
			rule: "agents-index-inline-bloat",
			message: "AGENTS.md must stay strictly a short bullet index; move inline lists, tables, and blockquotes into a linked topic doc."
		});
		return;
	}
	if (/^\s*[-*+]\s+\S/u.test(line)) {
		checkBulletLine(state, line, lineNum);
		return;
	}
	if (isStructuralAgentsLine(trimmed)) return;
	state.sectionProseCount += 1;
	if (state.checkProseParagraphs && (state.seenBulletInSection || state.sectionProseCount > 1 || trimmed.length > 360)) state.violations.push({
		line: lineNum,
		rule: "agents-index-inline-bloat",
		message: "Inline prose is disallowed in AGENTS.md; keep AGENTS.md strictly as a short bullet index pointing out to topic docs."
	});
}
function scanAgentsBulletIndexLines(markdown, options = {}) {
	const state = {
		inHtmlComment: false,
		fenceMarker: "",
		fenceLen: 0,
		sectionProseCount: 0,
		seenBulletInSection: false,
		maxBulletChars: options.maxBulletChars ?? 340,
		checkProseParagraphs: options.checkProseParagraphs ?? true,
		violations: []
	};
	const lines = markdown.split(/\r?\n/u);
	for (let index = 0, { length } = lines; index < length; index += 1) scanSingleAgentsLine(state, lines[index], index + 1);
	return state.violations;
}

const FORK_BOMB_PREFILTER_RE = /\b(?:fork|spawn|spawnSync|execFile|execFileSync|Worker)\s*\(|availableParallelism|cpus\s*\(\s*\)\s*\.length/u;
const SELF_SPAWN_CALL_RE = /\b(?:fork|spawn|spawnSync|execFile|execFileSync)\s*\(\s*(?:new\s+URL\s*\(\s*import\.meta\.url\s*\)|fileURLToPath\s*\(\s*import\.meta\.url\s*\)|import\.meta\.(?:url|filename)\b|__filename\b|process\.argv\[1\])/gu;
const SELF_WORKER_CALL_RE = /\bnew\s+Worker\s*\(\s*(?:new\s+URL\s*\(\s*import\.meta\.url\s*\)|fileURLToPath\s*\(\s*import\.meta\.url\s*\)|import\.meta\.(?:url|filename)\b|__filename\b|process\.argv\[1\])/gu;
const CLUSTER_FORK_RE = /\bcluster\.fork\s*\(/gu;
const CLUSTER_PRIMARY_GUARD_RE = /\bcluster\.(?:isPrimary|isMaster)\b/u;
const EXCESSIVE_POOL_CAP_FWD_RE = /\bMath\.min\s*\(\s*(?:[\w$]+\.)?(?:availableParallelism\s*\(\s*\)|cpus\s*\(\s*\)\s*\.length)\s*,\s*([89]|[1-9]\d+)\b/gu;
const EXCESSIVE_POOL_CAP_REV_RE = /\bMath\.min\s*\(\s*([89]|[1-9]\d+)\s*,\s*(?:[\w$]+\.)?(?:availableParallelism\s*\(\s*\)|cpus\s*\(\s*\)\s*\.length)/gu;
const DEPTH_GUARD_BYPASS_RE = /\/\/\s*fork-bomb-guard:\s*depth-checked\b[\s\S]*\b(?:assertForkDepth|PULK_FORK_DEPTH)\b|\b(?:assertForkDepth|PULK_FORK_DEPTH)\b[\s\S]*\/\/\s*fork-bomb-guard:\s*depth-checked\b/u;
const POOL_CAP_BYPASS_RE = /\/\/\s*fork-bomb-guard:\s*benchmark-isolated\b/u;
const MONITORED_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/u;
function lineAtOffset(text, offset) {
	let line = 1;
	for (let i = 0; i < offset && i < text.length; i += 1) if (text.charCodeAt(i) === 10) line += 1;
	return line;
}
function isLineCommentedOut(text, offset) {
	const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
	const prefix = text.slice(lineStart, offset).trimStart();
	return prefix.startsWith("//") || prefix.startsWith("*");
}
function isForkBombMonitoredPath(relPath) {
	if (!MONITORED_CODE_EXT_RE.test(relPath)) return false;
	if (relPath.includes("/node_modules/") || relPath.startsWith("node_modules/") || relPath.includes("/upstream/") || relPath.startsWith("upstream/") || relPath.includes(".generated.")) return false;
	return true;
}
function collectPatternHits(text, pattern, relPath, rule, message, out) {
	pattern.lastIndex = 0;
	let match = pattern.exec(text);
	while (match !== null) {
		if (!isLineCommentedOut(text, match.index)) out.push({
			file: relPath,
			line: lineAtOffset(text, match.index),
			rule,
			message
		});
		match = pattern.exec(text);
	}
}
function checkForkBombText(relPath, text) {
	if (!isForkBombMonitoredPath(relPath) || !FORK_BOMB_PREFILTER_RE.test(text)) return [];
	const violations = [];
	if (!DEPTH_GUARD_BYPASS_RE.test(text)) {
		const selfForkMsg = "Self-spawning the current module (`import.meta.url` / `__filename` / `process.argv[1]`) risks an exponential fork bomb when combined with `isMainModule`; move worker code into a dedicated `*.worker.mts` module with no CLI entrypoint (or enforce `assertForkDepth()` from `.pulk/scripts/process/fork-guard.mts`).";
		collectPatternHits(text, SELF_SPAWN_CALL_RE, relPath, "self-fork-bomb", selfForkMsg, violations);
		collectPatternHits(text, SELF_WORKER_CALL_RE, relPath, "self-fork-bomb", selfForkMsg, violations);
		if (CLUSTER_FORK_RE.test(text) && !CLUSTER_PRIMARY_GUARD_RE.test(text)) collectPatternHits(text, CLUSTER_FORK_RE, relPath, "self-fork-bomb", "`cluster.fork()` without a `cluster.isPrimary` guard spawns workers recursively; guard with `if (cluster.isPrimary)`.", violations);
	}
	if (!POOL_CAP_BYPASS_RE.test(text)) {
		const capMsg = "Worker/process pool cap >= 8 against `availableParallelism()` / `cpus().length` can saturate CPU, RAM, and disk I/O; use `clampSafeWorkerCount()` from `.pulk/scripts/process/fork-guard.mts` (cap <= 4, default 2).";
		collectPatternHits(text, EXCESSIVE_POOL_CAP_FWD_RE, relPath, "excessive-worker-pool-cap", capMsg, violations);
		collectPatternHits(text, EXCESSIVE_POOL_CAP_REV_RE, relPath, "excessive-worker-pool-cap", capMsg, violations);
	}
	return violations;
}

const JS_TS_EXT_RE = /\.[cm]?[jt]s$/u;

const ROLLDOWN_FILTER_REGEX_ISSUE_URL = "https://github.com/rolldown/rolldown/issues/12240";
const ROLLDOWN_FILTER_REGEX_FIX_PR_URL = "https://github.com/rolldown/rolldown/pull/12247";
const ROLLDOWN_FILTER_REGEX_FIXED_VERSION = "1.5.1";
const ROLLDOWN_FILTER_REGEX_TAG = "v1.5.1";
const ROLLDOWN_FILTER_REGEX_SOURCE_URL = `https://github.com/rolldown/rolldown/blob/${ROLLDOWN_FILTER_REGEX_TAG}/crates/rolldown_utils/src/js_regex.rs#L101-L166`;
const FILTER_BLOCK_START_RE = /\bfilter\s*:\s*\{/gu;
const FILTER_FIELD_RE = /\b(code|id)\s*:/gu;
const REGEX_LITERAL_OR_CTOR_RE = /\/((?:\\.|\[(?:\\.|[^\]])*\]|[^/\\\n])+)\/([dgimsuvy]*)|\b(?:new\s+)?RegExp\s*\(\s*(['"])((?:\\.|[^\\])*?)\3(?:\s*,\s*(['"])([dgimsuvy]*)\5)?/gu;
function matchBackreference(pattern, i) {
	const next = pattern[i + 1];
	if (next === void 0) return;
	if (next >= "1" && next <= "9") return `\\${next}`;
	if (next === "k" && pattern[i + 2] === "<") return "\\k<...>";
}
function matchLookaround(pattern, i) {
	if (pattern[i + 1] !== "?") return;
	const third = pattern[i + 2];
	if (third === "=" || third === "!") return `(?${third}...)`;
	const fourth = pattern[i + 3];
	if (third === "<" && (fourth === "=" || fourth === "!")) return `(?<${fourth}...)`;
}
function findRegressFallbackFeature(pattern) {
	let inCharClass = false;
	for (let i = 0, { length } = pattern; i < length; i += 1) {
		const ch = pattern[i];
		if (ch === "\\") {
			if (!inCharClass) {
				const backref = matchBackreference(pattern, i);
				if (backref) return backref;
			}
			i += 1;
			continue;
		}
		if (ch === "[") {
			inCharClass = true;
			continue;
		}
		if (ch === "]" && inCharClass) {
			inCharClass = false;
			continue;
		}
		if (!inCharClass && ch === "(") {
			const lookaround = matchLookaround(pattern, i);
			if (lookaround) return lookaround;
		}
	}
}
function findRegressFallbackFlag(flags) {
	if (flags.includes("y")) return "/.../y";
	if (flags.includes("v")) return "/.../v";
}
function isRolldownAtLeast(version, minMajor, minMinor, minPatch) {
	if (!version) return false;
	const match = /(\d+)\.(\d+)\.(\d+)/u.exec(version);
	if (!match) return false;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	if (major !== minMajor) return major > minMajor;
	if (minor !== minMinor) return minor > minMinor;
	return patch >= minPatch;
}
function findUnicodeShorthand(pattern) {
	let inCharClass = false;
	for (let i = 0, { length } = pattern; i < length; i += 1) {
		const ch = pattern[i];
		if (ch === "\\") {
			const next = pattern[i + 1];
			if (next === "w" || next === "W" || next === "d" || next === "D" || !inCharClass && (next === "b" || next === "B")) return `\\${next}`;
			i += 1;
			continue;
		}
		if (ch === "[") {
			inCharClass = true;
			continue;
		}
		if (ch === "]" && inCharClass) inCharClass = false;
	}
}
function skipQuotedString(text, start) {
	const quote = text[start];
	for (let i = start + 1, { length } = text; i < length; i += 1) {
		const ch = text[i];
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === quote) return i;
	}
	return text.length - 1;
}
function skipRegexLiteral(text, start) {
	let inCharClass = false;
	for (let i = start + 1, { length } = text; i < length; i += 1) {
		const ch = text[i];
		if (ch === "\\") {
			i += 1;
			continue;
		}
		if (ch === "[") {
			inCharClass = true;
			continue;
		}
		if (ch === "]" && inCharClass) {
			inCharClass = false;
			continue;
		}
		if (ch === "/" && !inCharClass || ch === "\n") return i;
	}
	return text.length - 1;
}
function skipSlashToken(text, start) {
	const next = text[start + 1];
	if (next === "/") {
		const nl = text.indexOf("\n", start + 2);
		return nl === -1 ? text.length - 1 : nl;
	}
	if (next === "*") {
		const end = text.indexOf("*/", start + 2);
		return end === -1 ? text.length - 1 : end + 1;
	}
	return skipRegexLiteral(text, start);
}
function findMatchingBrace(text, openIndex) {
	let depth = 0;
	for (let i = openIndex, { length } = text; i < length; i += 1) {
		const ch = text[i];
		if (ch === "'" || ch === "\"" || ch === "`") {
			i = skipQuotedString(text, i);
			continue;
		}
		if (ch === "/") {
			i = skipSlashToken(text, i);
			continue;
		}
		if (ch === "{") depth += 1;
		else if (ch === "}") {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}
function lineNumberAt(text, offset) {
	let line = 1;
	for (let i = 0; i < offset; i += 1) if (text[i] === "\n") line += 1;
	return line;
}
function extractFilterFieldSlice(block, fieldValueStart) {
	let depth = 0;
	for (let i = fieldValueStart, { length } = block; i < length; i += 1) {
		const ch = block[i];
		if (ch === "'" || ch === "\"" || ch === "`") {
			i = skipQuotedString(block, i);
			continue;
		}
		if (ch === "/") {
			i = skipSlashToken(block, i);
			continue;
		}
		if (ch === "{" || ch === "[" || ch === "(") depth += 1;
		else if (ch === "}" || ch === "]" || ch === ")") {
			if (depth === 0) return block.slice(fieldValueStart, i);
			depth -= 1;
		} else if (ch === "," && depth === 0) return block.slice(fieldValueStart, i);
	}
	return block.slice(fieldValueStart);
}
function unescapeJsString(raw) {
	return raw.replaceAll("\\\\", "\\");
}
function checkFilterBlockRegexes(relFile, fullText, blockStart, blockEnd, violations, rolldownVersion) {
	const asciiFixed = isRolldownAtLeast(rolldownVersion, 1, 5, 1);
	const block = fullText.slice(blockStart, blockEnd);
	FILTER_FIELD_RE.lastIndex = 0;
	let fieldMatch = FILTER_FIELD_RE.exec(block);
	while (fieldMatch !== null) {
		const field = fieldMatch[1];
		const valueStart = fieldMatch.index + fieldMatch[0].length;
		const valueSlice = extractFilterFieldSlice(block, valueStart);
		REGEX_LITERAL_OR_CTOR_RE.lastIndex = 0;
		let rxMatch = REGEX_LITERAL_OR_CTOR_RE.exec(valueSlice);
		while (rxMatch !== null) {
			const pattern = rxMatch[1] !== void 0 ? rxMatch[1] : unescapeJsString(rxMatch[4]);
			const flags = rxMatch[1] !== void 0 ? rxMatch[2] ?? "" : rxMatch[6] ?? "";
			const line = lineNumberAt(fullText, blockStart + valueStart + rxMatch.index);
			const regressFeature = findRegressFallbackFlag(flags) ?? findRegressFallbackFeature(pattern);
			if (regressFeature) violations.push({
				file: relFile,
				line,
				rule: "rolldown-filter-regress-fallback",
				message: `Avoid \`${regressFeature}\` in Rolldown \`filter.${field}\` regex (forces backtracking \`regress\` fallback as of rolldown@${ROLLDOWN_FILTER_REGEX_TAG}; see ${ROLLDOWN_FILTER_REGEX_ISSUE_URL}, ${ROLLDOWN_FILTER_REGEX_FIX_PR_URL}, and ${ROLLDOWN_FILTER_REGEX_SOURCE_URL}).`
			});
			else if (field === "code" && !asciiFixed) {
				const shorthand = findUnicodeShorthand(pattern);
				if (shorthand) violations.push({
					file: relFile,
					line,
					rule: "rolldown-filter-unicode-shorthand",
					message: `Avoid \`${shorthand}\` in Rolldown \`filter.code\` regex (compiled Unicode-aware in Rust before rolldown@${ROLLDOWN_FILTER_REGEX_FIXED_VERSION}; see ${ROLLDOWN_FILTER_REGEX_ISSUE_URL}, fixed in ${ROLLDOWN_FILTER_REGEX_FIX_PR_URL}); use plain strings or ASCII classes.`
				});
			}
			rxMatch = REGEX_LITERAL_OR_CTOR_RE.exec(valueSlice);
		}
		fieldMatch = FILTER_FIELD_RE.exec(block);
	}
}
function checkRolldownFilterRegexText(relFile, text, options = {}) {
	if (!text.includes("filter")) return [];
	const violations = [];
	FILTER_BLOCK_START_RE.lastIndex = 0;
	let match = FILTER_BLOCK_START_RE.exec(text);
	while (match !== null) {
		const openBrace = match.index + match[0].length - 1;
		const closeBrace = findMatchingBrace(text, openBrace);
		if (closeBrace !== -1) {
			checkFilterBlockRegexes(relFile, text, openBrace, closeBrace, violations, options.rolldownVersion);
			FILTER_BLOCK_START_RE.lastIndex = closeBrace + 1;
		}
		match = FILTER_BLOCK_START_RE.exec(text);
	}
	return violations;
}

const ROOT_BUNDLER_RE = /^(?:rolldown|rollup)(?:\.[^.]+)*\.config\.(?:mts|ts|mjs|js)$/u;
const CONFIG_BUNDLER_RE = /\.config\.(?:mts|ts|mjs|js)$/u;
const TEST_EXT_RE = /\.(?:test|spec)\.[cm]?[jt]s$/u;
const PLUGIN_DIRS = [
	".config/rolldown",
	"packages/pasta/rolldown/plugins",
	"packages/pasta/rolldown/reference"
];
const EXTRA_ROLLDOWN_FILES = [
	"packages/pasta/rolldown/config.mts",
	"scripts/build/dist.mts",
	"scripts/build/packages.mts",
	"scripts/build/pg/action.mts"
];
const DIRECT_CJS_CALLS_REQUIRED_FILES = /* @__PURE__ */ new Set([
	"packages/pasta/rolldown/config.mts",
	"scripts/build/dist.mts",
	"scripts/build/packages.mts"
]);
const ROLLDOWN_OUTPUT_HYGIENE_PR_URL = "https://github.com/nodejs/undici/pull/6366";
const ROLLDOWN_COMPILE_HINT_DOC_URL = "https://rolldown.rs/reference/OutputOptions.postBanner#adding-a-v8-compile-hint-to-a-startup-chunk";
const ROLLDOWN_COMPILE_HINT_ISSUE_URL = "https://github.com/rolldown/rolldown/issues/5344";
const RULES = [
	{
		rule: "bundler-minified-output",
		re: /\bminify\s*:\s*true\b/u,
		message: "Keep bundler output auditable; do not set minify: true in Rolldown/Rollup config."
	},
	{
		rule: "bundler-treeshake-disabled",
		re: /\btreeshake\s*:\s*false\b/u,
		message: "Do not disable treeshaking (treeshake: false) in bundler config."
	},
	{
		rule: "bundler-eval-sourcemap",
		re: /\bsourcemap\s*:\s*['"][^'"]*eval[^'"]*['"]/u,
		message: "Avoid eval-based sourcemaps in bundler config."
	},
	{
		rule: "bundler-strict-disabled",
		re: /\bstrict\s*:\s*false\b/u,
		message: "Do not disable strict mode (strict: false) in bundler output."
	},
	{
		rule: "bundler-hardcoded-abs-path",
		re: /['"](?:\/Users\/|\/home\/|[A-Za-z]:\\)/u,
		message: "Avoid hardcoded local filesystem paths in bundler config."
	},
	{
		rule: "bundler-deprecated-legal-comments",
		re: /\blegalComments\s*:/u,
		message: `Use comments: { legal: true, annotation: true, jsdoc: false } instead of deprecated legalComments (see ${ROLLDOWN_OUTPUT_HYGIENE_PR_URL}).`
	}
];
const OUTPUT_BLOCK_START_RE = /(?:\boutput\s*:\s*|\.(?:generate|write)\s*\(\s*)\{/gu;
const ASCII_CHARSET_RE = /\bcharset\s*:\s*['"]ascii['"]/u;
const JSDOC_STRIP_RE = /\bcomments\s*:\s*false\b|\bjsdoc\s*:\s*false\b/u;
const BANNER_COMPILE_HINT_RE = /(?<![A-Za-z0-9_$])banner\s*:[^,\n}]*allFunctionsCalledOnLoad/u;
const STATIC_POST_BANNER_COMPILE_HINT_RE = /\bpostBanner\s*:\s*['"`][^'"`]*allFunctionsCalledOnLoad[^'"`]*['"`]/u;
const CODE_SPLITTING_FALSE_RE = /\bcodeSplitting\s*:\s*false\b/u;
const PROGRAMMATIC_ROLLDOWN_CALL_RE = /\b(?:await\s+)?(?:rolldown|createBundle)\s*\(/u;
const FINALLY_CLOSE_RE = /\bfinally\s*\{[\s\S]*?\.close\s*\(/u;
function checkCompileHintOptions(relFile, text, openBrace, block, violations) {
	const bannerHit = BANNER_COMPILE_HINT_RE.exec(block);
	if (bannerHit) violations.push({
		file: relFile,
		line: lineNumberAt(text, openBrace + bannerHit.index),
		rule: "rolldown-compile-hint-in-banner",
		message: `Emit V8 explicit compile hints via \`output.postBanner\` (after minification), not \`output.banner\` (see ${ROLLDOWN_COMPILE_HINT_DOC_URL} and ${ROLLDOWN_COMPILE_HINT_ISSUE_URL}).`
	});
	const staticHint = STATIC_POST_BANNER_COMPILE_HINT_RE.exec(block);
	if (staticHint && !CODE_SPLITTING_FALSE_RE.test(block)) violations.push({
		file: relFile,
		line: lineNumberAt(text, openBrace + staticHint.index),
		rule: "rolldown-unscoped-compile-hint",
		message: `Scope \`output.postBanner\` V8 compile hints to startup chunks via a function (e.g. \`postBanner: chunk => (chunk.isEntry ? '//# allFunctionsCalledOnLoad' : '')\`) so lazy chunks are not eagerly compiled (see ${ROLLDOWN_COMPILE_HINT_DOC_URL}).`
	});
}
function checkRolldownOutputHygieneText(relFile, text) {
	const violations = [];
	OUTPUT_BLOCK_START_RE.lastIndex = 0;
	let match = OUTPUT_BLOCK_START_RE.exec(text);
	while (match !== null) {
		const openBrace = match.index + match[0].length - 1;
		const closeBrace = findMatchingBrace(text, openBrace);
		if (closeBrace !== -1) {
			const block = text.slice(openBrace, closeBrace + 1);
			const line = lineNumberAt(text, openBrace);
			if (!ASCII_CHARSET_RE.test(block)) violations.push({
				file: relFile,
				line,
				rule: "rolldown-missing-ascii-charset",
				message: `Set \`charset: 'ascii'\` on Rolldown output so V8 loads single-byte Latin-1 scripts (see ${ROLLDOWN_OUTPUT_HYGIENE_PR_URL}).`
			});
			if (!JSDOC_STRIP_RE.test(block)) violations.push({
				file: relFile,
				line,
				rule: "rolldown-missing-jsdoc-strip",
				message: `Strip JSDoc on Rolldown output (\`comments: { legal: true, annotation: true, jsdoc: false }\` or \`comments: false\`; see ${ROLLDOWN_OUTPUT_HYGIENE_PR_URL}).`
			});
			checkCompileHintOptions(relFile, text, openBrace, block, violations);
			OUTPUT_BLOCK_START_RE.lastIndex = closeBrace + 1;
		}
		match = OUTPUT_BLOCK_START_RE.exec(text);
	}
	const progMatch = PROGRAMMATIC_ROLLDOWN_CALL_RE.exec(text);
	if (progMatch && !FINALLY_CLOSE_RE.test(text)) violations.push({
		file: relFile,
		line: lineNumberAt(text, progMatch.index),
		rule: "rolldown-unclosed-bundle",
		message: `Close programmatic \`rolldown()\` handles inside \`try { ... } finally { await bundle.close() }\` (see ${ROLLDOWN_OUTPUT_HYGIENE_PR_URL}).`
	});
	if (DIRECT_CJS_CALLS_REQUIRED_FILES.has(relFile) && !text.includes("directCjsCalls(")) violations.push({
		file: relFile,
		line: 1,
		rule: "rolldown-missing-direct-cjs-calls",
		message: `${relFile} must enable directCjsCalls() by default for CommonJS interop.`
	});
	return violations;
}
function isRolldownOutputConfigFile(relFile) {
	const base = path.posix.basename(relFile);
	return ROOT_BUNDLER_RE.test(base) || CONFIG_BUNDLER_RE.test(relFile) || EXTRA_ROLLDOWN_FILES.includes(relFile);
}
function checkRolldownConfigText(relFile, text, options = {}) {
	const violations = [];
	if (isRolldownOutputConfigFile(relFile)) {
		const lines = text.split("\n");
		for (let index = 0, { length } = lines; index < length; index += 1) {
			const trimmed = lines[index].trim();
			if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
			const prev = index > 0 ? lines[index - 1].trim() : "";
			for (const spec of RULES) {
				if (spec.rule === "bundler-minified-output" && /oxlint-disable-next-line\s+pulk\/no-minified-bundler-output\s+--\s+\S/u.test(prev)) continue;
				if (spec.re.test(trimmed)) violations.push({
					file: relFile,
					line: index + 1,
					rule: spec.rule,
					message: spec.message
				});
			}
		}
		if (!path.posix.basename(relFile).startsWith("rollup")) violations.push(...checkRolldownOutputHygieneText(relFile, text));
	}
	violations.push(...checkRolldownFilterRegexText(relFile, text, options));
	if (DIRECT_CJS_CALLS_REQUIRED_FILES.has(relFile) && !text.includes("directCjsCalls(")) violations.push({
		file: relFile,
		line: 1,
		rule: "rolldown-missing-direct-cjs-calls",
		message: `${relFile} must enable directCjsCalls() by default for CommonJS interop.`
	});
	return violations;
}
function isRolldownPluginOrConfigName(name) {
	return JS_TS_EXT_RE.test(name) && !TEST_EXT_RE.test(name);
}
function appendExtraRolldownFiles(rootDir, found) {
	for (const rel of EXTRA_ROLLDOWN_FILES) if (existsSync(path.resolve(rootDir, rel))) found.push(rel);
}
function findBundlerFiles(rootDir) {
	const found = [];
	const index = getActiveRepoFileIndex(rootDir);
	if (index) {
		for (const item of index.dirChildren.get("") ?? []) if (ROOT_BUNDLER_RE.test(item.base)) found.push(item.base);
		for (const dir of PLUGIN_DIRS) {
			const subDir = dir.split("/").slice(0, 2).join("/");
			const prefix = `${dir}/`;
			for (const item of index.bySubDir.get(subDir) ?? []) if (item.rel.startsWith(prefix) && isRolldownPluginOrConfigName(item.base)) found.push(item.rel);
		}
		appendExtraRolldownFiles(rootDir, found);
		return [...new Set(found)].toSorted();
	}
	for (const entry of readdirSync(rootDir, { withFileTypes: true })) if (entry.isFile() && ROOT_BUNDLER_RE.test(entry.name)) found.push(entry.name);
	for (const dir of PLUGIN_DIRS) {
		const absDir = path.resolve(rootDir, dir);
		if (existsSync(absDir)) collectFiles(rootDir, absDir, isRolldownPluginOrConfigName, found);
	}
	appendExtraRolldownFiles(rootDir, found);
	return [...new Set(found)].toSorted();
}
function readRolldownVersion(rootDir) {
	const pkgPath = path.resolve(rootDir, "package.json");
	if (!existsSync(pkgPath)) return;
	try {
		const parsed = JSON.parse(readTextCached(rootDir, "package.json"));
		return parsed.devDependencies?.rolldown ?? parsed.dependencies?.rolldown;
	} catch {
		return;
	}
}
function checkRolldownConfig(rootDir = REPO_ROOT) {
	const files = findBundlerFiles(rootDir);
	const index = getActiveRepoFileIndex(rootDir);
	const rolldownVersion = readRolldownVersion(rootDir);
	const cleanScope = openCleanBlobScope(rootDir, index, "rolldown-config-v5");
	const violations = [];
	for (const rel of files) {
		if (cleanScope?.isClean(rel)) continue;
		const hits = checkRolldownConfigText(rel, readTextCached(rootDir, rel), rolldownVersion ? { rolldownVersion } : {});
		if (hits.length === 0) cleanScope?.markClean(rel);
		else violations.push(...hits);
	}
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		checkedFiles: files.length,
		violations
	};
}
function runCheckRolldownConfigCli(args, rootDir = REPO_ROOT) {
	const summary = checkRolldownConfig(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Rolldown config & plugin check passed (${summary.checkedFiles} file(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$2 = {
	describe: "Enforce Rolldown/Rollup bundler config and plugin filter regex hygiene (rolldown#12240)",
	help: "Usage: node check-rolldown-config.mts [--json]",
	json: "native",
	intents: ["check rolldown config"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckRolldownConfigCli, meta$2);

const NON_PROSE_SENTINEL = "\0";
const PR_LINK_SENTINEL = "";
const BLANK_LINE_AHEAD_RE = /^\r?\n[ \t]*\r?(?:\n|$)/u;
const LINK_DEF_LINE_RE = /^\s*\[[^\]\n]+\]:\s+\S.*$/gmu;
const BARE_URL_RE = /<?https?:\/\/[^\s)>]+>?/gu;
const PR_OR_ISSUE_LINK_TARGET_RE = /\/(?:pull|issues|stacks)\/\d+\b/iu;
const PR_OR_ISSUE_LINK_LABEL_RE = /(?:\b(?:prs?|pulls?|pull\s+requests?|issues?|stacks?)\b|#\d{1,5}\b)/iu;
function blankPreservingNewlines(segment, fill = " ") {
	let out = "";
	for (let i = 0, { length } = segment; i < length; i += 1) {
		const ch = segment[i];
		out += ch === "\n" || ch === "\r" ? ch : fill;
	}
	return out;
}
function maskFencedCodeBlocks(markdown, preserveLayout) {
	const lines = markdown.split("\n");
	const out = [];
	let fenceChar = "";
	let fenceLen = 0;
	for (let i = 0, { length } = lines; i < length; i += 1) {
		const raw = lines[i];
		const trimmed = raw.trim();
		const match = /^(`{3,}|~{3,})/u.exec(trimmed);
		if (match?.[1]) {
			const marker = match[1];
			const ch = marker[0];
			if (!fenceChar) {
				fenceChar = ch;
				fenceLen = marker.length;
				out.push(preserveLayout ? blankPreservingNewlines(raw) : "");
				continue;
			}
			if (ch === fenceChar && marker.length >= fenceLen && trimmed.length === marker.length) {
				fenceChar = "";
				fenceLen = 0;
				out.push(preserveLayout ? blankPreservingNewlines(raw) : "");
				continue;
			}
		}
		out.push(fenceChar ? preserveLayout ? blankPreservingNewlines(raw) : "" : raw);
	}
	return out.join("\n");
}
function maskInlineCodeSpans(text, preserveLayout) {
	let out = "";
	let i = 0;
	const { length } = text;
	while (i < length) {
		if (text[i] !== "`") {
			out += text[i];
			i += 1;
			continue;
		}
		let tickLen = 1;
		while (i + tickLen < length && text[i + tickLen] === "`") tickLen += 1;
		let j = i + tickLen;
		let closeEnd = -1;
		while (j < length && text[j] !== "\n") {
			if (text[j] === "`") {
				let run = 1;
				while (j + run < length && text[j + run] === "`") run += 1;
				if (run === tickLen) {
					closeEnd = j + run;
					break;
				}
				j += run;
				continue;
			}
			j += 1;
		}
		if (closeEnd !== -1) {
			out += preserveLayout ? blankPreservingNewlines(text.slice(i, closeEnd)) : "\0";
			i = closeEnd;
		} else {
			out += text.slice(i, i + tickLen);
			i += tickLen;
		}
	}
	return out;
}
function findBalancedPairClose(text, openIndex, openCh, closeCh, allowNewlines) {
	const { length } = text;
	let p = openIndex + 1;
	let depth = 1;
	while (p < length && depth > 0) {
		const ch = text[p];
		if (ch === "\\") {
			p += 2;
			continue;
		}
		if (ch === "\n") {
			if (!allowNewlines || BLANK_LINE_AHEAD_RE.test(text.slice(p))) return -1;
		} else if (ch === openCh) depth += 1;
		else if (ch === closeCh) depth -= 1;
		p += 1;
	}
	return depth === 0 ? p : -1;
}
function findFlatBracketClose(text, openIndex) {
	const { length } = text;
	let q = openIndex + 1;
	while (q < length && text[q] !== "]" && text[q] !== "\n") {
		if (text[q] === "\\") {
			q += 2;
			continue;
		}
		if (text[q] === "[") return -1;
		q += 1;
	}
	return text[q] === "]" ? q + 1 : -1;
}
function parseBalancedMarkdownLink(text, openBracket) {
	const labelEnd = findBalancedPairClose(text, openBracket, "[", "]", true);
	if (labelEnd === -1 || labelEnd >= text.length) return;
	const label = text.slice(openBracket + 1, labelEnd - 1);
	const next = text[labelEnd];
	if (next === "(") {
		const destEnd = findBalancedPairClose(text, labelEnd, "(", ")", true);
		return destEnd === -1 ? void 0 : {
			end: destEnd,
			label,
			target: text.slice(labelEnd + 1, destEnd - 1)
		};
	}
	if (next === "[") {
		const refEnd = findFlatBracketClose(text, labelEnd);
		return refEnd === -1 ? void 0 : {
			end: refEnd,
			label,
			target: text.slice(labelEnd + 1, refEnd - 1)
		};
	}
}
function isPrOrIssueMarkdownLink(link) {
	return PR_OR_ISSUE_LINK_TARGET_RE.test(link.target) || PR_OR_ISSUE_LINK_LABEL_RE.test(link.label);
}
function maskBalancedMarkdownLinks(text, preserveLayout) {
	const withDefsMasked = text.replace(LINK_DEF_LINE_RE, (segment) => preserveLayout ? blankPreservingNewlines(segment) : "\0");
	let out = "";
	let i = 0;
	const { length } = withDefsMasked;
	while (i < length) {
		const isImage = withDefsMasked[i] === "!" && i + 1 < length && withDefsMasked[i + 1] === "[";
		const bracketIdx = isImage ? i + 1 : i;
		if (withDefsMasked[bracketIdx] === "[") {
			const parsed = parseBalancedMarkdownLink(withDefsMasked, bracketIdx);
			if (parsed) {
				const isPr = !isImage && isPrOrIssueMarkdownLink(parsed);
				const rawSpan = withDefsMasked.slice(i, parsed.end);
				if (preserveLayout) {
					const masked = blankPreservingNewlines(rawSpan);
					out += isPr && masked.length > 0 ? `${masked.slice(0, -1)}${""}` : masked;
				} else out += isPr ? "" : "\0";
				i = parsed.end;
				continue;
			}
		}
		out += withDefsMasked[i];
		i += 1;
	}
	return out;
}
function maskDocMarkdownProse(markdown) {
	return maskBalancedMarkdownLinks(maskInlineCodeSpans(maskFencedCodeBlocks(markdown, true).replace(/<!--[\s\S]*?-->/gu, (segment) => blankPreservingNewlines(segment)), true), true).replace(BARE_URL_RE, (segment) => blankPreservingNewlines(segment));
}
function maskReplyMarkdownProse(replyText) {
	return maskBalancedMarkdownLinks(maskInlineCodeSpans(maskFencedCodeBlocks(replyText, false).replace(/<!--[\s\S]*?-->/gu, "\0"), false), false).replace(BARE_URL_RE, "\0");
}

const TRANSCRIPT_TAIL_BYTES = 8388608;
const TURN_SCAN_CAP = 400;
const CONTINUATION_RECAP_PREFIX = "This session is being continued from a previous conversation";
const INJECTED_SPANS = [
	"system-reminder",
	"SYSTEM_MESSAGE",
	"agent-message"
].map((name) => ({
	closed: new RegExp(`<${name}(?:\\s[^>]*)?>[\\s\\S]*?</${name}>`, "gu"),
	tail: new RegExp(`<${name}(?:\\s[^>]*)?>[\\s\\S]*$`, "u")
}));
function asObjectRecord(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
function stripInjectedTranscriptContext(text) {
	if (text.trimStart().startsWith("This session is being continued from a previous conversation")) return "";
	let cleaned = text;
	for (const span of INJECTED_SPANS) cleaned = cleaned.replace(span.closed, " ").replace(span.tail, " ");
	return cleaned;
}
function extractAuthoredTextBlocks(content) {
	if (typeof content === "string") return stripInjectedTranscriptContext(content).trim();
	if (!Array.isArray(content)) return "";
	const parts = [];
	for (const item of content) {
		if (typeof item === "string") {
			const text = stripInjectedTranscriptContext(item).trim();
			if (text) parts.push(text);
			continue;
		}
		const block = asObjectRecord(item);
		const blockType = block?.["type"];
		if ((blockType === "text" || blockType === "output_text") && typeof block?.["text"] === "string") {
			const text = stripInjectedTranscriptContext(block["text"]).trim();
			if (text) parts.push(text);
		}
	}
	return parts.join("\n");
}
function isHumanAuthoredRecord(rec) {
	if (rec["isMeta"] === true) return false;
	const origin = asObjectRecord(rec["origin"]);
	if (typeof origin?.["kind"] === "string" && origin["kind"] !== "human") return false;
	const promptSource = rec["promptSource"];
	if (typeof promptSource === "string" && promptSource !== "typed" && promptSource !== "queued") return false;
	return true;
}
function parseTranscriptEntry(entry) {
	const outer = asObjectRecord(entry);
	if (!outer) return;
	if (outer["type"] === "queue-operation") {
		if (outer["operation"] !== "enqueue" || typeof outer["content"] !== "string") return;
		return {
			role: "user",
			text: stripInjectedTranscriptContext(outer["content"]).trim(),
			isSidechain: false,
			isHumanAuthored: true
		};
	}
	const rec = outer["type"] === "response_item" ? asObjectRecord(outer["payload"]) ?? outer : outer;
	const message = asObjectRecord(rec["message"]) ?? rec;
	const rawRole = rec["role"] ?? message["role"] ?? rec["type"];
	if (typeof rawRole !== "string") return;
	return {
		role: rawRole,
		text: extractAuthoredTextBlocks(rec["content"] ?? message["content"] ?? message["text"]),
		isSidechain: outer["isSidechain"] === true || rec["isSidechain"] === true,
		isHumanAuthored: isHumanAuthoredRecord(outer) && isHumanAuthoredRecord(rec)
	};
}
function readTranscriptTailLines(transcriptPath) {
	const { size } = statSync(transcriptPath);
	if (size <= 8388608) return readFileSync(transcriptPath, "utf8").split(/\r?\n/u).filter(Boolean);
	const fd = openSync(transcriptPath, "r");
	let raw = "";
	try {
		const buf = Buffer.alloc(TRANSCRIPT_TAIL_BYTES);
		const read = readSync(fd, buf, 0, TRANSCRIPT_TAIL_BYTES, size - TRANSCRIPT_TAIL_BYTES);
		raw = buf.subarray(0, read).toString("utf8");
	} finally {
		closeSync(fd);
	}
	const firstNl = raw.indexOf("\n");
	return (firstNl === -1 ? "" : raw.slice(firstNl + 1)).split(/\r?\n/u).filter(Boolean);
}
function tryParseTranscriptLine(line) {
	try {
		return parseTranscriptEntry(JSON.parse(line)) ?? null;
	} catch {
		return null;
	}
}
function collectNewestAssistantTurnParts(lines) {
	const parts = [];
	let scopeSidechain;
	const stopIndex = Math.max(0, lines.length - 400);
	for (let i = lines.length - 1; i >= stopIndex; i -= 1) {
		const line = lines[i]?.trim();
		const parsed = line ? tryParseTranscriptLine(line) : null;
		if (!parsed) continue;
		if (parsed.role === "assistant") {
			scopeSidechain ??= parsed.isSidechain;
			if (parsed.isSidechain === scopeSidechain && parsed.text) parts.push(parsed.text);
		} else if (parsed.isHumanAuthored && parsed.text) break;
	}
	return parts;
}
function extractLastAssistantTextFromTranscript(transcriptPath) {
	if (!transcriptPath || !existsSync(transcriptPath)) return "";
	try {
		return collectNewestAssistantTurnParts(readTranscriptTailLines(transcriptPath)).toReversed().join("\n");
	} catch {
		return "";
	}
}

const PR_LINK_ALLOW_FILE_RE = /<!--\s*pr-ref-link:\s*allow-file\s*-->/u;
const PR_LINK_ALLOW_LINE_RE = /<!--\s*pr-ref-link:\s*allow\s*-->/u;
const CHANGELOG_DOC_PATH_RE = /(?:^|\/)CHANGELOG[^/]*\.md$/iu;
const LABELED_TRACKER_HASH_START_RE = /(?:\b(PRs?|pulls?|pull\s+requests?|issues?|stacks?)\s+|\u0001\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+|[&/]\s*))(#\d{1,5})(?![\w#])/giu;
const HASH_LIST_NEXT_RE = /^\s*(?:(?:,\s*|\s+)[\u0001 ]*(?:,\s*)?(?:(?:and|or)\s+)?|(?:and|or|to)\s+|[&/\u2013\u2014-]\s*|\.\.\s*)(#\d{1,5})(?![\w#])/iu;
const BARE_PR_NUM_RE = /(?<![\w/-])((prs?|pull\s+requests?)\s+(\d{1,5}))(?![\w#-]|\.\d)/giu;
const BARE_PR_LIST_NEXT_RE = /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)(\d{1,5})(?![\w#-]|\.\d)/iu;
const DOC_VERB_FRAMED_PR_RE = /\b(?:closes|fixes|resolves|reverts?|cherry[- ]?picked|follow[- ]?up\s+to|(?:added|fixed|introduced|landed|merged|resolved|shipped)\s+in)\s+(#\d{1,5})(?![\w#])/giu;
const CROSS_REPO_PR_RE = /(?<![`\w[/.-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,5})(?![\w#])/gu;
const REPLY_LONE_HASH_PR_RE = /(?<![`\w[/#])#(\d{2,5})(?![\w#])/gu;
const GITHUB_URL_OWNER_REPO_RE = /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/iu;
const GITHUB_SLUG_RE = /^(<owner>|[A-Za-z0-9_.-]+)\/(<repo>|[A-Za-z0-9_.-]+?)(?:\.git)?$/u;
function parseGitHubOwnerRepo(repoUrlOrSlug) {
	const trimmed = repoUrlOrSlug.trim();
	if (!trimmed) return;
	const match = GITHUB_URL_OWNER_REPO_RE.exec(trimmed) ?? GITHUB_SLUG_RE.exec(trimmed);
	return match?.[1] && match[2] ? {
		owner: match[1],
		repo: match[2]
	} : void 0;
}
function githubRefLink(repoUrlOrSlug, n, kind = "pull", label) {
	const num = String(n).trim().replace(/^#/u, "");
	const parsed = parseGitHubOwnerRepo(repoUrlOrSlug);
	if (!parsed || !num) return label ?? `#${num}`;
	if (kind === "stack") return `[${label ?? `stack #${num}`}](https://api.github.com/repos/${parsed.owner}/${parsed.repo}/stacks/${num})`;
	return `[${label ?? `#${num}`}](https://github.com/${parsed.owner}/${parsed.repo}/${kind}/${num})`;
}
function classifyLabeledKind(noun) {
	if (!noun) return "pull";
	if (/^stacks?$/iu.test(noun)) return "stack";
	if (/^issues?$/iu.test(noun)) return "issues";
	return "pull";
}
function buildRefLinkSuggestion(ref, kind = "pull", repo) {
	const num = /(\d+)$/u.exec(ref)?.[1] ?? ref.replace(/^#/u, "");
	if (kind === "stack") return githubRefLink(repo ?? "<owner>/<repo>", num, "stack", `stack ${ref}`);
	return githubRefLink(repo ?? "<owner>/<repo>", num, kind, ref);
}
function scanHashListRefs(prose, startRe, onHit) {
	startRe.lastIndex = 0;
	let match = startRe.exec(prose);
	while (match) {
		const noun = match[1];
		const firstRef = match[2];
		const firstAt = match.index + match[0].lastIndexOf(firstRef);
		onHit(firstAt, firstRef, noun);
		let cursor = firstAt + firstRef.length;
		while (cursor < prose.length) {
			const next = HASH_LIST_NEXT_RE.exec(prose.slice(cursor));
			if (!next?.[1]) break;
			const nextRef = next[1];
			const nextAt = cursor + next[0].lastIndexOf(nextRef);
			onHit(nextAt, nextRef, noun);
			cursor = nextAt + nextRef.length;
		}
		startRe.lastIndex = Math.max(startRe.lastIndex, cursor);
		match = startRe.exec(prose);
	}
}
function scanBarePrNumRefs(prose, onHit) {
	BARE_PR_NUM_RE.lastIndex = 0;
	let match = BARE_PR_NUM_RE.exec(prose);
	while (match) {
		const fullRef = match[1];
		const noun = match[2];
		const num = match[3];
		let cursor = match.index + fullRef.length;
		onHit(match.index, cursor, fullRef, num);
		if (/s$/iu.test(noun)) while (cursor < prose.length) {
			const next = BARE_PR_LIST_NEXT_RE.exec(prose.slice(cursor));
			if (!next?.[1]) break;
			const nextNum = next[1];
			const nextAt = cursor + next[0].lastIndexOf(nextNum);
			cursor = nextAt + nextNum.length;
			onHit(nextAt, cursor, `#${nextNum}`, nextNum);
		}
		BARE_PR_NUM_RE.lastIndex = Math.max(BARE_PR_NUM_RE.lastIndex, cursor);
		match = BARE_PR_NUM_RE.exec(prose);
	}
}
function collectDocLineHits(prose, lineNum, out) {
	const coveredSpans = [];
	const lineHits = [];
	const addHit = (at, len, ref, kind = "pull", repo) => {
		const end = at + len;
		if (coveredSpans.some(([cs, ce]) => at < ce && end > cs)) return;
		coveredSpans.push([at, end]);
		lineHits.push({
			line: lineNum,
			col: at + 1,
			ref,
			suggestion: buildRefLinkSuggestion(ref, kind, repo)
		});
	};
	CROSS_REPO_PR_RE.lastIndex = 0;
	let match = CROSS_REPO_PR_RE.exec(prose);
	while (match) {
		const repo = match[1];
		const ref = `${repo}#${match[2]}`;
		addHit(match.index, match[0].length, ref, "pull", repo);
		match = CROSS_REPO_PR_RE.exec(prose);
	}
	DOC_VERB_FRAMED_PR_RE.lastIndex = 0;
	match = DOC_VERB_FRAMED_PR_RE.exec(prose);
	while (match) {
		const ref = match[1];
		addHit(match.index + match[0].lastIndexOf(ref), ref.length, ref);
		match = DOC_VERB_FRAMED_PR_RE.exec(prose);
	}
	scanHashListRefs(prose, LABELED_TRACKER_HASH_START_RE, (at, ref, noun) => addHit(at, ref.length, ref, classifyLabeledKind(noun)));
	scanBarePrNumRefs(prose, (start, end, ref) => addHit(start, end - start, ref));
	out.push(...lineHits.toSorted((a, b) => a.col - b.col));
}
function scanDocUnlinkedPrRefs(relPath, markdown) {
	if (CHANGELOG_DOC_PATH_RE.test(relPath) || PR_LINK_ALLOW_FILE_RE.test(markdown)) return [];
	const normalized = markdown.replaceAll("\r\n", "\n");
	const rawLines = normalized.split("\n");
	const maskedLines = maskDocMarkdownProse(normalized).split("\n");
	const hits = [];
	for (let i = 0, { length } = rawLines; i < length; i += 1) {
		const raw = rawLines[i];
		if (PR_LINK_ALLOW_LINE_RE.test(raw)) continue;
		const prose = maskedLines[i] ?? "";
		if (!prose.trim() && !prose.includes("")) continue;
		collectDocLineHits(prose, i + 1, hits);
	}
	return hits;
}
function overlapsSpan(spans, start, end) {
	return spans.some(([cs, ce]) => start < ce && end > cs);
}
function recordReplyHashHit(acc, at, ref, kind) {
	if (overlapsSpan(acc.spans, at, at + ref.length)) return;
	acc.spans.push([at, at + ref.length]);
	if (!acc.seen.has(ref)) {
		acc.seen.add(ref);
		acc.collected.push({
			offset: at,
			line: 1,
			col: at + 1,
			ref,
			suggestion: buildRefLinkSuggestion(ref, kind)
		});
	}
}
function collectCrossRepoReplyRefs(masked, acc) {
	CROSS_REPO_PR_RE.lastIndex = 0;
	let match = CROSS_REPO_PR_RE.exec(masked);
	while (match) {
		const repo = match[1];
		const num = match[2];
		const ref = `${repo}#${num}`;
		acc.spans.push([match.index, match.index + match[0].length]);
		if (!acc.seen.has(ref) && !acc.seen.has(`#${num}`)) {
			acc.seen.add(ref);
			acc.collected.push({
				offset: match.index,
				line: 1,
				col: match.index + 1,
				ref,
				suggestion: buildRefLinkSuggestion(ref, "pull", repo)
			});
		}
		match = CROSS_REPO_PR_RE.exec(masked);
	}
}
function collectLabeledReplyRefs(masked, acc) {
	LABELED_TRACKER_HASH_START_RE.lastIndex = 0;
	let match = LABELED_TRACKER_HASH_START_RE.exec(masked);
	while (match) {
		const kind = classifyLabeledKind(match[1]);
		const firstRef = match[2];
		const firstAt = match.index + match[0].lastIndexOf(firstRef);
		recordReplyHashHit(acc, firstAt, firstRef, kind);
		let cursor = firstAt + firstRef.length;
		while (cursor < masked.length) {
			const next = HASH_LIST_NEXT_RE.exec(masked.slice(cursor));
			if (!next?.[1]) break;
			const nextRef = next[1];
			const nextAt = cursor + next[0].lastIndexOf(nextRef);
			recordReplyHashHit(acc, nextAt, nextRef, kind);
			cursor = nextAt + nextRef.length;
		}
		LABELED_TRACKER_HASH_START_RE.lastIndex = Math.max(LABELED_TRACKER_HASH_START_RE.lastIndex, cursor);
		match = LABELED_TRACKER_HASH_START_RE.exec(masked);
	}
}
function recordBareNumHit(acc, start, end, ref, num) {
	if (overlapsSpan(acc.spans, start, end)) return;
	acc.spans.push([start, end]);
	const dedupKey = `pr:${num}`;
	if (!acc.seen.has(ref) && !acc.seen.has(`#${num}`) && !acc.seen.has(dedupKey)) {
		acc.seen.add(ref);
		acc.seen.add(dedupKey);
		acc.collected.push({
			offset: start,
			line: 1,
			col: start + 1,
			ref,
			suggestion: buildRefLinkSuggestion(ref, "pull")
		});
	}
}
function collectBareNumReplyRefs(masked, acc) {
	BARE_PR_NUM_RE.lastIndex = 0;
	let match = BARE_PR_NUM_RE.exec(masked);
	while (match) {
		const ref = match[1];
		const noun = match[2];
		const num = match[3];
		const start = match.index;
		let cursor = start + ref.length;
		recordBareNumHit(acc, start, cursor, ref, num);
		if (/s$/iu.test(noun)) while (cursor < masked.length) {
			const next = BARE_PR_LIST_NEXT_RE.exec(masked.slice(cursor));
			if (!next?.[1]) break;
			const nextNum = next[1];
			const nextAt = cursor + next[0].lastIndexOf(nextNum);
			recordBareNumHit(acc, nextAt, nextAt + nextNum.length, `#${nextNum}`, nextNum);
			cursor = nextAt + nextNum.length;
		}
		BARE_PR_NUM_RE.lastIndex = Math.max(BARE_PR_NUM_RE.lastIndex, cursor);
		match = BARE_PR_NUM_RE.exec(masked);
	}
}
function collectLoneHashReplyRefs(masked, acc) {
	REPLY_LONE_HASH_PR_RE.lastIndex = 0;
	let match = REPLY_LONE_HASH_PR_RE.exec(masked);
	while (match) {
		const ref = `#${match[1]}`;
		const start = match.index;
		if (!overlapsSpan(acc.spans, start, start + ref.length) && !acc.seen.has(ref)) {
			acc.seen.add(ref);
			const isStack = /\bstack\s*$/iu.test(masked.slice(Math.max(0, start - 8), start));
			acc.collected.push({
				offset: start,
				line: 1,
				col: start + 1,
				ref,
				suggestion: buildRefLinkSuggestion(ref, isStack ? "stack" : "pull")
			});
		}
		match = REPLY_LONE_HASH_PR_RE.exec(masked);
	}
}
function scanReplyUnlinkedPrRefs(replyText) {
	if (!replyText.trim()) return [];
	const masked = maskReplyMarkdownProse(replyText);
	const acc = {
		seen: /* @__PURE__ */ new Set(),
		spans: [],
		collected: []
	};
	collectCrossRepoReplyRefs(masked, acc);
	collectLabeledReplyRefs(masked, acc);
	collectBareNumReplyRefs(masked, acc);
	collectLoneHashReplyRefs(masked, acc);
	return acc.collected.toSorted((a, b) => a.offset - b.offset).map(({ line, col, ref, suggestion }) => ({
		line,
		col,
		ref,
		suggestion
	}));
}

let cachedSourceInvariants;
function loadSourceInvariants() {
	if (cachedSourceInvariants) return cachedSourceInvariants;
	const req = createRequire(import.meta.url);
	for (const candidate of ["../invariants/run.mts", "./invariants/run.mts"]) try {
		cachedSourceInvariants = req(candidate);
		return cachedSourceInvariants;
	} catch {}
}
function normalizeTargetPath(rawTarget, rootDir) {
	const trimmed = rawTarget.trim().replace(/^['"]|['"]$/gu, "");
	if (!trimmed) return "";
	if (path.isAbsolute(trimmed)) return toPosix(path.relative(rootDir, trimmed));
	return toPosix(trimmed).replace(/^\.\//u, "");
}
function matchesOutputDir(relPath, rules) {
	for (const rule of rules) {
		const prefix = `${rule.dir.replace(/\/+$/u, "")}/`;
		if (!relPath.startsWith(prefix) || !relPath.endsWith(rule.ext)) continue;
		const rest = relPath.slice(prefix.length);
		if (rule.recursive || !rest.includes("/")) return true;
	}
	return false;
}
function resolveManifestRules(options) {
	const loaded = options.scriptOutputs === void 0 && options.outputDirs === void 0 ? options.loadManifest?.() : void 0;
	return {
		scriptOutputs: options.scriptOutputs ?? loaded?.scriptOutputs ?? [],
		outputDirs: options.outputDirs ?? loaded?.outputDirs ?? []
	};
}
const MONITORED_SOURCE_EXT_RE = /\.[cm]?[jt]s$/u;
const SKIP_SOURCE_HOOK_RE = /(?:\/vendor\/|\.(?:generated|validator|test|spec|d)\.[cm]?[jt]s$|(?:^|\/)(?:source-invariants(?:-rules(?:-extra|-extended|-pass\d+)?|-fix(?:-helpers|-extra|-pass\d+)?)?|check-code-hygiene)\.mts$|packages\/check\/codify\/(?:invariants\/(?:run|rules(?:\/.*)?|fix(?:\/.*)?)|checks\/code-hygiene)\.mts$)/u;
const ROLLDOWN_HOOK_TARGET_RE = /(?:^|\/)(?:(?:rolldown|rollup)(?:\.[^.]+)*\.config\.(?:mts|ts|mjs|js)|\.config\/rolldown\/.+|packages\/pasta\/rolldown\/(?:plugins|reference)\/.+|packages\/pasta\/rolldown\/config\.mts|scripts\/build\/(?:dist|pg\/action)\.mts)$/u;
function isMonitoredSourcePath(relPath) {
	if (!MONITORED_SOURCE_EXT_RE.test(relPath) || SKIP_SOURCE_HOOK_RE.test(relPath)) return false;
	return relPath.startsWith("src/") || relPath.startsWith("scripts/") || relPath.startsWith("packages/check/");
}
function applyHunksToDiskFile(absPath, edits) {
	if (!edits || edits.length === 0 || !existsSync(absPath)) return;
	let before;
	try {
		before = readFileSync(absPath, "utf8");
	} catch {
		return;
	}
	let after = before;
	for (const hunk of edits) {
		if (!after.includes(hunk.oldText)) return;
		after = after.replace(hunk.oldText, () => hunk.newText);
	}
	return {
		before,
		after
	};
}
function collectIntroducedAgentsViolations(before, after) {
	const afterHits = scanAgentsBulletIndexLines(after);
	if (afterHits.length === 0 || before === void 0) return afterHits;
	const beforeLines = before.split(/\r?\n/u);
	const afterLines = after.split(/\r?\n/u);
	const priorCounts = /* @__PURE__ */ new Map();
	for (const hit of scanAgentsBulletIndexLines(before)) {
		const key = `${hit.rule}:${(beforeLines[hit.line - 1] ?? "").trim()}`;
		priorCounts.set(key, (priorCounts.get(key) ?? 0) + 1);
	}
	return afterHits.filter((hit) => {
		const key = `${hit.rule}:${(afterLines[hit.line - 1] ?? "").trim()}`;
		const remaining = priorCounts.get(key) ?? 0;
		if (remaining > 0) {
			priorCounts.set(key, remaining - 1);
			return false;
		}
		return true;
	});
}
function appendAgentsWriteViolations(relPath, content, edits, materialized, violations) {
	if (!isAgentsIndexPath(relPath)) return;
	const agentsHits = materialized ? collectIntroducedAgentsViolations(materialized.before, materialized.after) : edits && edits.length > 0 ? scanAgentsBulletIndexLines(content, { checkProseParagraphs: false }).filter((hit) => hit.rule !== "unlinked-agent-bullet") : scanAgentsBulletIndexLines(content);
	if (agentsHits.length === 0) return;
	const sample = agentsHits.slice(0, 3).map((h) => `${h.rule}@L${h.line}`).join(", ");
	violations.push({
		rule: "agents-index-bloat",
		message: `Write to "${relPath}" violates thin bullet-index discipline (${sample}): ${agentsHits[0].message}`,
		guidance: "Keep AGENTS.md strictly as a short bullet index pointing out to topic docs (agents/*.md or docs/{pulk,repo}/agents.md/*.md); move inline rule prose, examples, and details into the linked topic doc."
	});
}
function appendWriteContentViolations(rootDir, relPath, content, edits, skipCodeChecks, violations) {
	const materialized = applyHunksToDiskFile(path.resolve(rootDir, relPath), edits);
	const effectiveDoc = materialized ? materialized.after : content;
	appendAgentsWriteViolations(relPath, content, edits, materialized, violations);
	if (isTimelessDocPath(relPath)) {
		const docHits = checkTimelessDocsText(relPath, effectiveDoc);
		if (docHits.length > 0) {
			const sample = docHits.slice(0, 3).map((h) => `${h.rule} "${h.match}"`).join("; ");
			violations.push({
				rule: "timeless-docs",
				message: `Doc write to "${relPath}" violates timeless-docs policy (${sample}).`,
				guidance: "Remove dates, implementation-stage phase/wave/tier labels, rollout vN tags, and \"shipped\" phrasing before writing docs."
			});
		}
		const prHits = scanDocUnlinkedPrRefs(relPath, effectiveDoc);
		if (prHits.length > 0) {
			const sample = prHits.slice(0, 3).map((h) => `"${h.ref}"@L${h.line}`).join(", ");
			violations.push({
				rule: "unlinked-pr-ref",
				message: `Doc write to "${relPath}" contains unlinked bare PR/issue reference(s) (${sample}).`,
				guidance: `Always link pull requests instead of writing bare PR numbers (for example ${prHits[0].suggestion}), or backtick literal tokens.`
			});
		}
	}
	if (skipCodeChecks) return;
	const forkHits = checkForkBombText(relPath, content);
	if (forkHits.length > 0) {
		const sample = forkHits.slice(0, 3).map((h) => `${h.rule}@L${h.line}`).join(", ");
		violations.push({
			rule: "fork-bomb-hazard",
			message: `Write to "${relPath}" introduces a fork-bomb or runaway worker-pool hazard (${sample}).`,
			guidance: forkHits[0].message
		});
	}
	if (isMonitoredSourcePath(relPath)) {
		const sourceInvariants = loadSourceInvariants();
		const invHits = sourceInvariants ? sourceInvariants.checkSourceInvariantsText(relPath, content) : [];
		if (invHits.length > 0) {
			const sample = invHits.slice(0, 3).map((h) => `${h.rule}@L${h.line}`).join(", ");
			const fixRes = sourceInvariants.fixSourceInvariantsText(relPath, content);
			violations.push({
				rule: "source-invariants",
				message: `Source write to "${relPath}" violates ${invHits.length} invariant(s) (${sample}).`,
				guidance: fixRes.changed ? `Run \`node packages/check/codify/invariants/run.mts --fix\` or apply the mechanical fix (${fixRes.fixes.length} auto-fixable).` : invHits[0].message
			});
		}
	}
	if (ROLLDOWN_HOOK_TARGET_RE.test(relPath)) {
		const rdHits = checkRolldownConfigText(relPath, content);
		if (rdHits.length > 0) {
			const sample = rdHits.slice(0, 3).map((h) => `${h.rule}@L${h.line}`).join(", ");
			violations.push({
				rule: "rolldown-config",
				message: `Rolldown config write to "${relPath}" violates ${rdHits.length} rule(s) (${sample}).`,
				guidance: rdHits[0].message
			});
		}
	}
}
const DEFAULT_PROTECTED_DATA_FILES = {
	"data/upstream/budget.json": "Ratchet upstream untried-perf ceilings downward via `node .pulk/scripts/repository/commands.mts upstream:check --ratchet` instead of hand-editing \"data/upstream/budget.json\".",
	"data/upstream/backlog.json": "Update or curate upstream backlog entries via `node .pulk/scripts/repository/commands.mts upstream:watch` instead of hand-editing \"data/upstream/backlog.json\".",
	"data/codify-floor.json": "Ratchet Codify floor baseline via `node packages/check/codify/checks/codify-floor.mts --write-baseline` instead of hand-editing \"data/codify-floor.json\"."
};
function evaluateFileWrite(targetPath, options = {}) {
	const rootDir = options.rootDir ?? REPO_ROOT;
	const relPath = normalizeTargetPath(targetPath, rootDir);
	const { scriptOutputs, outputDirs } = resolveManifestRules(options);
	const protectedData = {
		...DEFAULT_PROTECTED_DATA_FILES,
		...options.protectedDataFiles
	};
	const violations = [];
	if (scriptOutputs.includes(relPath)) violations.push({
		rule: "script-output-write",
		message: `Direct file write to script output "${relPath}" is blocked.`,
		guidance: `Update its owning .mts generator in ${DEFAULT_OUTPUTS_MANIFEST} and re-run \`pnpm run gen\` instead of hand-editing "${relPath}".`
	});
	else if (isGeneratedFilename(relPath) || matchesOutputDir(relPath, outputDirs)) violations.push({
		rule: "script-output-write",
		message: `Direct write to generated output path "${relPath}" is blocked.`,
		guidance: `Create or extend a committed .mts generator under scripts/gen/, register "${relPath}" in ${DEFAULT_OUTPUTS_MANIFEST}, and generate it via \`pnpm run gen\`.`
	});
	else if (relPath && Object.hasOwn(protectedData, relPath)) violations.push({
		rule: "protected-data-write",
		message: `Direct file write to protected data file "${relPath}" is blocked.`,
		guidance: protectedData[relPath]
	});
	if (options.content) appendWriteContentViolations(rootDir, relPath, options.content, options.edits, Boolean(options.skipCodeChecks), violations);
	return {
		decision: violations.length === 0 ? "allow" : options.warnOnly ? "warn" : "block",
		command: "",
		targetPath: relPath,
		violations,
		suggestions: []
	};
}
function detectOutputWrite(command, options) {
	const writePattern = /(?:>>?|\|\s*tee(?:\s+-a)?|\b(?:cp|mv)\s+\S+)\s+['"]?([^\s'"|;&]+)/gu;
	let match = writePattern.exec(command);
	if (match === null) return;
	const { scriptOutputs, outputDirs } = resolveManifestRules(options);
	const protectedData = options.protectedDataFiles ?? {};
	const rootDir = options.rootDir ?? REPO_ROOT;
	while (match !== null) {
		const target = normalizeTargetPath(match[1] ?? "", rootDir);
		if (scriptOutputs.includes(target) || isGeneratedFilename(target) || matchesOutputDir(target, outputDirs)) return {
			rule: "script-output-write",
			message: `Direct shell write to script output "${target}" is blocked.`,
			guidance: `Update its owning .mts generator listed in ${DEFAULT_OUTPUTS_MANIFEST} and run \`pnpm run gen\` instead of overwriting "${target}" directly.`
		};
		if (target && Object.hasOwn(protectedData, target)) return {
			rule: "protected-data-write",
			message: `Direct shell write to protected data file "${target}" is blocked.`,
			guidance: protectedData[target]
		};
		match = writePattern.exec(command);
	}
}
const registryRedirectCache = /* @__PURE__ */ new Map();
function loadRegistryRedirectRules(rootDir) {
	const regPath = path.resolve(rootDir, DEFAULT_ACTIONS_REGISTRY);
	if (!existsSync(regPath)) return [];
	try {
		const mtimeMs = statSync(regPath).mtimeMs;
		const cached = registryRedirectCache.get(regPath);
		if (cached && cached.mtimeMs === mtimeMs) return cached.rules;
		const reg = JSON.parse(readFileSync(regPath, "utf8"));
		const rules = compileRegistryRedirectRules(reg.redirects ?? []);
		registryRedirectCache.set(regPath, {
			mtimeMs,
			rules
		});
		return rules;
	} catch {
		return [];
	}
}
const portlessConfigCache = /* @__PURE__ */ new Map();
function defaultPortlessApp(rootDir) {
	const base = path.basename(path.resolve(rootDir)).toLowerCase();
	return domainToASCII(base).replace(/[^a-z0-9-]+/gu, "-").replace(/^-+|-+$/gu, "") || base.replace(/[^a-z0-9-]+/gu, "-").replace(/^-+|-+$/gu, "") || "pulk";
}
function loadPortlessConfig(rootDir) {
	const fallbackApp = defaultPortlessApp(rootDir);
	const configPath = path.resolve(rootDir, ".pulk/config.json");
	if (!existsSync(configPath)) return { app: fallbackApp };
	try {
		const mtimeMs = statSync(configPath).mtimeMs;
		const cached = portlessConfigCache.get(configPath);
		if (cached && cached.mtimeMs === mtimeMs) return cached.config;
		const raw = JSON.parse(readFileSync(configPath, "utf8"))?.portless;
		const config = {
			app: (raw && typeof raw === "object" && typeof raw.app === "string" && raw.app.trim() ? raw.app.trim() : void 0) || fallbackApp,
			...raw && typeof raw === "object" && typeof raw.serveCommand === "string" && raw.serveCommand.trim() ? { serveCommand: raw.serveCommand.trim() } : {}
		};
		portlessConfigCache.set(configPath, {
			mtimeMs,
			config
		});
		return config;
	} catch {
		return { app: fallbackApp };
	}
}
function evaluateShellCommand(command, options = {}) {
	const trimmed = command.trim();
	if (!trimmed) return {
		decision: "allow",
		command: trimmed,
		violations: [],
		suggestions: []
	};
	const maxChars = options.maxInlineChars ?? 140;
	const maxLines = options.maxInlineLines ?? 2;
	const violations = [];
	const outputHit = detectOutputWrite(trimmed, options);
	if (outputHit) violations.push(outputHit);
	const rootDir = options.rootDir ?? REPO_ROOT;
	const registryRedirects = loadRegistryRedirectRules(rootDir);
	for (const redirectHit of findCommandRedirects(trimmed, registryRedirects)) violations.push({
		rule: "canonical-script-redirect",
		message: redirectHit.reason,
		guidance: `Run \`${redirectHit.canonicalCommand}\` instead.`
	});
	const portlessConfig = options.portlessConfig ?? loadPortlessConfig(rootDir);
	violations.push(...evaluateShellPolicyRules(trimmed, maxChars, maxLines, portlessConfig));
	const catalog = violations.length > 0 ? options.catalog ?? options.loadCatalog?.() : void 0;
	const suggestions = catalog ? findCatalogMatches(catalog, trimmed).slice(0, 5).map((entry) => `node ${entry.path}`) : [];
	return {
		decision: violations.length === 0 ? "allow" : options.warnOnly ? "warn" : "block",
		command: trimmed,
		violations,
		suggestions
	};
}
function extractCommandFromHookPayload(rawInput) {
	return parseHookPayload(rawInput).command ?? "";
}
function loadManifestRules(rootDir) {
	if (!existsSync(path.resolve(rootDir, ".config/script-outputs.json"))) return {
		scriptOutputs: [],
		outputDirs: []
	};
	try {
		const manifest = loadOutputsManifest(rootDir);
		return {
			scriptOutputs: manifest.outputs.map((entry) => entry.output),
			outputDirs: manifest.outputDirs ?? []
		};
	} catch {
		return {
			scriptOutputs: [],
			outputDirs: []
		};
	}
}
function resolveHookRequest(args, stdinText) {
	const directCommand = readFlagValue(args, "--command");
	if (directCommand) return {
		protocol: "raw",
		kind: "shell",
		command: directCommand
	};
	const directPath = readFlagValue(args, "--path");
	if (directPath) return {
		protocol: "raw",
		kind: "write",
		targetPath: directPath
	};
	const rawInput = stdinText ?? (!process$1.stdin.isTTY ? readFileSync(0, "utf8") : "");
	return parseHookPayload(rawInput);
}
function evaluateAssistantReply(replyText, options = {}) {
	const hits = scanReplyUnlinkedPrRefs(replyText);
	if (hits.length === 0) return {
		decision: "allow",
		command: "",
		violations: [],
		suggestions: []
	};
	const sample = hits.slice(0, 4).map((h) => `"${h.ref}" -> ${h.suggestion}`).join("; ");
	const violations = [{
		rule: "unlinked-pr-ref",
		message: `Reply references pull request(s) by bare number without a clickable link (${hits.map((h) => h.ref).join(", ")}).`,
		guidance: `Always link pull requests with a clickable Markdown link or URL (${sample}), or backtick literal tokens.`
	}];
	return {
		decision: options.warnOnly ? "warn" : "block",
		command: "",
		violations,
		suggestions: []
	};
}
function evaluateHookRequest(request, evalOptions) {
	if (request.kind === "stop") return evaluateAssistantReply(request.replyText ?? extractLastAssistantTextFromTranscript(request.transcriptPath), evalOptions);
	if (request.kind === "write") return evaluateFileWrite(request.targetPath ?? "", {
		...evalOptions,
		...request.content !== void 0 ? { content: request.content } : {},
		...request.edits !== void 0 ? { edits: request.edits } : {}
	});
	if (request.kind === "shell") return evaluateShellCommand(request.command ?? "", evalOptions);
	return {
		decision: "allow",
		command: "",
		violations: [],
		suggestions: []
	};
}
function emitHookResult(evaluation, args, protocol, eventKind = "PreToolUse") {
	const formatted = formatHarnessResponse(protocol, evaluation, eventKind);
	if (formatted !== void 0) {
		if (formatted.stdout !== void 0) console.log(formatted.stdout);
		return formatted.exitCode;
	}
	if (args.includes("--json")) console.log(JSON.stringify(evaluation, null, 2));
	else if (evaluation.violations.length > 0) {
		for (const violation of evaluation.violations) {
			console.error(`[codify:${violation.rule}] ${violation.message}`);
			console.error(`  -> ${violation.guidance}`);
		}
		if (evaluation.suggestions.length > 0) console.error(`  Existing scripts to consider: ${evaluation.suggestions.join(", ")}`);
	}
	return evaluation.decision === "block" ? 2 : 0;
}
function loadCachedCatalog(rootDir) {
	const cachedPath = path.resolve(rootDir, DEFAULT_CATALOG_PATH);
	if (existsSync(cachedPath)) try {
		const parsed = JSON.parse(readFileSync(cachedPath, "utf8"));
		if (parsed && Array.isArray(parsed.scripts)) return parsed;
	} catch {}
	return buildScriptCatalog(rootDir);
}
function handleUserPromptSubmitCli(rootDir, stdinText) {
	const raw = stdinText ?? (process$1.stdin.isTTY ? "" : readFileSync(0, "utf8"));
	let prompt = raw.trim();
	try {
		const parsed = JSON.parse(raw);
		prompt = (parsed.prompt ?? parsed.user_prompt ?? "").trim();
	} catch {}
	const matches = prompt ? routeIntent(buildActionsRegistry(rootDir, loadCachedCatalog(rootDir)), prompt, 5) : [];
	const out = { decision: "allow" };
	if (matches.length > 0) out.additionalContext = `Canonical scripts matching prompt:\n${matches.map((m) => `- ${m.command} \u2014 ${m.describe}`).join("\n")}`;
	console.log(JSON.stringify(out));
	return 0;
}
function runHookCli(args, rootDir = REPO_ROOT, stdinText, extraOptions = {}) {
	const event = readFlagValue(args, "--event");
	if (event === "UserPromptSubmit") return handleUserPromptSubmitCli(rootDir, stdinText);
	const rawRequest = resolveHookRequest(args, stdinText);
	const isStopEvent = event?.toLowerCase() === "stop";
	const request = isStopEvent && rawRequest.kind !== "stop" ? {
		protocol: rawRequest.protocol,
		kind: "stop",
		...rawRequest.replyText !== void 0 ? { replyText: rawRequest.replyText } : rawRequest.command ? { replyText: rawRequest.command } : {},
		...rawRequest.transcriptPath !== void 0 ? { transcriptPath: rawRequest.transcriptPath } : {}
	} : rawRequest;
	return emitHookResult(evaluateHookRequest(request, {
		warnOnly: args.includes("--warn-only"),
		loadManifest: () => loadManifestRules(rootDir),
		loadCatalog: () => loadCachedCatalog(rootDir),
		rootDir,
		...extraOptions
	}), args, resolveOutputProtocol(readFlagValue(args, "--format"), request.protocol), request.kind === "stop" || isStopEvent ? "Stop" : "PreToolUse");
}
const meta$1 = {
	describe: "Agent-agnostic PreToolUse hook enforcing codify on shell commands, script outputs, and timeless docs",
	help: "Usage: node check-shell-hook.mts [--command \"<cmd>\"|--path \"<file>\"] [--format auto|agents|claude|codex|cursor] [--warn-only] [--json]",
	json: "native",
	intents: ["check shell hook"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runHookCli, meta$1);

const meta = {
	describe: "Agent-agnostic bundled PreToolUse hook enforcing codify on shell commands, script outputs, and timeless docs",
	help: "Usage: node codify-hook.generated.mjs [--command \"<cmd>\"|--path \"<file>\"] [--format auto|agents|claude|codex|cursor] [--warn-only] [--json]",
	json: "native",
	mutates: false,
	intents: ["run bundled codify pretooluse hook", "evaluate shell command hook policy"]
};
if (isMainModule(import.meta.url, process.argv[1], true)) runMain(runHookCli, meta);

export { REPO_ROOT, evaluateAssistantReply, evaluateFileWrite, evaluateHookRequest, evaluateShellCommand, extractCommandFromHookPayload, findRepoRoot, formatBlockReason, formatHarnessResponse, isMainModule, loadCachedCatalog, parseHookPayload, renderAgentHooksConfig, resolveOutputProtocol, runHookCli, runMain };