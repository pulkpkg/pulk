//# allFunctionsCalledOnLoad
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import process$1 from "node:process";
import { fileURLToPath } from "node:url";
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
function getGitTrackedFileSet(rootDir) {
	return loadGitSnapshot(rootDir)?.trackedSet;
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
function readFlagValue(args, flag) {
	const index = args.indexOf(flag);
	if (index !== -1 && args[index + 1]) return args[index + 1];
	const prefix = `${flag}=`;
	const inline = args.find((arg) => arg.startsWith(prefix));
	return inline ? inline.slice(prefix.length) : void 0;
}
function createWalkCtx() {
	return {
		files: [],
		fileSet: /* @__PURE__ */ new Set(),
		symlinks: [],
		byBase: /* @__PURE__ */ new Map(),
		byTopDir: /* @__PURE__ */ new Map(),
		bySubDir: /* @__PURE__ */ new Map(),
		dirChildren: /* @__PURE__ */ new Map()
	};
}
function ensureBucket(map, key) {
	let bucket = map.get(key);
	if (!bucket) {
		bucket = [];
		map.set(key, bucket);
	}
	return bucket;
}
function recordIndexedFile(ctx, rel, base, relDir, topBucket, subBucket, children) {
	const item = {
		rel,
		base,
		dir: relDir
	};
	ctx.files.push(item);
	ctx.fileSet.add(rel);
	children.push(item);
	topBucket?.push(item);
	subBucket?.push(item);
	const list = ctx.byBase.get(base);
	if (list) list.push(rel);
	else ctx.byBase.set(base, [rel]);
}
function walkIndex(ctx, currentDir, relDir, topBucket, subBucket) {
	const children = [];
	for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
		const name = entry.name;
		if (DEFAULT_SKIP_DIRS.has(name)) continue;
		const rel = relDir ? `${relDir}/${name}` : name;
		if (entry.isSymbolicLink()) ctx.symlinks.push(rel);
		else if (entry.isDirectory()) {
			if (DEFAULT_SKIP_REL_DIRS.has(rel)) continue;
			const nextTop = topBucket ?? ensureBucket(ctx.byTopDir, name);
			const nextSub = subBucket ?? (topBucket ? ensureBucket(ctx.bySubDir, rel) : void 0);
			walkIndex(ctx, currentDir + path.sep + name, rel, nextTop, nextSub);
		} else if (entry.isFile()) recordIndexedFile(ctx, rel, name, relDir, topBucket, subBucket, children);
	}
	if (children.length > 0) ctx.dirChildren.set(relDir, children);
}
function finalizeIndex(resolved, ctx, gitSnapshot) {
	return {
		rootDir: resolved,
		files: ctx.files,
		fileSet: ctx.fileSet,
		symlinks: ctx.symlinks.toSorted(),
		byBase: ctx.byBase,
		byTopDir: ctx.byTopDir,
		bySubDir: ctx.bySubDir,
		dirChildren: ctx.dirChildren,
		textCache: /* @__PURE__ */ new Map(),
		jsonCache: /* @__PURE__ */ new Map(),
		grepCache: /* @__PURE__ */ new Map(),
		...gitSnapshot !== void 0 ? { gitSnapshot } : {}
	};
}
function getIndexByExt(index) {
	if (index.byExt) return index.byExt;
	const byExt = /* @__PURE__ */ new Map();
	for (const [base, paths] of index.byBase) {
		const dot = base.lastIndexOf(".");
		if (dot > 0) {
			const ext = base.slice(dot);
			const list = byExt.get(ext);
			if (list) list.push(...paths);
			else byExt.set(ext, [...paths]);
		}
	}
	index.byExt = byExt;
	return byExt;
}
function buildRepoFileIndex(rootDir) {
	const resolved = path.resolve(rootDir);
	const ctx = createWalkCtx();
	if (existsSync(resolved)) walkIndex(ctx, resolved, "", void 0, void 0);
	return finalizeIndex(resolved, ctx);
}
function getActiveRepoFileIndex(rootDir) {
	return activeRepoIndexes.get(path.resolve(rootDir));
}
function withRepoFileIndex(rootDir, fn) {
	const resolved = path.resolve(rootDir);
	const existing = activeRepoIndexes.get(resolved);
	if (existing) return fn(existing);
	const created = buildRepoFileIndex(resolved);
	activeRepoIndexes.set(resolved, created);
	try {
		return fn(created);
	} finally {
		activeRepoIndexes.delete(resolved);
	}
}
function hasRepoFile(rootDir, relPath) {
	const index = getActiveRepoFileIndex(rootDir);
	return index ? index.fileSet.has(relPath) : existsSync(path.resolve(rootDir, relPath));
}
function readRepoDirFiles(rootDir, relDir) {
	const index = getActiveRepoFileIndex(rootDir);
	if (index) {
		const entries = index.dirChildren.get(relDir);
		return entries ? entries.map((item) => item.base) : void 0;
	}
	const absDir = path.resolve(rootDir, relDir);
	if (!existsSync(absDir)) return void 0;
	return readdirSync(absDir, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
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

const DEFAULT_MAX_INDEX_LINES = 40;
const DEFAULT_MAX_INDEX_BYTES = 40960;
const AGENT_LINK_RE = /\[[^\]]+\]\((agents\/[^)\s#]+\.md)(?:#[^)\s]*)?\)/gu;
function extractAgentDocLinks(markdown) {
	const links = /* @__PURE__ */ new Set();
	for (const match of markdown.matchAll(AGENT_LINK_RE)) if (match[1]) links.add(match[1]);
	return [...links].toSorted();
}
function checkAgentsIndex(rootDir = REPO_ROOT, options = {}) {
	const maxLines = options.maxLines ?? 40;
	const indexPath = path.resolve(rootDir, "AGENTS.md");
	const agentsDir = path.resolve(rootDir, "agents");
	const hasIndex = existsSync(indexPath);
	const hasAgentsDir = existsSync(agentsDir);
	if (!hasIndex && !hasAgentsDir) return {
		ok: true,
		present: false,
		nonEmptyLines: 0,
		indexedDocs: [],
		violations: []
	};
	const violations = [];
	const content = hasIndex ? readFileSync(indexPath, "utf8") : "";
	const nonEmptyLines = content.split("\n").filter((line) => line.trim().length > 0).length;
	const indexedDocs = extractAgentDocLinks(content);
	const indexedSet = new Set(indexedDocs);
	if (hasIndex && hasAgentsDir && nonEmptyLines > maxLines) violations.push({
		rule: "agents-index-too-long",
		path: "AGENTS.md",
		message: `AGENTS.md has ${nonEmptyLines} non-empty lines (limit ${maxLines}); move inline rules into agents/*.md.`
	});
	const byteLength = Buffer.byteLength(content, "utf8");
	if (hasIndex && byteLength > 40960) violations.push({
		rule: "agents-index-exceeds-byte-cap",
		path: "AGENTS.md",
		message: `AGENTS.md is ${byteLength} bytes (limit ${DEFAULT_MAX_INDEX_BYTES} bytes); keep it a thin index.`
	});
	const seenLinks = /* @__PURE__ */ new Set();
	for (const match of content.matchAll(AGENT_LINK_RE)) {
		const relDoc = match[1];
		if (seenLinks.has(relDoc)) violations.push({
			rule: "duplicate-agent-doc-link",
			path: relDoc,
			message: `AGENTS.md links to "${relDoc}" more than once.`
		});
		else seenLinks.add(relDoc);
	}
	for (const relDoc of indexedDocs) if (!existsSync(path.resolve(rootDir, relDoc))) violations.push({
		rule: "broken-agent-doc-link",
		path: relDoc,
		message: `AGENTS.md links to missing doc "${relDoc}".`
	});
	if (hasAgentsDir) {
		const actualDocs = [];
		collectFiles(rootDir, agentsDir, (name) => name.endsWith(".md"), actualDocs);
		for (const relDoc of actualDocs.toSorted()) if (!indexedSet.has(relDoc)) violations.push({
			rule: "orphan-agent-doc",
			path: relDoc,
			message: `Agent doc "${relDoc}" is not indexed in AGENTS.md.`
		});
	}
	return {
		ok: violations.length === 0,
		present: true,
		nonEmptyLines,
		indexedDocs,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/check-agents-index.mts --json",
			...v
		}))
	};
}
function runCheckAgentsIndexCli(args, rootDir = REPO_ROOT) {
	const maxLinesRaw = readFlagValue(args, "--max-lines");
	const summary = checkAgentsIndex(rootDir, { maxLines: maxLinesRaw ? Number.parseInt(maxLinesRaw, 10) : 40 });
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`AGENTS.md index check passed (${summary.indexedDocs.length} doc(s) indexed, ${summary.nonEmptyLines} lines).`);
	else for (const violation of summary.violations) console.error(`FAIL [${violation.rule}] ${violation.path}: ${violation.message}`);
	return summary.ok ? 0 : 1;
}
const meta$26 = {
	describe: "Verify AGENTS.md stays a thin index with no broken links or orphan agents/*.md docs",
	help: "Usage: node check-agents-index.mts [--max-lines 40] [--json]",
	json: "native",
	intents: ["check agents index"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckAgentsIndexCli, meta$26);

const DRIVE_PATH_RE = /^[a-zA-Z]:/u;
const BLOCK_SCALAR_RE$1 = /^[|>][+-]?\d*$/u;
function isSequenceItem$1(trimmed) {
	return trimmed === "-" || trimmed.startsWith("- ") || trimmed.startsWith("-	");
}
function unquoteYamlScalar(trimmed, quote) {
	for (let i = 1, { length } = trimmed; i < length; i += 1) {
		if (quote === "\"" && trimmed[i] === "\\") {
			i += 1;
			continue;
		}
		if (quote === "'" && trimmed[i] === "'" && trimmed[i + 1] === "'") {
			i += 1;
			continue;
		}
		if (trimmed[i] === quote) return trimmed.slice(1, i).trim();
	}
	return trimmed.slice(1).trim();
}
function stripYamlScalar(raw) {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.startsWith("#")) return "";
	if (trimmed[0] === "\"" || trimmed[0] === "'") return unquoteYamlScalar(trimmed, trimmed[0]);
	const hashIndex = trimmed.search(/\s#/u);
	return (hashIndex === -1 ? trimmed : trimmed.slice(0, hashIndex)).trim();
}
function parseInlineArray(raw) {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return [];
	const inner = trimmed.slice(1, -1).trim();
	if (!inner) return [];
	return inner.split(",").map((item) => stripYamlScalar(item)).filter(Boolean);
}
function isSafeRelativeDir(dir) {
	const normalized = dir.trim().replaceAll("\\", "/");
	if (!normalized || normalized.startsWith("/") || DRIVE_PATH_RE.test(normalized)) return false;
	return !normalized.split("/").includes("..");
}
function parseFlowTestConfigs(raw) {
	const configs = [];
	for (const match of raw.matchAll(/\{([^}]*)\}/gu)) {
		const body = match[1] ?? "";
		const testDirMatch = /\btestDir\s*:\s*([^,}]+)/u.exec(body);
		const snapMatch = /\bsnapshotDir\s*:\s*([^,}]+)/u.exec(body);
		const testDir = testDirMatch?.[1] ? stripYamlScalar(testDirMatch[1]) : "";
		const snapshotDir = snapMatch?.[1] ? stripYamlScalar(snapMatch[1]) : "";
		if (testDir) configs.push(snapshotDir ? {
			testDir,
			snapshotDir
		} : { testDir });
	}
	return configs;
}
function flushPendingTest(state) {
	if (state.currentTest?.testDir) state.testConfigs.push(state.currentTest.snapshotDir ? {
		testDir: state.currentTest.testDir,
		snapshotDir: state.currentTest.snapshotDir
	} : { testDir: state.currentTest.testDir });
	state.currentTest = void 0;
}
function applyConfigHeader(trimmed, state) {
	flushPendingTest(state);
	const match = /^(ruleDirs|utilDirs|testConfigs)\s*:(.*)$/u.exec(trimmed);
	if (!match) {
		state.section = void 0;
		return;
	}
	const key = match[1];
	const rest = stripYamlScalar(match[2] ?? "");
	if (rest.startsWith("[") && rest.endsWith("]")) {
		if (key === "ruleDirs") state.ruleDirs.push(...parseInlineArray(rest));
		else if (key === "utilDirs") state.utilDirs.push(...parseInlineArray(rest));
		else state.testConfigs.push(...parseFlowTestConfigs(rest));
		state.section = void 0;
		return;
	}
	state.section = key;
}
function applyTestConfigLine(trimmed, seqItem, state) {
	if (seqItem) {
		flushPendingTest(state);
		const afterDash = trimmed.slice(1).trim();
		if (afterDash.startsWith("{")) {
			state.testConfigs.push(...parseFlowTestConfigs(afterDash));
			return;
		}
		state.currentTest = {};
	}
	const fieldLine = seqItem ? trimmed.slice(1).trim() : trimmed;
	const fieldMatch = /^(testDir|snapshotDir)\s*:\s*(.+)$/u.exec(fieldLine);
	if (fieldMatch?.[1] && fieldMatch[2]) {
		state.currentTest ??= {};
		const value = stripYamlScalar(fieldMatch[2]);
		if (value) state.currentTest[fieldMatch[1]] = value;
	}
}
function parseSgConfigFull(text) {
	const state = {
		ruleDirs: [],
		utilDirs: [],
		testConfigs: [],
		section: void 0,
		currentTest: void 0
	};
	for (const rawLine of text.split(/\r?\n/u)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
		const isIndented = rawLine.startsWith(" ") || rawLine.startsWith("	");
		const seqItem = isSequenceItem$1(trimmed);
		if (!isIndented && !seqItem) {
			applyConfigHeader(trimmed, state);
			continue;
		}
		if (state.section === "ruleDirs" || state.section === "utilDirs") {
			if (seqItem) {
				const value = stripYamlScalar(trimmed.slice(1));
				if (value) state[state.section].push(value);
			}
		} else if (state.section === "testConfigs") applyTestConfigLine(trimmed, seqItem, state);
	}
	flushPendingTest(state);
	return {
		ruleDirs: state.ruleDirs,
		utilDirs: state.utilDirs,
		testConfigs: state.testConfigs
	};
}
function splitYamlDocuments(text) {
	const docs = [];
	let current = [];
	const flush = () => {
		if (current.some((line) => {
			const t = line.trim();
			return Boolean(t) && !t.startsWith("#");
		})) docs.push(current.join("\n"));
		current = [];
	};
	for (const rawLine of text.split(/\r?\n/u)) {
		if (/^(?:---|\.\.\.)(?:\s|$)/u.test(rawLine)) {
			flush();
			continue;
		}
		current.push(rawLine);
	}
	flush();
	return docs.length > 0 ? docs : [""];
}
function applyDocTopLevelKey(rawLine, state) {
	state.activeKey = void 0;
	const match = /^([A-Za-z_][\w-]*)\s*:(.*)$/u.exec(rawLine);
	if (!match) return;
	const key = match[1];
	const rawValue = (match[2] ?? "").trim();
	const value = stripYamlScalar(rawValue);
	if (key === "id") state.fields.id = value || void 0;
	else if (key === "language") state.fields.language = value || void 0;
	else if (key === "severity") state.fields.severity = value || void 0;
	else if (key === "message") {
		if (!value || BLOCK_SCALAR_RE$1.test(value)) state.activeKey = "message";
		else state.fields.message = value;
	} else if (key === "rule") state.fields.hasRule = true;
	else if (key === "valid" || key === "invalid") applyCaseKey(key, rawValue, state);
}
function applyCaseKey(key, rawValue, state) {
	if (!rawValue.startsWith("[")) {
		state.activeKey = key;
		return;
	}
	if (parseInlineArray(rawValue).length > 0) {
		if (key === "valid") state.fields.hasValidCase = true;
		else state.fields.hasInvalidCase = true;
	}
}
function readTopLevelFields(text) {
	const state = {
		fields: {
			id: void 0,
			language: void 0,
			severity: void 0,
			message: void 0,
			hasRule: false,
			hasValidCase: false,
			hasInvalidCase: false
		},
		activeKey: void 0
	};
	for (const rawLine of text.split(/\r?\n/u)) {
		const trimmed = rawLine.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const isIndented = rawLine.startsWith(" ") || rawLine.startsWith("	");
		const seqItem = isSequenceItem$1(trimmed);
		if (!isIndented && !seqItem) {
			applyDocTopLevelKey(rawLine, state);
			continue;
		}
		if (state.activeKey === "message" && isIndented) state.fields.message = state.fields.message ? `${state.fields.message} ${trimmed}` : trimmed;
		else if (state.activeKey === "valid" && seqItem) state.fields.hasValidCase = true;
		else if (state.activeKey === "invalid" && seqItem) state.fields.hasInvalidCase = true;
	}
	return state.fields;
}

const VALID_SEVERITIES = /* @__PURE__ */ new Set([
	"error",
	"warning",
	"info",
	"hint"
]);
const KEBAB_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
function checkAstGrepConfigText(text, relPath = "sgconfig.yml") {
	const violations = [];
	const parsed = parseSgConfigFull(text);
	if (parsed.ruleDirs.length === 0) violations.push({
		file: relPath,
		rule: "ast-grep-missing-rule-dirs",
		message: `${relPath} must declare at least one entry in ruleDirs.`
	});
	const allDirs = [
		...parsed.ruleDirs,
		...parsed.utilDirs,
		...parsed.testConfigs.flatMap((cfg) => cfg.snapshotDir ? [cfg.testDir, cfg.snapshotDir] : [cfg.testDir])
	];
	for (const dir of allDirs) if (!isSafeRelativeDir(dir)) violations.push({
		file: relPath,
		rule: "ast-grep-unsafe-dir",
		message: `Directory "${dir}" in ${relPath} must be a relative path inside the repository.`
	});
	return violations;
}
function validateTestFields(fields, relPath, violations) {
	if (!fields.id || !KEBAB_ID_RE.test(fields.id)) violations.push({
		file: relPath,
		rule: "ast-grep-invalid-rule-id",
		message: `Rule test "${relPath}" must declare a valid kebab-case rule id.`
	});
	if (!fields.hasValidCase && !fields.hasInvalidCase) violations.push({
		file: relPath,
		rule: "ast-grep-empty-rule-test",
		message: `Rule test "${relPath}" must declare at least one valid or invalid test list.`
	});
}
function validateRuleFields(fields, relPath, violations) {
	if (!fields.id || !KEBAB_ID_RE.test(fields.id)) violations.push({
		file: relPath,
		rule: "ast-grep-invalid-rule-id",
		message: `Rule "${relPath}" must declare a kebab-case id (for example "no-eval-call").`
	});
	if (!fields.language) violations.push({
		file: relPath,
		rule: "ast-grep-missing-language",
		message: `Rule "${relPath}" must declare a target language.`
	});
	if (!fields.hasRule) violations.push({
		file: relPath,
		rule: "ast-grep-missing-rule",
		message: `Rule "${relPath}" must declare a rule matcher block.`
	});
	if (!fields.message) violations.push({
		file: relPath,
		rule: "ast-grep-missing-message",
		message: `Rule "${relPath}" must declare a non-empty diagnostic message.`
	});
	if (fields.severity === "off") violations.push({
		file: relPath,
		rule: "ast-grep-disabled-rule",
		message: `Rule "${relPath}" cannot set severity to "off"; remove or scope the rule instead.`
	});
	else if (fields.severity && !VALID_SEVERITIES.has(fields.severity)) violations.push({
		file: relPath,
		rule: "ast-grep-invalid-severity",
		message: `Rule "${relPath}" has invalid severity "${fields.severity}".`
	});
}
function validateDocFields(fields, relPath, kind, violations) {
	if (kind === "test") {
		validateTestFields(fields, relPath, violations);
		return;
	}
	if (kind === "util") {
		if (!fields.id || !KEBAB_ID_RE.test(fields.id) || !fields.hasRule) violations.push({
			file: relPath,
			rule: "ast-grep-invalid-util",
			message: `Utility matcher "${relPath}" must declare a kebab-case id and a rule block.`
		});
		return;
	}
	validateRuleFields(fields, relPath, violations);
}
function checkAstGrepRuleText(text, relPath, kind = "rule") {
	const ids = [];
	const violations = [];
	for (const docText of splitYamlDocuments(text)) {
		const fields = readTopLevelFields(docText);
		validateDocFields(fields, relPath, kind, violations);
		if (fields.id) ids.push(fields.id);
	}
	return {
		id: ids[0],
		ids,
		violations
	};
}
function listYamlFiles(rootDir, relDir, skipAbsDirs = /* @__PURE__ */ new Set()) {
	const absDir = path.resolve(rootDir, relDir);
	if (!existsSync(absDir) || !statSync(absDir).isDirectory()) return [];
	const found = [];
	const baseRel = relDir.replaceAll("\\", "/").replace(/\/+$/u, "");
	const walk = (currentAbs, currentRel) => {
		for (const entry of readdirSync(currentAbs, { withFileTypes: true })) {
			if (entry.name === "__snapshots__") continue;
			const nextAbs = path.join(currentAbs, entry.name);
			if (skipAbsDirs.has(nextAbs)) continue;
			const nextRel = `${currentRel}/${entry.name}`;
			if (entry.isDirectory()) walk(nextAbs, nextRel);
			else if (entry.isFile() && (entry.name.endsWith(".yml") || entry.name.endsWith(".yaml"))) found.push(nextRel);
		}
	};
	walk(absDir, baseRel);
	return found.toSorted();
}
function checkDeclaredDirsExist(rootDir, configRel, dirs, violations) {
	const existing = [];
	for (const dir of dirs) {
		if (!isSafeRelativeDir(dir)) continue;
		const abs = path.resolve(rootDir, dir);
		if (!existsSync(abs) || !statSync(abs).isDirectory()) {
			violations.push({
				file: configRel,
				rule: "ast-grep-missing-dir",
				message: `Directory "${dir}" declared in ${configRel} does not exist.`
			});
			continue;
		}
		existing.push(dir);
	}
	return existing;
}
function scanValidatedDirs(rootDir, dirs, kind, seenRuleIds, seenUtilIds, violations, skipAbsDirs = /* @__PURE__ */ new Set()) {
	let count = 0;
	for (const dir of dirs) for (const relFile of listYamlFiles(rootDir, dir, skipAbsDirs)) {
		count += 1;
		const result = checkAstGrepRuleText(readTextCached(rootDir, relFile), relFile, kind);
		violations.push(...result.violations);
		for (const id of result.ids) if (kind === "rule") {
			if (seenRuleIds.has(id)) violations.push({
				file: relFile,
				rule: "ast-grep-duplicate-rule-id",
				message: `Duplicate ast-grep rule id "${id}" in "${relFile}".`
			});
			seenRuleIds.add(id);
		} else if (kind === "util") {
			if (seenUtilIds.has(id)) violations.push({
				file: relFile,
				rule: "ast-grep-invalid-util",
				message: `Duplicate ast-grep utility id "${id}" in "${relFile}".`
			});
			seenUtilIds.add(id);
		} else if (!seenRuleIds.has(id)) violations.push({
			file: relFile,
			rule: "ast-grep-orphan-rule-test",
			message: `Rule test "${relFile}" references unknown rule id "${id}".`
		});
	}
	return count;
}
function checkAstGrepConfig(rootDir = REPO_ROOT) {
	const configRel = hasRepoFile(rootDir, "sgconfig.yml") ? "sgconfig.yml" : hasRepoFile(rootDir, "sgconfig.yaml") ? "sgconfig.yaml" : void 0;
	if (!configRel) return {
		ok: true,
		present: false,
		checkedFiles: 0,
		violations: []
	};
	const configText = readTextCached(rootDir, configRel);
	const violations = checkAstGrepConfigText(configText, configRel);
	const parsed = parseSgConfigFull(configText);
	const ruleDirs = checkDeclaredDirsExist(rootDir, configRel, parsed.ruleDirs, violations);
	const utilDirs = checkDeclaredDirsExist(rootDir, configRel, parsed.utilDirs, violations);
	const testDirs = checkDeclaredDirsExist(rootDir, configRel, parsed.testConfigs.map((cfg) => cfg.testDir), violations);
	const skipSnapshotDirs = /* @__PURE__ */ new Set();
	for (const cfg of parsed.testConfigs) if (cfg.snapshotDir && isSafeRelativeDir(cfg.testDir) && isSafeRelativeDir(cfg.snapshotDir)) skipSnapshotDirs.add(path.resolve(rootDir, cfg.testDir, cfg.snapshotDir));
	const seenRuleIds = /* @__PURE__ */ new Set();
	const seenUtilIds = /* @__PURE__ */ new Set();
	const checkedFiles = 1 + scanValidatedDirs(rootDir, ruleDirs, "rule", seenRuleIds, seenUtilIds, violations) + scanValidatedDirs(rootDir, utilDirs, "util", seenRuleIds, seenUtilIds, violations) + scanValidatedDirs(rootDir, testDirs, "test", seenRuleIds, seenUtilIds, violations, skipSnapshotDirs);
	return {
		ok: violations.length === 0,
		present: true,
		checkedFiles,
		violations
	};
}
function runCheckAstGrepConfigCli(args, rootDir = REPO_ROOT) {
	const summary = checkAstGrepConfig(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(summary.present ? `ast-grep config check passed (${summary.checkedFiles} file(s) verified).` : "ast-grep config check passed (no sgconfig.yml present).");
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$25 = {
	describe: "Validate sgconfig.yml, ast-grep rules, utilities, and rule tests when present",
	help: "Usage: node check-ast-grep-config.mts [--json]",
	json: "native",
	intents: ["check ast grep config"],
	mutates: false,
	replaces: ["ast-grep scan", "ast-grep test"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckAstGrepConfigCli, meta$25);

function stripJsoncComments(raw) {
	let out = "";
	let inString = false;
	let escaped = false;
	for (let i = 0, { length } = raw; i < length; i += 1) {
		const ch = raw[i];
		const next = raw[i + 1] ?? "";
		if (inString) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === "\"") inString = false;
			continue;
		}
		if (ch === "\"") {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < raw.length && raw[i] !== "\n") i += 1;
			out += "\n";
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
			i += 1;
			continue;
		}
		out += ch;
	}
	return out.replace(/,\s*([}\]])/gu, "$1");
}
function checkTsconfigText(relPath, rawText) {
	const violations = [];
	let parsed;
	try {
		parsed = JSON.parse(stripJsoncComments(rawText));
	} catch (error) {
		violations.push({
			file: relPath,
			rule: "invalid-tsconfig",
			message: `Invalid JSONC in "${relPath}": ${String(error)}`
		});
		return violations;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		violations.push({
			file: relPath,
			rule: "invalid-tsconfig",
			message: `Tsconfig "${relPath}" root must be an object.`
		});
		return violations;
	}
	const opts = parsed.compilerOptions;
	if (opts && typeof opts === "object" && !Array.isArray(opts)) {
		const compilerOptions = opts;
		if (compilerOptions["strict"] === false) violations.push({
			file: relPath,
			rule: "tsconfig-strict-disabled",
			message: `Tsconfig "${relPath}" sets "strict": false; TypeScript strict mode must stay enabled.`
		});
		if (compilerOptions["noImplicitAny"] === false) violations.push({
			file: relPath,
			rule: "tsconfig-no-implicit-any-disabled",
			message: `Tsconfig "${relPath}" sets "noImplicitAny": false; implicit any is forbidden.`
		});
	}
	return violations;
}
function collectTsconfigs(rootDir) {
	const found = [];
	for (const relDir of ["", ".config"]) {
		const names = readRepoDirFiles(rootDir, relDir);
		if (!names) continue;
		for (const name of names) {
			if (!/^tsconfig(?:\.[^/]+)?\.json$/u.test(name)) continue;
			found.push(relDir ? `${relDir}/${name}` : name);
		}
	}
	return [...new Set(found)].toSorted();
}
function checkTsconfigs(rootDir = REPO_ROOT, files) {
	const candidates = files ? [...files].map(toPosix) : collectTsconfigs(rootDir);
	const violations = [];
	let checkedConfigs = 0;
	for (const relPath of candidates) {
		if (!hasRepoFile(rootDir, relPath)) continue;
		checkedConfigs += 1;
		violations.push(...checkTsconfigText(relPath, readTextCached(rootDir, relPath)));
	}
	return {
		ok: violations.length === 0,
		checkedConfigs,
		violations
	};
}
function runCheckTsconfigCli(args, rootDir = REPO_ROOT) {
	const summary = checkTsconfigs(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Tsconfig check passed (${summary.checkedConfigs} config(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$24 = {
	describe: "Validate root and .config/ tsconfig files for JSONC syntax and strict TypeScript settings",
	help: "Usage: node check-tsconfig.mts [--json]",
	json: "native",
	intents: ["check tsconfig"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckTsconfigCli, meta$24);

function appendIndexedNames(byBase, names, found) {
	for (const name of names) {
		const hits = byBase.get(name);
		if (hits) found.push(...hits);
	}
}
function discoverTargetFiles(rootDir, target) {
	const index = getActiveRepoFileIndex(rootDir);
	if (target.kind === "exact") {
		const found = [];
		for (const rel of target.paths) {
			const normalized = rel.replace(/^\.\//u, "");
			if (index ? index.fileSet.has(normalized) : existsSync(path.resolve(rootDir, rel))) found.push(rel);
		}
		return found.toSorted();
	}
	if (target.kind === "root-match") {
		const found = [];
		if (index) {
			for (const item of index.dirChildren.get("") ?? []) if (target.pattern.test(item.base)) found.push(item.base);
			return found.toSorted();
		}
		for (const entry of readdirSync(rootDir, { withFileTypes: true })) if (entry.isFile() && target.pattern.test(entry.name)) found.push(entry.name);
		return found.toSorted();
	}
	if (target.kind === "dir-match") {
		const found = [];
		for (const dir of target.dirs) {
			if (index) {
				for (const item of index.dirChildren.get(dir) ?? []) if (target.pattern.test(item.base)) found.push(item.rel);
				continue;
			}
			const absDir = dir ? path.resolve(rootDir, dir) : rootDir;
			if (!existsSync(absDir)) continue;
			for (const entry of readdirSync(absDir, { withFileTypes: true })) if (entry.isFile() && target.pattern.test(entry.name)) found.push(dir ? `${dir}/${entry.name}` : entry.name);
		}
		return [...new Set(found)].toSorted();
	}
	if (target.kind === "names") {
		const found = [];
		if (index) {
			appendIndexedNames(index.byBase, target.names, found);
			return found.toSorted();
		}
		collectFiles(rootDir, rootDir, (name) => target.names.has(name), found);
		return [...new Set(found)].toSorted();
	}
	if (target.kind === "exts") {
		const found = [];
		if (index) {
			const byExt = getIndexByExt(index);
			for (const ext of target.exts) {
				const hits = byExt.get(ext);
				if (!hits) continue;
				if (target.filter) for (const rel of hits) {
					const slash = rel.lastIndexOf("/");
					const base = slash === -1 ? rel : rel.slice(slash + 1);
					if (target.filter(base)) found.push(rel);
				}
				else found.push(...hits);
			}
			if (target.names) appendIndexedNames(index.byBase, target.names, found);
			return found.length > 1 ? [...new Set(found)].toSorted() : found;
		}
		collectFiles(rootDir, rootDir, (name) => Boolean(target.names?.has(name)) || target.exts.some((ext) => name.endsWith(ext)) && (!target.filter || target.filter(name)), found);
		return [...new Set(found)].toSorted();
	}
	if (target.kind === "union") {
		const found = [];
		for (const sub of target.targets) found.push(...discoverTargetFiles(rootDir, sub));
		return [...new Set(found)].toSorted();
	}
	const found = [];
	const dirs = target.dirs ?? ["."];
	for (const relDir of dirs) {
		const start = path.resolve(rootDir, relDir);
		if (existsSync(start)) collectFiles(rootDir, start, target.match, found);
	}
	return [...new Set(found)].toSorted();
}
function stripLineComment(rawLine, style) {
	if (style === "hash-inline") return rawLine.replace(/#.*$/u, "").trim();
	const trimmed = rawLine.trim();
	if (!trimmed) return "";
	if (style === "hash") return trimmed.startsWith("#") ? "" : trimmed;
	if (style === "hash-semi") return trimmed.startsWith("#") || trimmed.startsWith(";") ? "" : trimmed;
	if (style === "hash-slash") return trimmed.startsWith("#") || trimmed.startsWith("//") ? "" : trimmed;
	if (style === "slash") return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") ? "" : trimmed;
	if (style === "xml") return trimmed.startsWith("<!--") ? "" : trimmed;
	return trimmed;
}
function scanLines(relFile, text, rules, style, matchRawLine) {
	const violations = [];
	const lines = text.split("\n");
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const raw = lines[index];
		const trimmed = stripLineComment(raw, style);
		if (!trimmed) continue;
		const target = matchRawLine ? raw : trimmed;
		for (const ruleSpec of rules) if (ruleSpec.re.test(target)) violations.push({
			file: relFile,
			line: index + 1,
			rule: ruleSpec.rule,
			message: ruleSpec.message
		});
	}
	return violations;
}
function runSectionCli(label, summary, args) {
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`${label} check passed (${summary.checkedFiles} file(s) verified).`);
	else for (const v of summary.violations) {
		const loc = v.line ? `${v.file}:${v.line}` : v.file;
		console.error(`FAIL [${v.rule}] ${loc}: ${v.message}`);
	}
	return summary.ok ? 0 : 1;
}
function runTargetFilesCheck(rootDir, target, checkText) {
	const files = discoverTargetFiles(rootDir, target);
	const violations = [];
	for (let i = 0, { length } = files; i < length; i += 1) violations.push(...checkText(files[i], readTextCached(rootDir, files[i])));
	return {
		ok: violations.length === 0,
		checkedFiles: files.length,
		violations
	};
}
function defineLineChecker(spec) {
	const norm = {
		commentStyle: "hash",
		matchRawLine: false,
		...spec
	};
	const { id, label, target, commentStyle: style, rules } = norm;
	const matchRawLine = Boolean(norm.matchRawLine);
	const checkText = (relFile, text) => scanLines(relFile, text, rules, style, matchRawLine);
	const check = (rootDir = REPO_ROOT) => runTargetFilesCheck(rootDir, target, checkText);
	return {
		id,
		label,
		target,
		checkText,
		check,
		runCli: (args, rootDir = REPO_ROOT) => runSectionCli(label, check(rootDir), args)
	};
}
function defineJsoncChecker(spec) {
	const checkText = (relFile, rawText) => {
		let parsed;
		try {
			const cleaned = stripJsoncComments(rawText).replace(/,\s*([}\]])/gu, "$1");
			parsed = JSON.parse(cleaned);
		} catch (error) {
			return [{
				file: relFile,
				rule: spec.invalidRule,
				message: `Invalid JSON/JSONC in ${relFile}: ${String(error)}`
			}];
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [{
			file: relFile,
			rule: spec.invalidRule,
			message: `${relFile} must be a JSON object.`
		}];
		const doc = parsed;
		const violations = [];
		for (const ruleSpec of spec.rules) {
			const msg = ruleSpec.check(doc, relFile, rawText);
			if (msg) violations.push({
				file: relFile,
				rule: ruleSpec.rule,
				message: msg
			});
		}
		return violations;
	};
	const check = (rootDir = REPO_ROOT) => runTargetFilesCheck(rootDir, spec.target, checkText);
	return {
		id: spec.id,
		label: spec.label,
		target: spec.target,
		checkText,
		check,
		runCli: (args, rootDir = REPO_ROOT) => runSectionCli(spec.label, check(rootDir), args)
	};
}

function readIfExists(rootDir, rel) {
	const index = getActiveRepoFileIndex(rootDir);
	if (index) return index.fileSet.has(rel) ? readTextCached(rootDir, rel) : void 0;
	return existsSync(path.resolve(rootDir, rel)) ? readTextCached(rootDir, rel) : void 0;
}
function parseJsonRecord(raw) {
	if (!raw) return;
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : void 0;
	} catch {
		return;
	}
}
function checkSoakParity(rootDir, violations) {
	const soakSrc = readIfExists(rootDir, ".pulk/scripts/constants/soak.mts");
	const npmrc = readIfExists(rootDir, ".npmrc");
	const workspace = readIfExists(rootDir, "pnpm-workspace.yaml");
	const observations = [];
	const soakMatch = soakSrc ? /\bexport\s+const\s+SOAK_DAYS\s*=\s*(\d+)\b/u.exec(soakSrc) : null;
	if (soakMatch) observations.push({
		source: ".pulk/scripts/constants/soak.mts",
		days: Number(soakMatch[1])
	});
	const npmrcMatch = npmrc ? /^\s*min-release-age\s*=\s*(\d+)\s*$/mu.exec(npmrc) : null;
	if (npmrcMatch) observations.push({
		source: ".npmrc",
		days: Number(npmrcMatch[1])
	});
	const wsMatch = workspace ? /^\s*minimumReleaseAge\s*:\s*(\d+)\s*$/mu.exec(workspace) : null;
	if (wsMatch) observations.push({
		source: "pnpm-workspace.yaml",
		days: Number(wsMatch[1]) / 1440
	});
	if (observations.length < 2) return 0;
	const expected = observations[0];
	for (const obs of observations.slice(1)) if (obs.days !== expected.days) violations.push({
		file: obs.source,
		rule: "parity-soak-window-drift",
		message: `Soak window drift: ${obs.source} has ${obs.days} day(s) vs ${expected.source} (${expected.days} day(s)).`
	});
	return observations.length;
}
function checkNodeAndRegistryParity(rootDir, violations) {
	let filesCounted = 0;
	const nodeVersion = readIfExists(rootDir, ".node-version")?.trim();
	const miseToml = readIfExists(rootDir, ".mise.toml");
	const npmrc = readIfExists(rootDir, ".npmrc");
	if (nodeVersion && miseToml) {
		const miseNode = /^\s*node\s*=\s*['"]([^'"]+)['"]/mu.exec(miseToml);
		if (miseNode) {
			filesCounted += 2;
			if (miseNode[1] !== nodeVersion) violations.push({
				file: ".mise.toml",
				rule: "parity-node-version-drift",
				message: `Node version drift: .mise.toml pins "${miseNode[1]}" while .node-version pins "${nodeVersion}".`
			});
		}
	}
	if (npmrc && miseToml) {
		const npmrcReg = /^\s*registry\s*=\s*(\S+)\s*$/mu.exec(npmrc);
		const miseReg = /^\s*NPM_CONFIG_REGISTRY\s*=\s*['"]([^'"]+)['"]/mu.exec(miseToml);
		if (npmrcReg && miseReg) {
			filesCounted += 1;
			if (npmrcReg[1] !== miseReg[1]) violations.push({
				file: ".mise.toml",
				rule: "parity-npm-registry-drift",
				message: `Registry drift: .mise.toml NPM_CONFIG_REGISTRY="${miseReg[1]}" differs from .npmrc registry="${npmrcReg[1]}".`
			});
		}
	}
	return filesCounted;
}
function checkFetchAllowlistAndExternalToolsParity(rootDir, violations) {
	const rel = ".config/fetch-allowlist.json";
	const doc = parseJsonRecord(readIfExists(rootDir, rel));
	if (!doc || !Array.isArray(doc["hosts"]) || !Array.isArray(doc["allowDomains"])) return 0;
	const allHosts = /* @__PURE__ */ new Set();
	const runtimeHosts = [];
	for (const entry of doc["hosts"]) if (entry && typeof entry === "object" && typeof entry["host"] === "string") {
		const host = entry["host"];
		allHosts.add(host);
		const scopes = entry["scopes"];
		if (Array.isArray(scopes) && scopes.includes("runtime")) runtimeHosts.push(host);
	}
	const expectedRuntime = [...new Set(runtimeHosts)].toSorted();
	const actualDomains = [...new Set(doc["allowDomains"].filter((d) => typeof d === "string"))].toSorted();
	if (JSON.stringify(expectedRuntime) !== JSON.stringify(actualDomains)) violations.push({
		file: rel,
		rule: "parity-fetch-allowlist-drift",
		message: `${rel} "allowDomains" is out of sync with runtime-scoped "hosts".`
	});
	let filesCounted = 1;
	const tools = parseJsonRecord(readIfExists(rootDir, ".config/external-tools.json"))?.["tools"];
	if (tools && typeof tools === "object" && !Array.isArray(tools)) {
		filesCounted += 1;
		if (Object.values(tools).some((t) => Boolean(t) && typeof t === "object" && t["origin"] === "gh-asset") && (!allHosts.has("api.github.com") || !allHosts.has("github.com"))) violations.push({
			file: ".config/external-tools.json",
			rule: "parity-external-tools-allowlist",
			message: ".config/external-tools.json uses gh-asset downloads, but .config/fetch-allowlist.json is missing api.github.com or github.com."
		});
	}
	return filesCounted;
}
function checkPackageManagerLockfileParity(rootDir, violations) {
	const pkg = parseJsonRecord(readIfExists(rootDir, "package.json"));
	const pm = typeof pkg?.["packageManager"] === "string" ? pkg["packageManager"] : "";
	if (!pm) return 0;
	const expected = {
		pnpm: ["pnpm-lock.yaml"],
		npm: ["package-lock.json"],
		yarn: ["yarn.lock"],
		bun: ["bun.lock", "bun.lockb"]
	}[pm.split("@")[0]];
	if (!expected) return 0;
	if (!expected.some((lf) => existsSync(path.resolve(rootDir, lf)))) violations.push({
		file: "package.json",
		rule: "parity-package-manager-lockfile",
		message: `package.json declares packageManager "${pm}" without a matching lockfile (${expected.join(" or ")}).`
	});
	return 1;
}
function checkTemplateMcpReferences(rootDir, violations) {
	let counted = 0;
	for (const rel of ["template/base/universal/.mcp.json", ".mcp.json"]) {
		const servers = parseJsonRecord(readIfExists(rootDir, rel))?.["mcpServers"];
		if (!servers || typeof servers !== "object" || Array.isArray(servers)) continue;
		counted += 1;
		for (const [name, cfg] of Object.entries(servers)) {
			if (!cfg || typeof cfg !== "object") continue;
			const args = cfg["args"];
			if (!Array.isArray(args)) continue;
			for (const arg of args) if (typeof arg === "string" && (arg.startsWith(".config/") || arg.startsWith(".pulk/")) && !existsSync(path.resolve(rootDir, arg))) violations.push({
				file: rel,
				rule: "parity-template-mcp-references",
				message: `${rel} server "${name}" references missing repo file "${arg}".`
			});
		}
	}
	return counted;
}
function checkCrossFileParity(rootDir = REPO_ROOT) {
	const violations = [];
	const checkedFiles = checkSoakParity(rootDir, violations) + checkNodeAndRegistryParity(rootDir, violations) + checkFetchAllowlistAndExternalToolsParity(rootDir, violations) + checkPackageManagerLockfileParity(rootDir, violations) + checkTemplateMcpReferences(rootDir, violations);
	return {
		ok: violations.length === 0,
		checkedFiles,
		checkedInvariants: 7,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/check-cross-file-parity.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/check-cross-file-parity.mts",
					"--json"
				],
				safe: false
			},
			...v
		}))
	};
}
function runCheckCrossFileParityCli(args, rootDir = REPO_ROOT) {
	const summary = checkCrossFileParity(rootDir);
	return runSectionCli("Cross-file parity", summary, args);
}
const meta$23 = {
	describe: "Enforce 7 cross-file/cross-repo parity invariants (soak window, Node version, registry, allowlist, lockfile, MCP template refs, external-tools)",
	help: "Usage: node check-cross-file-parity.mts [--json]",
	json: "native",
	intents: ["check cross file parity", "check parity invariants"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckCrossFileParityCli, meta$23);

const FROM_RE = /^FROM\s+(?:--platform=\S+\s+)?(\S+)/iu;
const CURL_PIPE_RE$3 = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/iu;
const HARDCODED_SECRET_RE = /^(?:ENV|ARG)\s+[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY)\s*=\s*(?!\$\{?\w+\}?$)\S+/iu;
const USER_RE = /^USER\s+(\S+)/iu;
const ADD_REMOTE_URL_RE = /^ADD\s+(?:--\S+\s+)*https?:\/\//iu;
const DOCKER_CHMOD_777_RE = /\bchmod\b[^\n]*\b0?777\b/u;
function checkDockerfileText(relPath, text) {
	const violations = [];
	const lines = text.split("\n");
	let hasNonRootUser = false;
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const trimmed = lines[index].trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const fromMatch = FROM_RE.exec(trimmed);
		if (fromMatch?.[1]) {
			const image = fromMatch[1];
			if (image !== "scratch" && (image.endsWith(":latest") || !image.includes(":") && !image.includes("@sha256:"))) violations.push({
				file: relPath,
				line: index + 1,
				rule: "docker-unpinned-base-image",
				message: `Base image "${image}" is unpinned or uses :latest; pin a version tag or @sha256 digest.`
			});
		}
		if (CURL_PIPE_RE$3.test(trimmed)) violations.push({
			file: relPath,
			line: index + 1,
			rule: "docker-curl-pipe-shell",
			message: "Piping curl/wget directly into a shell in Dockerfile is forbidden."
		});
		if (HARDCODED_SECRET_RE.test(trimmed)) violations.push({
			file: relPath,
			line: index + 1,
			rule: "docker-hardcoded-secret",
			message: "Hardcoded secret value in Dockerfile ENV/ARG is forbidden."
		});
		if (ADD_REMOTE_URL_RE.test(trimmed)) violations.push({
			file: relPath,
			line: index + 1,
			rule: "docker-add-remote-url",
			message: "Using `ADD` with a remote URL skips checksum verification; download and verify explicitly instead."
		});
		if (DOCKER_CHMOD_777_RE.test(trimmed)) violations.push({
			file: relPath,
			line: index + 1,
			rule: "docker-chmod-777",
			message: "World-writable `chmod 777` in Dockerfile is forbidden."
		});
		const userMatch = USER_RE.exec(trimmed);
		if (userMatch?.[1] && userMatch[1] !== "root" && userMatch[1] !== "0") hasNonRootUser = true;
	}
	if (!hasNonRootUser) violations.push({
		file: relPath,
		line: 1,
		rule: "docker-missing-nonroot-user",
		message: "Dockerfile must declare a non-root `USER` instruction."
	});
	return violations;
}
function checkDockerHygiene(rootDir = REPO_ROOT, files) {
	const candidates = files ? [...files] : (readRepoDirFiles(rootDir, "") ?? []).filter((name) => name === "Dockerfile" || name.startsWith("Dockerfile.")).toSorted();
	const violations = [];
	let checkedFiles = 0;
	for (const relPath of candidates) {
		if (!hasRepoFile(rootDir, relPath)) continue;
		checkedFiles += 1;
		violations.push(...checkDockerfileText(relPath, readTextCached(rootDir, relPath)));
	}
	return {
		ok: violations.length === 0,
		checkedFiles,
		violations
	};
}
function runCheckDockerHygieneCli(args, rootDir = REPO_ROOT) {
	const summary = checkDockerHygiene(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Docker hygiene check passed (${summary.checkedFiles} Dockerfile(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$22 = {
	describe: "Validate Dockerfiles pin base images, avoid curl|sh and hardcoded secrets, and set a non-root USER",
	help: "Usage: node check-docker-hygiene.mts [--json]",
	json: "native",
	intents: ["check docker hygiene"],
	mutates: false,
	replaces: ["hadolint"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckDockerHygieneCli, meta$22);

const UNIGNORE_SENSITIVE_RE = /^!(?:\*\*\/)?(?:\.git|\.env(?:\..*)?)\b/u;
function checkDockerignoreText(relFile, text) {
	const violations = [];
	if (text.includes("\r\n")) violations.push({
		file: relFile,
		line: 1,
		rule: "dockerignore-crlf",
		message: `${relFile} contains CRLF line endings; normalize to LF.`
	});
	const seen = /* @__PURE__ */ new Set();
	let ignoresAll = false;
	let ignoresGit = false;
	let ignoresEnv = false;
	const lines = text.replace(/\r\n/gu, "\n").split("\n");
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const trimmed = lines[index].trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const lineNo = index + 1;
		if (trimmed.includes("\\")) violations.push({
			file: relFile,
			line: lineNo,
			rule: "dockerignore-backslash-separator",
			message: `Use POSIX forward slashes in "${trimmed}".`
		});
		if (seen.has(trimmed)) violations.push({
			file: relFile,
			line: lineNo,
			rule: "dockerignore-duplicate-pattern",
			message: `Duplicate pattern "${trimmed}" in ${relFile}.`
		});
		seen.add(trimmed);
		if (UNIGNORE_SENSITIVE_RE.test(trimmed)) violations.push({
			file: relFile,
			line: lineNo,
			rule: "dockerignore-exposes-sensitive",
			message: `Do not un-ignore sensitive path "${trimmed}" in ${relFile}.`
		});
		if (trimmed === "*" || trimmed === "**") ignoresAll = true;
		if (/^(?:\*\*\/)?\.git(?:\/|$)/u.test(trimmed)) ignoresGit = true;
		if (/^(?:\*\*\/)?\.env(?:\*|$)/u.test(trimmed)) ignoresEnv = true;
	}
	if (!ignoresAll && !ignoresGit) violations.push({
		file: relFile,
		line: 1,
		rule: "dockerignore-missing-sensitive-exclude",
		message: `${relFile} should exclude ".git" from Docker build contexts.`
	});
	if (!ignoresAll && !ignoresEnv) violations.push({
		file: relFile,
		line: 1,
		rule: "dockerignore-missing-sensitive-exclude",
		message: `${relFile} should exclude ".env" files from Docker build contexts.`
	});
	return violations;
}
function checkDockerignore(rootDir = REPO_ROOT) {
	if (!hasRepoFile(rootDir, ".dockerignore")) return {
		ok: true,
		present: false,
		violations: []
	};
	const violations = checkDockerignoreText(".dockerignore", readTextCached(rootDir, ".dockerignore"));
	return {
		ok: violations.length === 0,
		present: true,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/check-dockerignore.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/check-dockerignore.mts",
					"--json"
				],
				safe: false
			},
			...v
		}))
	};
}
function runCheckDockerignoreCli(args, rootDir = REPO_ROOT) {
	const summary = checkDockerignore(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(summary.present ? "Dockerignore check passed (.dockerignore verified)." : "Dockerignore check passed (no .dockerignore present).");
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$21 = {
	describe: "Enforce .dockerignore hygiene (exclude .git/.env, no duplicates, backslashes, or CRLF)",
	help: "Usage: node check-dockerignore.mts [--json]",
	json: "native",
	intents: ["check dockerignore", "enforce .dockerignore hygiene"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckDockerignoreCli, meta$21);

const CLEAN_BLOB_CACHE_REL = ".cache/code-is-law/clean-blobs.json";
const CLEAN_BLOB_CACHE_VERSION = 1;
const SCRIPT_CATALOG_CACHE_REL = ".cache/code-is-law/script-catalog.json";
const SCRIPT_CATALOG_CACHE_VERSION = 17;
const SKILLS_CACHE_REL = ".cache/code-is-law/skills-cache.json";
const SKILLS_CACHE_VERSION = 1;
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
const emptySkillsCache = () => ({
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
function parseSkillsCacheText(raw) {
	const entries = /* @__PURE__ */ new Map();
	try {
		const parsed = JSON.parse(raw);
		if (parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== "object") return {
			entries,
			dirty: false
		};
		for (const [oid, rawRec] of Object.entries(parsed.entries)) if (rawRec && typeof rawRec === "object") {
			const rec = rawRec;
			if (typeof rec.slug === "string" && Array.isArray(rec.relLinks)) entries.set(oid, {
				slug: rec.slug,
				relLinks: rec.relLinks.filter((x) => typeof x === "string")
			});
		}
	} catch {}
	return {
		entries,
		dirty: false
	};
}
const loadSkillsCache = (rootDir) => loadCacheFileSync(rootDir, SKILLS_CACHE_REL, emptySkillsCache, parseSkillsCacheText);
function saveSkillsCache(rootDir, state) {
	if (!state.dirty || isCleanBlobCacheDisabled()) return;
	writeCacheJson(rootDir, SKILLS_CACHE_REL, {
		version: 1,
		entries: Object.fromEntries(state.entries)
	});
	state.dirty = false;
}
function saveScriptCatalogCache(rootDir, state) {
	if (!state.dirty || isCleanBlobCacheDisabled()) return;
	writeCacheJson(rootDir, SCRIPT_CATALOG_CACHE_REL, {
		version: 17,
		entries: Object.fromEntries(state.entries)
	});
	state.dirty = false;
}

const DEFAULT_SOFT_LINE_CAP = 500;
const DEFAULT_HARD_LINE_CAP = 1e3;
const HARD_CAP_MARKER_RE = /max-file-lines:\s*[a-z][a-z0-9-]*\s*:\s*\S+/u;
function countTextLines(text) {
	if (text.length === 0) return 0;
	let lines = 0;
	let pos = text.indexOf("\n");
	while (pos !== -1) {
		lines += 1;
		pos = text.indexOf("\n", pos + 1);
	}
	if (text.charCodeAt(text.length - 1) !== 10) lines += 1;
	return lines;
}
function checkFileSizeText(relPath, text, softCap = 500, hardCap = DEFAULT_HARD_LINE_CAP) {
	const lines = countTextLines(text);
	if (lines > hardCap) return {
		file: relPath,
		lines,
		rule: "exceeds-hard-line-cap",
		message: `File "${relPath}" has ${lines} lines (hard cap ${hardCap}); split into smaller modules.`
	};
	if (lines > softCap && !HARD_CAP_MARKER_RE.test(text)) return {
		file: relPath,
		lines,
		rule: "exceeds-soft-line-cap",
		message: `File "${relPath}" has ${lines} lines (soft cap ${softCap}); split or document \`max-file-lines: <category>: <reason>\`.`
	};
}
function resolveDefaultFileSizeRoots(rootDir) {
	const roots = ["packages/check/codify", "scripts"];
	const packagesDir = path.resolve(rootDir, "packages");
	if (existsSync(packagesDir)) try {
		for (const entry of readdirSync(packagesDir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
			if (!entry.isDirectory()) continue;
			const scriptsDir = path.join(packagesDir, entry.name, "scripts");
			if (existsSync(scriptsDir)) roots.push(`packages/${entry.name}/scripts`);
		}
	} catch {}
	return roots;
}
function checkFileSizes(rootDir = REPO_ROOT, options = {}) {
	const roots = options.roots ?? resolveDefaultFileSizeRoots(rootDir);
	const softCap = options.softCap ?? 500;
	const hardCap = options.hardCap ?? 1e3;
	const index = getActiveRepoFileIndex(rootDir);
	const files = [];
	for (const relRoot of roots) collectFiles(rootDir, path.resolve(rootDir, relRoot), (rel) => rel.endsWith(".mts") && !rel.endsWith(".test.mts") && !rel.endsWith(".generated.mts"), files, true);
	const unique = [...new Set(files.map(toPosix))].filter((rel) => !rel.includes("/vendor/")).toSorted();
	const cleanScope = softCap === 500 && hardCap === 1e3 ? openCleanBlobScope(rootDir, index, "file-size") : void 0;
	const violations = [];
	for (const relFile of unique) {
		if (cleanScope?.isClean(relFile)) continue;
		const hit = checkFileSizeText(relFile, readTextCached(rootDir, relFile), softCap, hardCap);
		if (hit) violations.push(hit);
		else cleanScope?.markClean(relFile);
	}
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		scannedFiles: unique.length,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/check-file-size.mts --json",
			...v
		}))
	};
}
function runCheckFileSizeCli(args, rootDir = REPO_ROOT) {
	const summary = checkFileSizes(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`File size check passed (${summary.scannedFiles} file(s) within ${500}-line soft cap).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$20 = {
	describe: "Enforce 500-line soft cap and 1000-line hard cap on code-is-law TypeScript modules",
	help: "Usage: node check-file-size.mts [--json]",
	json: "native",
	intents: ["check file size"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckFileSizeCli, meta$20);

const SECRET_UNIGNORE_RE = /^!\/?(?:\.env(?:\.(?!example\b|sample\b|template\b)[^\s]*)?|\*\.pem|\*\.key|\*\.p12|\*\.pfx|id_rsa|id_ed25519)$/iu;
const CONFLICT_RE = /^(?:<<<<<<< |>>>>>>> )/u;
const BROAD_EXTENSION_GLOB_RE = /^!\*\.[A-Za-z0-9_-]+$/u;
function checkGitignoreText(text) {
	const violations = [];
	const lines = text.split("\n");
	let denyByDefault = false;
	let ignoresNodeModules = false;
	let ignoresDotEnv = false;
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const trimmed = lines[index].trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		if (CONFLICT_RE.test(trimmed)) {
			violations.push({
				line: index + 1,
				rule: "gitignore-conflict-marker",
				message: "Unresolved Git merge conflict marker in .gitignore."
			});
			continue;
		}
		if (trimmed === "*") denyByDefault = true;
		if (/^\/?node_modules\/?$/u.test(trimmed)) ignoresNodeModules = true;
		if (/^\/?\.env(?:\*|\.\*)?$/u.test(trimmed)) ignoresDotEnv = true;
		if (SECRET_UNIGNORE_RE.test(trimmed)) violations.push({
			line: index + 1,
			rule: "gitignore-unignores-secret",
			message: `Negation rule "${trimmed}" un-ignores secret/key files in .gitignore.`
		});
		if (BROAD_EXTENSION_GLOB_RE.test(trimmed)) violations.push({
			line: index + 1,
			rule: "gitignore-broad-extension-glob",
			message: `Broad extension glob "${trimmed}" weakens deny-by-default; allow explicit tracked paths instead.`
		});
	}
	if (!denyByDefault) {
		violations.push({
			line: 1,
			rule: "gitignore-not-deny-by-default",
			message: ".gitignore must open with `*` (deny-by-default) per https://pliutau.com/git-ignore-everything-by-default/."
		});
		if (!ignoresNodeModules) violations.push({
			line: 1,
			rule: "gitignore-missing-required-ignore",
			message: ".gitignore is missing a `node_modules` ignore rule."
		});
		if (!ignoresDotEnv) violations.push({
			line: 1,
			rule: "gitignore-missing-required-ignore",
			message: ".gitignore is missing a `.env` ignore rule."
		});
	}
	return violations;
}
function checkGitignore(rootDir = REPO_ROOT) {
	if (!hasRepoFile(rootDir, ".gitignore")) return {
		ok: true,
		present: false,
		violations: []
	};
	const violations = checkGitignoreText(readTextCached(rootDir, ".gitignore"));
	return {
		ok: violations.length === 0,
		present: true,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/check-gitignore.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/check-gitignore.mts",
					"--json"
				],
				safe: false
			},
			...v
		}))
	};
}
function runCheckGitignoreCli(args, rootDir = REPO_ROOT) {
	const summary = checkGitignore(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(summary.present ? ".gitignore check passed." : ".gitignore check passed (no .gitignore present).");
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] .gitignore:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$19 = {
	describe: "Validate .gitignore never un-ignores secrets and covers node_modules/.env when not deny-by-default",
	help: "Usage: node check-gitignore.mts [--json]",
	json: "native",
	intents: ["check gitignore"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckGitignoreCli, meta$19);

const GHCR_SETTINGS_SUFFIX_RE = /https?:\/\/github\.com\/(?:(?:orgs|users)\/[^/\s'")`]+\/packages\/container\/package\/[^/\s'")`]+\/settings|[^/\s'")`]+\/[^/\s'")`]+\/pkgs\/container\/[^/\s'")`]+\/settings)\b/u;
const GHCR_UNESCAPED_NESTED_RE = /https?:\/\/github\.com\/(?:orgs|users)\/[^/\s'")`]+\/packages\/container\/package\/(?!settings\b)[^/\s'")`]+\/(?!settings\b)[^/\s'")`]+/u;
const SCANNED_EXT_RE = /\.(?:mts|ts|mjs|js|md|yml|yaml)$/u;
const WORKFLOW_FILE_RE = /^\.github\/workflows\/.+\.ya?ml$/u;
const ORAS_PUSH_RE = /(?:\boras\b.*\bpush\b|"\$(?:ORAS_BIN|RUNNER_TEMP\/oras)"\s+push\b)/u;
function isGhcrScannedFile(relPath) {
	return SCANNED_EXT_RE.test(relPath) && !relPath.endsWith(".test.mts") && !relPath.includes(".generated.") && relPath !== "packages/check/codify/check-ghcr.mts";
}
function checkOrasWorkflowText(relPath, text) {
	if (!WORKFLOW_FILE_RE.test(relPath)) return [];
	const violations = [];
	const lines = text.split("\n");
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const line = lines[index];
		if (!ORAS_PUSH_RE.test(line)) continue;
		let block = line;
		let cursor = index;
		while (block.trimEnd().endsWith("\\") && cursor + 1 < length) {
			cursor += 1;
			block += `\n${lines[cursor]}`;
		}
		if (block.includes("ghcr-url-ignore")) {
			index = cursor;
			continue;
		}
		if (!block.includes("org.opencontainers.image.title=")) violations.push({
			file: relPath,
			line: index + 1,
			message: "GHCR `oras push` must include `org.opencontainers.image.title=` annotation.",
			rule: "ghcr-oras-missing-title"
		});
		if (!block.includes("org.opencontainers.image.description=")) violations.push({
			file: relPath,
			line: index + 1,
			message: "GHCR `oras push` must include `org.opencontainers.image.description=` annotation.",
			rule: "ghcr-oras-missing-description"
		});
		index = cursor;
	}
	return violations;
}
function checkGhcrText(relPath, text) {
	if (!isGhcrScannedFile(relPath)) return [];
	const hasContainer = text.includes("container/");
	const hasOras = WORKFLOW_FILE_RE.test(relPath) && text.includes("oras");
	if (!hasContainer && !hasOras) return [];
	const violations = [];
	if (hasContainer) {
		const lines = text.split("\n");
		for (let index = 0, { length } = lines; index < length; index += 1) {
			const line = lines[index];
			if (line.includes("ghcr-url-ignore")) continue;
			if (GHCR_SETTINGS_SUFFIX_RE.test(line)) {
				violations.push({
					file: relPath,
					line: index + 1,
					message: "GHCR settings URLs use /orgs/{owner}/packages/container/{encoded}/settings or /users/{owner}/packages/container/{encoded}/settings \u2014 never /package/.../settings or /pkgs/container/.../settings.",
					rule: "ghcr-package-settings-suffix"
				});
				continue;
			}
			if (GHCR_UNESCAPED_NESTED_RE.test(line)) violations.push({
				file: relPath,
				line: index + 1,
				message: "GHCR nested container package URL must percent-encode slashes (`%2F`).",
				rule: "ghcr-unescaped-nested-package-url"
			});
		}
	}
	if (hasOras) violations.push(...checkOrasWorkflowText(relPath, text));
	return violations;
}
function checkGhcr(rootDir = REPO_ROOT) {
	const index = getActiveRepoFileIndex(rootDir);
	const files = [];
	collectFiles(rootDir, rootDir, isGhcrScannedFile, files);
	const blobScope = openCleanBlobScope(rootDir, index, "ghcr");
	const violations = [];
	for (const relPath of files.toSorted()) {
		if (blobScope?.isClean(relPath)) continue;
		const fileViolations = checkGhcrText(relPath, readTextCached(rootDir, relPath));
		if (fileViolations.length === 0) blobScope?.markClean(relPath);
		else violations.push(...fileViolations);
	}
	blobScope?.flush();
	return {
		ok: violations.length === 0,
		scannedFiles: files.length,
		violations: violations.map((v) => ({
			fixCommand: "node scripts/github/ghcr-audit.mts",
			...v
		}))
	};
}
function runGhcrCli(args, rootDir = REPO_ROOT) {
	const summary = checkGhcr(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, void 0, 2));
	else if (!summary.ok) for (const v of summary.violations) console.error(`${v.file}:${v.line}: [${v.rule}] ${v.message}`);
	return summary.ok ? 0 : 1;
}
const SCRIPT_META = {
	describe: "checks that GHCR container package URLs and oras push annotations follow Pulk rules",
	help: "Usage: node packages/check/codify/check-ghcr.mts [--json]",
	intents: ["check ghcr"],
	json: "result",
	mutates: false
};
/* c8 ignore start */
if (isMainModule(import.meta.url)) runMain(() => {
	process.exitCode = runGhcrCli(process.argv.slice(2), REPO_ROOT);
}, SCRIPT_META);
/* c8 ignore stop */

function collectTopLevelJson(rootDir, relDir) {
	const absDir = path.resolve(rootDir, relDir);
	if (!existsSync(absDir)) return [];
	const found = [];
	for (const name of readdirSync(absDir).toSorted()) {
		if (!name.endsWith(".json") || name.startsWith("tsconfig")) continue;
		const absPath = path.join(absDir, name);
		if (statSync(absPath).isFile()) found.push(toPosix(path.relative(rootDir, absPath)));
	}
	return found;
}
function collectJsonCandidates(rootDir) {
	const index = getActiveRepoFileIndex(rootDir);
	if (index) {
		const files = [];
		for (const relDir of [
			"",
			".config",
			"data"
		]) for (const item of index.dirChildren.get(relDir) ?? []) if (item.base.endsWith(".json") && !item.base.startsWith("tsconfig")) files.push(item.rel);
		for (const item of index.byTopDir.get("packages") ?? []) if (item.base === "package.json" && item.dir.indexOf("/") === item.dir.lastIndexOf("/")) files.push(item.rel);
		return files.toSorted();
	}
	const files = [
		...collectTopLevelJson(rootDir, "."),
		...collectTopLevelJson(rootDir, ".config"),
		...collectTopLevelJson(rootDir, "data")
	];
	const packagesDir = path.resolve(rootDir, "packages");
	if (existsSync(packagesDir)) for (const entry of readdirSync(packagesDir).toSorted()) {
		const pkg = path.join(packagesDir, entry, "package.json");
		if (existsSync(pkg) && statSync(pkg).isFile()) files.push(`packages/${entry}/package.json`);
	}
	return [...new Set(files)].toSorted();
}
function validateJsonFileText(relPath, text) {
	const violations = [];
	const cleaned = text.startsWith("\uFEFF") ? text.slice(1) : text;
	if (text.startsWith("\uFEFF")) violations.push({
		file: relPath,
		rule: "json-bom",
		message: `JSON file "${relPath}" starts with a UTF-8 BOM; save without BOM.`
	});
	try {
		JSON.parse(cleaned);
	} catch (error) {
		violations.push({
			file: relPath,
			rule: "invalid-json",
			message: `Invalid JSON in "${relPath}": ${String(error)}`
		});
	}
	return violations;
}
function checkJsonIntegrity(rootDir = REPO_ROOT, files) {
	const candidates = files ? [...files].map(toPosix) : collectJsonCandidates(rootDir);
	const index = getActiveRepoFileIndex(rootDir);
	const cleanScope = index && getGitTrackedFileSet(rootDir) ? openCleanBlobScope(rootDir, index, "json-integrity") : void 0;
	const violations = [];
	let checkedFiles = 0;
	for (const relPath of candidates) {
		if (!(index?.fileSet.has(relPath) || existsSync(path.resolve(rootDir, relPath)))) continue;
		checkedFiles += 1;
		if (cleanScope?.isClean(relPath)) continue;
		const hits = validateJsonFileText(relPath, readTextCached(rootDir, relPath));
		if (hits.length === 0) cleanScope?.markClean(relPath);
		else violations.push(...hits);
	}
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		checkedFiles,
		violations
	};
}
function runCheckJsonIntegrityCli(args, rootDir = REPO_ROOT) {
	const summary = checkJsonIntegrity(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`JSON integrity check passed (${summary.checkedFiles} file(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$18 = {
	describe: "Validate strict JSON syntax and absence of UTF-8 BOMs across root, .config/, data/, and workspace package.json files",
	help: "Usage: node check-json-integrity.mts [--json]",
	json: "native",
	intents: ["check json integrity"],
	mutates: false,
	replaces: ["jq empty"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckJsonIntegrityCli, meta$18);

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
function listWorkspacePackageJsons(rootDir, includeRoot = true) {
	const index = getActiveRepoFileIndex(rootDir);
	if (index) {
		const out = [];
		if (includeRoot && index.fileSet.has("package.json")) out.push("package.json");
		const pkgJsons = index.byBase.get("package.json");
		if (pkgJsons) {
			const workspacePkgs = [];
			for (const rel of pkgJsons) if (rel.startsWith("packages/") && rel.indexOf("/", 9) === rel.length - 13) workspacePkgs.push(rel);
			out.push(...workspacePkgs.toSorted());
		}
		return out;
	}
	const out = [];
	if (includeRoot && existsSync(path.join(rootDir, "package.json"))) out.push("package.json");
	const packagesDir = path.join(rootDir, "packages");
	if (existsSync(packagesDir) && statSync(packagesDir).isDirectory()) for (const entry of readdirSync(packagesDir).toSorted()) {
		const dir = path.join(packagesDir, entry);
		const rel = `packages/${entry}/package.json`;
		if (statSync(dir).isDirectory() && existsSync(path.join(rootDir, rel))) out.push(rel);
	}
	return out;
}

const FORBIDDEN_CONFIG_FILES = [
	".eslintrc",
	".eslintrc.cjs",
	".eslintrc.js",
	".eslintrc.json",
	".eslintrc.yaml",
	".eslintrc.yml",
	"eslint.config.cjs",
	"eslint.config.js",
	"eslint.config.mjs",
	"eslint.config.mts",
	"eslint.config.ts",
	".prettierrc",
	".prettierrc.cjs",
	".prettierrc.js",
	".prettierrc.json",
	".prettierrc.yaml",
	".prettierrc.yml",
	"prettier.config.cjs",
	"prettier.config.js",
	"prettier.config.mjs",
	"biome.json",
	"biome.jsonc"
];
const FORBIDDEN_LINTER_DEPS = [
	"eslint",
	"prettier",
	"@biomejs/biome"
];
const OXC_CONFIG_FILES = [".oxlintrc.json", ".oxfmtrc.json"];
function isRelaxedSeverity(value) {
	const level = Array.isArray(value) ? value[0] : value;
	return level === "off" || level === "warn" || level === 0 || level === 1;
}
function checkOxlintRules(parsed, violations) {
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
	const categories = parsed.categories;
	if (categories && typeof categories === "object" && !Array.isArray(categories) && isRelaxedSeverity(categories["correctness"])) violations.push({
		rule: "disabled-correctness-category",
		target: "categories.correctness",
		message: "\"categories.correctness\" must remain \"error\" in .oxlintrc.json."
	});
	const rules = parsed.rules;
	if (!rules || typeof rules !== "object" || Array.isArray(rules)) return;
	for (const [ruleName, severity] of Object.entries(rules)) if (ruleName === "typescript/no-explicit-any" && isRelaxedSeverity(severity)) violations.push({
		rule: "relaxed-no-explicit-any",
		target: ruleName,
		message: "\"typescript/no-explicit-any\" must stay \"error\" in .oxlintrc.json; never relax it to \"off\" or \"warn\"."
	});
	else if (ruleName.startsWith("pulk/") && isRelaxedSeverity(severity)) violations.push({
		rule: "disabled-pulk-lint-rule",
		target: ruleName,
		message: `Pulk rule "${ruleName}" cannot be disabled or downgraded to warn in .oxlintrc.json.`
	});
	else if (ruleName === "eslint/complexity") {
		const limit = Array.isArray(severity) ? severity[1] : void 0;
		if (isRelaxedSeverity(severity) || typeof limit === "number" && limit > 15) violations.push({
			rule: "relaxed-complexity-limit",
			target: ruleName,
			message: "\"eslint/complexity\" must stay \"error\" with limit <= 15 in .oxlintrc.json."
		});
	}
}
function extractSubmodulePaths(raw) {
	const paths = [];
	for (const line of raw.split(/\r?\n/)) {
		const match = /^\s*path\s*=\s*(.+?)\s*$/.exec(line);
		if (!match) continue;
		const normalized = match[1].replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
		if (normalized) paths.push(normalized);
	}
	return paths;
}
function patternCoversSubmodule(pattern, subPath) {
	const norm = pattern.replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "");
	if (norm === subPath || norm === `${subPath}/**` || norm === `**/${subPath}` || norm === `**/${subPath}/**`) return true;
	const parts = subPath.split("/");
	for (let i = 1, { length } = parts; i < length; i += 1) {
		const prefix = parts.slice(0, i).join("/");
		if (norm === `${prefix}/**` || norm === `**/${prefix}/**`) return true;
	}
	return false;
}
function checkSubmoduleIgnores(filename, parsed, submodulePaths, violations) {
	if (submodulePaths.length === 0 || !parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
	const rawIgnore = parsed.ignorePatterns;
	const patterns = Array.isArray(rawIgnore) ? rawIgnore.filter((p) => typeof p === "string") : [];
	for (const subPath of submodulePaths) if (!patterns.some((p) => patternCoversSubmodule(p, subPath))) {
		const topDir = subPath.includes("/") ? `${subPath.split("/")[0]}/**` : `${subPath}/**`;
		violations.push({
			rule: "missing-submodule-ignore",
			target: `${filename}:${subPath}`,
			message: `Submodule "${subPath}" is not ignored in "${filename}" ignorePatterns; add "${topDir}" so oxfmt/oxlint never scan or dirty submodules.`
		});
	}
}
function checkLinterConfig(rootDir = REPO_ROOT) {
	const violations = [];
	let checkedConfigs = 0;
	const submodulePaths = hasRepoFile(rootDir, ".gitmodules") ? extractSubmodulePaths(readTextCached(rootDir, ".gitmodules")) : [];
	for (const filename of FORBIDDEN_CONFIG_FILES) if (hasRepoFile(rootDir, filename)) violations.push({
		rule: "forbidden-linter-config",
		target: filename,
		message: `Forbidden legacy linter/formatter config "${filename}"; Pulk uses oxlint + oxfmt only.`
	});
	if (hasRepoFile(rootDir, "package.json")) {
		const manifest = readJsonCached(rootDir, "package.json");
		for (const dep of FORBIDDEN_LINTER_DEPS) if (Object.hasOwn(manifest.dependencies ?? {}, dep) || Object.hasOwn(manifest.devDependencies ?? {}, dep)) violations.push({
			rule: "forbidden-linter-dependency",
			target: dep,
			message: `Forbidden legacy linter/formatter dependency "${dep}" in package.json; use oxlint + oxfmt only.`
		});
	}
	for (const filename of OXC_CONFIG_FILES) {
		if (!hasRepoFile(rootDir, filename)) continue;
		checkedConfigs += 1;
		try {
			const parsed = JSON.parse(readTextCached(rootDir, filename));
			if (filename === ".oxlintrc.json") checkOxlintRules(parsed, violations);
			checkSubmoduleIgnores(filename, parsed, submodulePaths, violations);
		} catch (error) {
			violations.push({
				rule: "invalid-oxc-config",
				target: filename,
				message: `Invalid JSON in "${filename}": ${String(error)}`
			});
		}
	}
	return {
		ok: violations.length === 0,
		checkedConfigs,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/check-linter-config.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/check-linter-config.mts",
					"--json"
				],
				safe: false
			},
			...v
		}))
	};
}
function runCheckLinterConfigCli(args, rootDir = REPO_ROOT) {
	const summary = checkLinterConfig(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Linter config check passed (${summary.checkedConfigs} oxc config(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.target}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$17 = {
	describe: "Enforce oxlint + oxfmt only (no ESLint/Prettier/Biome) and valid .oxlintrc.json/.oxfmtrc.json",
	help: "Usage: node check-linter-config.mts [--json]",
	json: "native",
	intents: ["check linter config", "enforce oxlint + oxfmt only"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckLinterConfigCli, meta$17);

const CANDIDATES$1 = [
	".config/.markdownlint-cli2.jsonc",
	".markdownlint-cli2.jsonc",
	".markdownlint-cli2.json",
	".markdownlint.json",
	".markdownlint.jsonc"
];
const UNSAFE_HTML_ELEMENTS = /* @__PURE__ */ new Set([
	"script",
	"iframe",
	"object",
	"embed",
	"style",
	"form"
]);
function checkMarkdownlintConfigText(relFile, rawText, rootDir) {
	const violations = [];
	let parsed;
	try {
		const cleaned = stripJsoncComments(rawText).replace(/,\s*([}\]])/gu, "$1");
		parsed = JSON.parse(cleaned);
	} catch (error) {
		return [{
			file: relFile,
			rule: "invalid-markdownlint-config",
			message: `Invalid JSON/JSONC in ${relFile}: ${String(error)}`
		}];
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [{
		file: relFile,
		rule: "invalid-markdownlint-config",
		message: `${relFile} must be a JSON object.`
	}];
	const doc = parsed;
	const config = doc["config"] && typeof doc["config"] === "object" && !Array.isArray(doc["config"]) ? doc["config"] : doc;
	if (config["default"] === false) violations.push({
		file: relFile,
		rule: "markdownlint-defaults-disabled",
		message: `${relFile} disables "default" markdownlint rules.`
	});
	if (config["MD041"] === false) violations.push({
		file: relFile,
		rule: "markdownlint-md041-disabled",
		message: `${relFile} disables MD041 (first-line H1 heading).`
	});
	const md033 = config["MD033"];
	if (md033 === false) violations.push({
		file: relFile,
		rule: "markdownlint-unsafe-html-allowed",
		message: `${relFile} disables MD033 completely; allowlist only safe HTML elements.`
	});
	else if (md033 && typeof md033 === "object" && !Array.isArray(md033)) {
		const allowed = md033["allowed_elements"];
		if (Array.isArray(allowed)) {
			for (const el of allowed) if (typeof el === "string" && UNSAFE_HTML_ELEMENTS.has(el.toLowerCase())) violations.push({
				file: relFile,
				rule: "markdownlint-unsafe-html-allowed",
				message: `${relFile} allows unsafe HTML element "<${el}>" in MD033.`
			});
		}
	}
	if (rootDir && Array.isArray(doc["customRules"])) {
		const configDir = path.dirname(path.resolve(rootDir, relFile));
		for (const rulePath of doc["customRules"]) if (typeof rulePath === "string" && rulePath.startsWith(".")) {
			if (!existsSync(path.resolve(configDir, rulePath))) violations.push({
				file: relFile,
				rule: "markdownlint-missing-custom-rule",
				message: `${relFile} references missing custom rule "${rulePath}".`
			});
		}
	}
	return violations;
}
function checkMarkdownlintConfig(rootDir = REPO_ROOT) {
	const violations = [];
	let checkedFiles = 0;
	for (const rel of CANDIDATES$1) {
		if (!hasRepoFile(rootDir, rel)) continue;
		checkedFiles += 1;
		violations.push(...checkMarkdownlintConfigText(rel, readTextCached(rootDir, rel), rootDir));
	}
	return {
		ok: violations.length === 0,
		checkedFiles,
		violations
	};
}
function runCheckMarkdownlintConfigCli(args, rootDir = REPO_ROOT) {
	const summary = checkMarkdownlintConfig(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Markdownlint config check passed (${summary.checkedFiles} file(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$16 = {
	describe: "Enforce markdownlint config hygiene (defaults, MD033 HTML allowlist, MD041, customRules paths)",
	help: "Usage: node check-markdownlint-config.mts [--json]",
	json: "native",
	intents: ["check markdownlint config", "enforce markdownlint config hygiene"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckMarkdownlintConfigCli, meta$16);

const NODE_SCRIPT_RE = /\bnode\b(?:\s+(?:--[a-zA-Z0-9_-]+(?:=[^\s"'`]+)?|-[a-zA-Z0-9]+))*\s+([a-zA-Z0-9_./-]+\.(?:mts|mjs|cjs|js))\b/gu;
const PNPM_BARE_DASH_RE = /\bpnpm\s+(?:run\s+)?[a-zA-Z0-9:_-]+\s+--(?:\s|$)/u;
const NPM_RUN_ALL_RE = /(?:^|[;&|(]\s*)(?:npm-run-all2?|run-p|run-s)\b/u;
const FORBIDDEN_RUNNER_RE = /(?:^|[;&|(]\s*)(?:(?:npx|tsx|ts-node|corepack)\b|pnpm\s+dlx\b)|\bnode\b[^\n;&|]*--experimental-strip-types\b/u;
const SCRIPT_CURL_PIPE_RE = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u;
const SCRIPT_TLS_DISABLE_RE = /\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b|\bcurl\b[^\n;&|]*(?:\s-k(?:\s|$)|\s--insecure\b)/u;
const INLINE_NODE_EVAL_RE = /(?:^|[\s;&|(])node(?:\s+(?:--[a-zA-Z0-9_-]+(?:=[^\s"'`]+)?|-(?![ep]\b)[a-zA-Z0-9]+))*\s+(?:--eval(?:=|\b)|--print(?:=|\b)|-(?:e|p|pe|ep)\b)/u;
function checkScriptPolicy(scriptName, command) {
	const violations = [];
	if (command.includes("--") && PNPM_BARE_DASH_RE.test(command)) violations.push({
		script: scriptName,
		rule: "bare-double-dash-in-pnpm-run",
		path: "package.json",
		message: `Script "${scriptName}" passes flags after a bare "--" in pnpm run; pass flags directly after the script name.`
	});
	if (command.includes("run-") && NPM_RUN_ALL_RE.test(command)) violations.push({
		script: scriptName,
		rule: "forbidden-npm-run-all",
		path: "package.json",
		message: `Script "${scriptName}" uses removed npm-run-all/run-p/run-s; use pnpm regexp script groups instead.`
	});
	if (FORBIDDEN_RUNNER_RE.test(command)) violations.push({
		script: scriptName,
		rule: "forbidden-script-runner",
		path: "package.json",
		message: `Script "${scriptName}" uses a forbidden runner (npx/pnpm dlx/tsx/ts-node/corepack/--experimental-strip-types).`
	});
	if ((command.includes("curl") || command.includes("wget")) && SCRIPT_CURL_PIPE_RE.test(command)) violations.push({
		script: scriptName,
		rule: "script-curl-pipe-shell",
		path: "package.json",
		message: `Script "${scriptName}" pipes curl/wget directly into a shell.`
	});
	if ((command.includes("NODE_TLS_REJECT_UNAUTHORIZED") || command.includes("curl")) && SCRIPT_TLS_DISABLE_RE.test(command)) violations.push({
		script: scriptName,
		rule: "script-tls-disabled",
		path: "package.json",
		message: `Script "${scriptName}" disables TLS certificate verification.`
	});
	if (command.includes("node") && INLINE_NODE_EVAL_RE.test(command)) violations.push({
		script: scriptName,
		rule: "no-inline-node-eval",
		path: "package.json",
		message: `Script "${scriptName}" uses inline \`node -e\`/\`--eval\`; extract it into a typed \`.mts\` script under scripts/.`
	});
	if (command.includes("**")) for (const token of findUnquotedRecursiveGlobs(command)) violations.push({
		script: scriptName,
		rule: "unquoted-recursive-glob",
		path: "package.json",
		message: `Script "${scriptName}" uses unquoted recursive glob "${token}"; /bin/sh expands unquoted "**" non-recursively. Quote it so the test runner expands it.`
	});
	return violations;
}
function findUnquotedRecursiveGlobs(command) {
	const found = [];
	let i = 0;
	const { length } = command;
	while (i < length) {
		while (i < length && /\s/u.test(command[i])) i += 1;
		if (i >= length) break;
		const start = i;
		let quote;
		let hasUnquotedDoubleStar = false;
		while (i < length) {
			const ch = command[i];
			if (quote) {
				if (ch === "\\" && quote === "\"" && i + 1 < length) {
					i += 2;
					continue;
				}
				if (ch === quote) quote = void 0;
				i += 1;
				continue;
			}
			if (/\s/u.test(ch)) break;
			if (ch === "'" || ch === "\"") {
				quote = ch;
				i += 1;
				continue;
			}
			if (ch === "*" && command[i + 1] === "*") hasUnquotedDoubleStar = true;
			i += 1;
		}
		if (hasUnquotedDoubleStar) {
			const token = command.slice(start, i);
			if (!token.startsWith("--") && !token.includes("=")) found.push(token);
		}
	}
	return found;
}
function extractNodeScriptPaths(command) {
	if (!command.includes("node")) return [];
	const paths = [];
	for (const match of command.matchAll(NODE_SCRIPT_RE)) {
		const candidate = match[1];
		if (candidate && !candidate.startsWith("-")) paths.push(candidate);
	}
	return paths.length > 1 ? [...new Set(paths)] : paths;
}
function checkBinField(rootDir, binField) {
	const entries = [];
	if (typeof binField === "string") entries.push(["bin", binField]);
	else if (binField && typeof binField === "object") {
		for (const [name, target] of Object.entries(binField)) if (typeof target === "string") entries.push([name, target]);
	}
	const index = getActiveRepoFileIndex(rootDir);
	const violations = [];
	for (const [name, target] of entries) {
		const cleaned = target.replace(/^\.\//u, "");
		if (!(index?.fileSet.has(cleaned) || existsSync(path.resolve(rootDir, cleaned)))) {
			if (!cleaned.startsWith("dist/")) violations.push({
				script: `bin.${name}`,
				rule: "missing-bin-file",
				path: cleaned,
				message: `Bin target "${cleaned}" for "${name}" does not exist on disk.`
			});
			continue;
		}
		if (/\.(?:mts|mjs|cjs|js)$/u.test(cleaned)) {
			const text = readTextCached(rootDir, cleaned);
			const nl = text.indexOf("\n");
			if (!(nl === -1 ? text : text.slice(0, nl)).startsWith("#!/usr/bin/env node")) violations.push({
				script: `bin.${name}`,
				rule: "missing-bin-shebang",
				path: cleaned,
				message: `Bin target "${cleaned}" must start with "#!/usr/bin/env node".`
			});
		}
	}
	return {
		checked: entries.length,
		violations
	};
}
function checkPackageScripts(rootDir = REPO_ROOT) {
	const index = getActiveRepoFileIndex(rootDir);
	if (!(index?.fileSet.has("package.json") || existsSync(path.resolve(rootDir, "package.json")))) return {
		ok: true,
		checkedScripts: 0,
		checkedBins: 0,
		violations: []
	};
	const cleanScope = openCleanBlobScope(rootDir, index, "package-scripts:3");
	if (cleanScope?.isClean("package.json")) return {
		ok: true,
		checkedScripts: 0,
		checkedBins: 0,
		violations: []
	};
	const manifest = readJsonCached(rootDir, "package.json");
	const violations = [];
	let checkedScripts = 0;
	if (manifest.scripts && typeof manifest.scripts === "object") for (const [scriptName, rawCommand] of Object.entries(manifest.scripts)) {
		if (typeof rawCommand !== "string") continue;
		checkedScripts += 1;
		violations.push(...checkScriptPolicy(scriptName, rawCommand));
		for (const relScript of extractNodeScriptPaths(rawCommand)) {
			const cleaned = relScript.replace(/^\.\//u, "");
			if (cleaned.startsWith("dist/")) continue;
			if (!(index?.fileSet.has(cleaned) || existsSync(path.resolve(rootDir, cleaned)))) violations.push({
				script: scriptName,
				rule: "missing-script-file",
				path: cleaned,
				message: `Script "${scriptName}" invokes missing file "${cleaned}".`
			});
		}
	}
	const binCheck = checkBinField(rootDir, manifest.bin);
	violations.push(...binCheck.violations);
	if (violations.length === 0) cleanScope?.markClean("package.json");
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		checkedScripts,
		checkedBins: binCheck.checked,
		violations
	};
}
function runCheckPackageScriptsCli(args, rootDir = REPO_ROOT) {
	const summary = checkPackageScripts(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Package scripts check passed (${summary.checkedScripts} script(s), ${summary.checkedBins} bin(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.script} (${v.path}): ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$15 = {
	describe: "Verify package.json node script paths exist on disk and bin targets have node shebangs",
	help: "Usage: node check-package-scripts.mts [--json]",
	json: "native",
	intents: ["check package scripts"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckPackageScriptsCli, meta$15);

const LIFECYCLE_KEYS = [
	"preinstall",
	"install",
	"postinstall"
];
const SUSPICIOUS_INSTALL_RE = /\b(?:curl|wget)\b|\b(?:bash|sh)\s+-c\b|\bnode\s+-e\b/iu;
const PLAINTEXT_URL_RE = /^http:\/\/(?!(?:localhost|127\.0\.0\.1))/iu;
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function extractMetadataUrl(value) {
	if (typeof value === "string") return value.trim();
	if (isRecord(value) && typeof value["url"] === "string") return value["url"].trim();
}
function checkPackageSecurityManifest(relPath, pkg) {
	const violations = [];
	if (isRecord(pkg["scripts"])) for (const key of LIFECYCLE_KEYS) {
		const cmd = pkg["scripts"][key];
		if (typeof cmd === "string" && SUSPICIOUS_INSTALL_RE.test(cmd)) violations.push({
			file: relPath,
			rule: "pkg-suspicious-lifecycle-script",
			target: `scripts.${key}`,
			message: `Lifecycle hook "${key}" executes a suspicious shell/network command.`
		});
	}
	for (const field of [
		"repository",
		"homepage",
		"bugs"
	]) {
		const url = extractMetadataUrl(pkg[field]);
		if (url && PLAINTEXT_URL_RE.test(url)) violations.push({
			file: relPath,
			rule: "pkg-plaintext-metadata-url",
			target: field,
			message: `Metadata field "${field}" uses plaintext http:// URL "${url}"; use https://.`
		});
	}
	for (const field of ["bundledDependencies", "bundleDependencies"]) {
		const bundled = pkg[field];
		if (Array.isArray(bundled) && bundled.length > 0) violations.push({
			file: relPath,
			rule: "pkg-bundled-deps",
			target: field,
			message: `Non-empty "${field}" (${bundled.length} entry/entries) bypasses normal dependency auditing.`
		});
	}
	return violations;
}
function checkPackageSecurity(rootDir = REPO_ROOT, relFiles) {
	const targets = relFiles ? [...relFiles] : listWorkspacePackageJsons(rootDir, true);
	const index = getActiveRepoFileIndex(rootDir);
	const violations = [];
	let checkedFiles = 0;
	for (const relPath of targets) {
		if (!(index ? index.fileSet.has(relPath) : existsSync(path.resolve(rootDir, relPath)))) continue;
		let parsed;
		try {
			parsed = readJsonCached(rootDir, relPath);
		} catch {
			continue;
		}
		if (!isRecord(parsed)) continue;
		checkedFiles += 1;
		violations.push(...checkPackageSecurityManifest(relPath, parsed));
	}
	return {
		ok: violations.length === 0,
		checkedFiles,
		violations
	};
}
function runCheckPackageSecurityCli(args, rootDir = REPO_ROOT) {
	const summary = checkPackageSecurity(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Package security check passed (${summary.checkedFiles} manifest(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file} (${v.target}): ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$14 = {
	describe: "Audit package.json manifests for suspicious install hooks, plaintext metadata URLs, and bundledDependencies",
	help: "Usage: node check-package-security.mts [--json]",
	json: "native",
	intents: ["check package security"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckPackageSecurityCli, meta$14);

const CANDIDATES = [".prettierignore", ".config/.prettierignore"];
const CATCH_ALL_PATTERNS = /* @__PURE__ */ new Set([
	"*",
	"**",
	"**/*",
	"/*",
	"/**",
	"/**/*"
]);
function checkPrettierIgnoreText(relFile, text) {
	const violations = [];
	if (text.includes("\r\n")) violations.push({
		file: relFile,
		line: 1,
		rule: "prettierignore-crlf",
		message: `${relFile} contains CRLF line endings; normalize to LF.`
	});
	const inSubdir = relFile.includes("/");
	const seen = /* @__PURE__ */ new Set();
	const lines = text.replace(/\r\n/gu, "\n").split("\n");
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const trimmed = lines[index].trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const lineNo = index + 1;
		if (trimmed.includes("\\")) violations.push({
			file: relFile,
			line: lineNo,
			rule: "prettierignore-backslash-separator",
			message: `Use POSIX forward slashes instead of backslashes in "${trimmed}".`
		});
		if (CATCH_ALL_PATTERNS.has(trimmed)) violations.push({
			file: relFile,
			line: lineNo,
			rule: "prettierignore-catch-all",
			message: `Catch-all pattern "${trimmed}" disables formatting across the entire repository.`
		});
		if (seen.has(trimmed)) violations.push({
			file: relFile,
			line: lineNo,
			rule: "prettierignore-duplicate-pattern",
			message: `Duplicate ignore pattern "${trimmed}" in ${relFile}.`
		});
		seen.add(trimmed);
		const body = trimmed.startsWith("!") ? trimmed.slice(1) : trimmed;
		if (inSubdir && body.includes("/") && !body.startsWith("**/")) violations.push({
			file: relFile,
			line: lineNo,
			rule: "prettierignore-unanchored-config-glob",
			message: `Pattern "${trimmed}" in ${relFile} must start with "**/" so subdir-rooted matchers match repo-wide.`
		});
	}
	return violations;
}
function checkPrettierIgnore(rootDir = REPO_ROOT) {
	const violations = [];
	let checkedFiles = 0;
	for (const rel of CANDIDATES) {
		if (!hasRepoFile(rootDir, rel)) continue;
		checkedFiles += 1;
		violations.push(...checkPrettierIgnoreText(rel, readTextCached(rootDir, rel)));
	}
	return {
		ok: violations.length === 0,
		checkedFiles,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/check-prettier-ignore.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/check-prettier-ignore.mts",
					"--json"
				],
				safe: false
			},
			...v
		}))
	};
}
function runCheckPrettierIgnoreCli(args, rootDir = REPO_ROOT) {
	const summary = checkPrettierIgnore(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Prettier ignore check passed (${summary.checkedFiles} file(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$13 = {
	describe: "Enforce .prettierignore hygiene (no catch-all globs, duplicates, backslashes, CRLF, or unanchored .config/ globs)",
	help: "Usage: node check-prettier-ignore.mts [--json]",
	json: "native",
	intents: ["check prettier ignore", "enforce .prettierignore hygiene"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckPrettierIgnoreCli, meta$13);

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
function skipQuotedString$1(text, start) {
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
function skipRegexLiteral$1(text, start) {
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
	return skipRegexLiteral$1(text, start);
}
function findMatchingBrace(text, openIndex) {
	let depth = 0;
	for (let i = openIndex, { length } = text; i < length; i += 1) {
		const ch = text[i];
		if (ch === "'" || ch === "\"" || ch === "`") {
			i = skipQuotedString$1(text, i);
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
			i = skipQuotedString$1(block, i);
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
const SOURCE_EXT_RE = /\.[cm]?[jt]s$/u;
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
	return SOURCE_EXT_RE.test(name) && !TEST_EXT_RE.test(name);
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
const meta$12 = {
	describe: "Enforce Rolldown/Rollup bundler config and plugin filter regex hygiene (rolldown#12240)",
	help: "Usage: node check-rolldown-config.mts [--json]",
	json: "native",
	intents: ["check rolldown config"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckRolldownConfigCli, meta$12);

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
function skipRegexLiteral(source, index) {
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
function skipQuotedString(source, index, quote) {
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
		return canStartRegexLiteral(source, index) ? skipRegexLiteral(source, index) : -1;
	}
	if (ch === "`") return skipTemplateLiteral(source, index);
	if (ch === "'" || ch === "\"") return skipQuotedString(source, index, ch);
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
		const end = skipQuotedString(source, idx, ch);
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

const DEFAULT_CATALOG_PATH = "data/scripts-catalog.generated.json";
const SCRIPTS_TREE_SKIP_DIRS$1 = new Set([...DEFAULT_SKIP_DIRS].filter((name) => name !== "build"));
function inspectScriptFile(rootDir, relPath) {
	return inspectScriptSource(relPath, readTextCached(rootDir, relPath));
}
function skipDirsForCatalogRoot$1(relRoot) {
	const normalized = toPosix(relRoot).replace(/\/+$/u, "");
	return normalized === "scripts" || normalized.endsWith("/scripts") ? SCRIPTS_TREE_SKIP_DIRS$1 : DEFAULT_SKIP_DIRS;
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
function collectCatalogFiles(rootDir, roots) {
	const files = [];
	for (const relRoot of roots) collectFiles(rootDir, path.join(rootDir, relRoot), (name) => name.endsWith(".mts") && !name.endsWith(".test.mts"), files, true, skipDirsForCatalogRoot$1(relRoot));
	return [...new Set(files)].toSorted();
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
function renderCatalogJson(catalog) {
	return `${JSON.stringify(catalog, null, 2)}\n`;
}
function renderCatalogDts(catalog) {
	const lines = [
		"// Auto-generated by packages/check/codify/catalog.mts \u2014 do not edit by hand.",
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
	const outRel = readFlagValue(args, "--out") ?? "data/scripts-catalog.generated.json";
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
			console.error(`Script catalog is stale: ${outRel}. Refresh with: node packages/check/codify/catalog.mts --write`);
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
const meta$11 = {
	describe: "Build, query, or verify the typed catalog of committed .mts scripts",
	help: "Usage: node packages/check/codify/catalog.mts [--write|--check|--dts|--json|--find <query>|--out <path>]",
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
		describe: "Regenerate data/scripts-catalog.generated.json"
	}, {
		intent: "check scripts catalog freshness",
		args: ["--check"],
		mutates: false,
		describe: "Verify data/scripts-catalog.generated.json is up to date"
	}],
	replaces: ["list scripts", "find scripts"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCatalogCli, meta$11);

function isIdentStart(code) {
	return code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95 || code === 36 || code > 127;
}
function isIdentPart(code) {
	return isIdentStart(code) || code >= 48 && code <= 57;
}
function isDigit(code) {
	return code >= 48 && code <= 57;
}
function isRegexFlag(code) {
	return code === 100 || code === 103 || code === 105 || code === 109 || code === 115 || code === 117 || code === 118 || code === 121;
}
function maskPreservingNewlines(text) {
	const len = text.length;
	let out = "";
	for (let i = 0; i < len; i += 1) out += text.charCodeAt(i) === 10 ? "\n" : " ";
	return out;
}
function scanRegexEnd(source, slashIndex) {
	const len = source.length;
	let inCharClass = false;
	for (let i = slashIndex + 1; i < len; i += 1) {
		const code = source.charCodeAt(i);
		if (code === 10 || code === 13) return -1;
		if (code === 92) {
			i += 1;
			if (i >= len) return -1;
			const esc = source.charCodeAt(i);
			if (esc === 10 || esc === 13) return -1;
			continue;
		}
		if (code === 91) {
			inCharClass = true;
			continue;
		}
		if (code === 93 && inCharClass) {
			inCharClass = false;
			continue;
		}
		if (code === 47 && !inCharClass) {
			let end = i + 1;
			while (end < len && isRegexFlag(source.charCodeAt(end))) end += 1;
			return end;
		}
	}
	return -1;
}
function scanQuotedStringEnd(source, start, quoteCode) {
	const len = source.length;
	for (let i = start + 1; i < len; i += 1) {
		const code = source.charCodeAt(i);
		if (code === 92) {
			i += 1;
			if (i < len && source.charCodeAt(i) === 13 && i + 1 < len && source.charCodeAt(i + 1) === 10) i += 1;
			continue;
		}
		if (code === quoteCode) return i + 1;
		if (code === 10) return i;
	}
	return len;
}

const REGEX_PREFIX_KEYWORDS = /* @__PURE__ */ new Set([
	"await",
	"case",
	"default",
	"delete",
	"do",
	"else",
	"export",
	"in",
	"instanceof",
	"new",
	"of",
	"return",
	"throw",
	"typeof",
	"void",
	"yield"
]);
const PAREN_REGEX_KEYWORDS = /* @__PURE__ */ new Set([
	"if",
	"while",
	"for",
	"with"
]);
const LEX_MODE = Object.freeze({
	CODE: "code",
	TEMPLATE: "template"
});
function recordNewlines(state, start, end) {
	for (let pos = start; pos < end; pos += 1) if (state.source.charCodeAt(pos) === 10) state.lineStarts.push(pos + 1);
}
function pushCode(state, text) {
	state.codeChunks.push(text);
	state.codeStrChunks.push(text);
	state.commentChunks.push(maskPreservingNewlines(text));
}
function pushComment(state, kind, start, end) {
	const slice = state.source.slice(start, end);
	const masked = maskPreservingNewlines(slice);
	state.codeChunks.push(masked);
	state.codeStrChunks.push(masked);
	state.commentChunks.push(slice);
	state.nonCodeSpans.push({
		kind,
		start,
		end
	});
	recordNewlines(state, start, end);
}
function scanTemplateStep(state) {
	const { source, len } = state;
	const start = state.index;
	let i = start;
	while (i < len) {
		const code = source.charCodeAt(i);
		if (code === 92) {
			i += i + 1 < len ? 2 : 1;
			continue;
		}
		if (code === 96) {
			const end = i + 1;
			const slice = source.slice(start, end);
			state.codeChunks.push(`${maskPreservingNewlines(source.slice(start, i))}\``);
			state.codeStrChunks.push(slice);
			state.commentChunks.push(maskPreservingNewlines(slice));
			state.nonCodeSpans.push({
				kind: "template-quasi",
				start,
				end
			});
			recordNewlines(state, start, end);
			state.index = end;
			state.mode = LEX_MODE.CODE;
			state.canStartRegex = false;
			state.afterDot = false;
			state.lastKeyword = "";
			return;
		}
		if (code === 36 && i + 1 < len && source.charCodeAt(i + 1) === 123) {
			const exprStart = i + 2;
			const slice = source.slice(start, exprStart);
			state.codeChunks.push(`${maskPreservingNewlines(source.slice(start, i))}\${`);
			state.codeStrChunks.push(slice);
			state.commentChunks.push(maskPreservingNewlines(slice));
			if (i > start) state.nonCodeSpans.push({
				kind: "template-quasi",
				start,
				end: i
			});
			recordNewlines(state, start, exprStart);
			state.index = exprStart;
			state.templateBraceStack.push(0);
			state.mode = LEX_MODE.CODE;
			state.canStartRegex = true;
			state.afterDot = false;
			state.lastKeyword = "";
			return;
		}
		i += 1;
	}
	const slice = source.slice(start, len);
	state.codeChunks.push(maskPreservingNewlines(slice));
	state.codeStrChunks.push(slice);
	state.commentChunks.push(maskPreservingNewlines(slice));
	state.nonCodeSpans.push({
		kind: "template-quasi",
		start,
		end: len
	});
	recordNewlines(state, start, len);
	state.index = len;
}
function scanSlashToken(state, next) {
	const { source, len, index } = state;
	if (next === 47) {
		const nl = source.indexOf("\n", index + 2);
		const end = nl === -1 ? len : nl;
		pushComment(state, "line-comment", index, end);
		state.index = end;
		return true;
	}
	if (next === 42) {
		const closeIdx = source.indexOf("*/", index + 2);
		const end = closeIdx === -1 ? len : closeIdx + 2;
		pushComment(state, "block-comment", index, end);
		state.index = end;
		return true;
	}
	if (state.canStartRegex) {
		const regexEnd = scanRegexEnd(source, index);
		if (regexEnd !== -1) {
			const slice = source.slice(index, regexEnd);
			const masked = `/${maskPreservingNewlines(source.slice(index + 1, regexEnd))}`;
			state.codeChunks.push(masked);
			state.codeStrChunks.push(masked);
			state.commentChunks.push(maskPreservingNewlines(slice));
			state.nonCodeSpans.push({
				kind: "regex",
				start: index,
				end: regexEnd
			});
			state.index = regexEnd;
			state.canStartRegex = false;
			state.afterDot = false;
			state.lastKeyword = "";
			return true;
		}
	}
	return false;
}
function scanStringToken(state, quoteCode) {
	const { source, index } = state;
	const end = scanQuotedStringEnd(source, index, quoteCode);
	const slice = source.slice(index, end);
	const closed = end > index + 1 && source.charCodeAt(end - 1) === quoteCode;
	const quote = String.fromCharCode(quoteCode);
	const maskedCode = closed ? `${quote}${maskPreservingNewlines(source.slice(index + 1, end - 1))}${quote}` : `${quote}${maskPreservingNewlines(source.slice(index + 1, end))}`;
	state.codeChunks.push(maskedCode);
	state.codeStrChunks.push(slice);
	state.commentChunks.push(maskPreservingNewlines(slice));
	state.nonCodeSpans.push({
		kind: "string",
		start: index,
		end
	});
	recordNewlines(state, index, end);
	state.index = end;
	state.canStartRegex = false;
	state.afterDot = false;
	state.lastKeyword = "";
}
function scanWordOrNumber(state, code) {
	const { source, len } = state;
	if (isIdentStart(code)) {
		const start = state.index;
		let i = start + 1;
		while (i < len && isIdentPart(source.charCodeAt(i))) i += 1;
		const word = source.slice(start, i);
		pushCode(state, word);
		state.index = i;
		state.canStartRegex = !state.afterDot && REGEX_PREFIX_KEYWORDS.has(word);
		state.lastKeyword = state.afterDot ? "" : word;
		state.afterDot = false;
		return true;
	}
	if (isDigit(code)) {
		const start = state.index;
		let i = start + 1;
		while (i < len && (isIdentPart(source.charCodeAt(i)) || source.charCodeAt(i) === 46)) i += 1;
		pushCode(state, source.slice(start, i));
		state.index = i;
		state.canStartRegex = false;
		state.afterDot = false;
		state.lastKeyword = "";
		return true;
	}
	return false;
}
function scanWhitespace(state) {
	const { source, len } = state;
	const start = state.index;
	let i = start;
	while (i < len) {
		const c = source.charCodeAt(i);
		if (c === 10) {
			state.lineStarts.push(i + 1);
			i += 1;
		} else if (c === 32 || c === 9 || c === 13) i += 1;
		else break;
	}
	pushCode(state, source.slice(start, i));
	state.index = i;
}
function scanBraceOrPunct(state, code, next) {
	const stack = state.templateBraceStack;
	if (code === 123) {
		if (stack.length > 0) stack[stack.length - 1] = stack[stack.length - 1] + 1;
		pushCode(state, "{");
		state.index += 1;
		state.canStartRegex = true;
		state.afterDot = false;
		state.lastKeyword = "";
		return;
	}
	if (code === 125) {
		if (stack.length > 0 && stack[stack.length - 1] === 0) {
			stack.pop();
			pushCode(state, "}");
			state.index += 1;
			state.mode = LEX_MODE.TEMPLATE;
			state.afterDot = false;
			state.lastKeyword = "";
			return;
		}
		if (stack.length > 0) stack[stack.length - 1] = stack[stack.length - 1] - 1;
		pushCode(state, "}");
		state.index += 1;
		state.canStartRegex = true;
		state.afterDot = false;
		state.lastKeyword = "";
		return;
	}
	if (code === 43 && next === 43 || code === 45 && next === 45) {
		pushCode(state, state.source.slice(state.index, state.index + 2));
		state.index += 2;
		state.canStartRegex = false;
		state.afterDot = false;
		state.lastKeyword = "";
		return;
	}
	pushCode(state, state.source[state.index]);
	state.index += 1;
	if (code === 40) {
		state.parenAllowsRegexStack.push(PAREN_REGEX_KEYWORDS.has(state.lastKeyword));
		state.canStartRegex = true;
	} else if (code === 41) state.canStartRegex = state.parenAllowsRegexStack.pop() ?? false;
	else state.canStartRegex = code !== 93;
	state.afterDot = code === 46;
	state.lastKeyword = "";
}
function scanCodeStep(state) {
	const { source, len, index } = state;
	const code = source.charCodeAt(index);
	const next = index + 1 < len ? source.charCodeAt(index + 1) : 0;
	if (code === 47 && scanSlashToken(state, next)) return;
	if (code === 39 || code === 34) {
		scanStringToken(state, code);
		return;
	}
	if (code === 96) {
		pushCode(state, "`");
		state.index += 1;
		state.mode = LEX_MODE.TEMPLATE;
		return;
	}
	if (scanWordOrNumber(state, code)) return;
	if (code === 32 || code === 9 || code === 13 || code === 10) {
		scanWhitespace(state);
		return;
	}
	scanBraceOrPunct(state, code, next);
}
function lexSource(source) {
	const state = {
		source,
		len: source.length,
		codeChunks: [],
		codeStrChunks: [],
		commentChunks: [],
		nonCodeSpans: [],
		lineStarts: [0],
		templateBraceStack: [],
		parenAllowsRegexStack: [],
		mode: LEX_MODE.CODE,
		canStartRegex: true,
		afterDot: false,
		lastKeyword: "",
		index: 0
	};
	if (state.len >= 2 && source.charCodeAt(0) === 35 && source.charCodeAt(1) === 33) {
		const nl = source.indexOf("\n", 2);
		const end = nl === -1 ? state.len : nl;
		pushComment(state, "line-comment", 0, end);
		state.index = end;
	}
	while (state.index < state.len) if (state.mode === LEX_MODE.TEMPLATE) scanTemplateStep(state);
	else scanCodeStep(state);
	return {
		source,
		codeText: state.codeChunks.join(""),
		codeWithStrings: state.codeStrChunks.join(""),
		commentText: state.commentChunks.join(""),
		nonCodeSpans: state.nonCodeSpans,
		lineStarts: state.lineStarts
	};
}
function offsetToLine(lineStarts, offset) {
	let lo = 0;
	let hi = lineStarts.length - 1;
	while (lo <= hi) {
		const mid = lo + hi >> 1;
		if (lineStarts[mid] <= offset) lo = mid + 1;
		else hi = mid - 1;
	}
	return Math.max(1, hi + 1);
}
function isOffsetInNonCode(spans, offset) {
	let lo = 0;
	let hi = spans.length - 1;
	while (lo <= hi) {
		const mid = lo + hi >> 1;
		const span = spans[mid];
		if (offset < span.start) hi = mid - 1;
		else if (offset >= span.end) lo = mid + 1;
		else return true;
	}
	return false;
}

const SCRIPTS_TREE_SKIP_DIRS = new Set([...DEFAULT_SKIP_DIRS].filter((name) => name !== "build"));
function skipDirsForCatalogRoot(relRoot) {
	const normalized = toPosix(relRoot).replace(/\/+$/u, "");
	return normalized === "scripts" || normalized.endsWith("/scripts") ? SCRIPTS_TREE_SKIP_DIRS : DEFAULT_SKIP_DIRS;
}
const IMPORT_FROM_RE = /(?:^|[;\n])[ \t]*import\s+(?:type\s+)?(?:(?:\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)|(?:\{[^};]*\})|(?:[A-Za-z_$][A-Za-z0-9_$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*|\{[^};]*\}))?))\s+from\s+(['"])(\.\.?\/[^'"\n]+)\1/gmu;
const IMPORT_SIDE_EFFECT_RE = /(?:^|[;\n])[ \t]*import\s+(['"])(\.\.?\/[^'"\n]+)\1/gmu;
const EXPORT_FROM_RE = /(?:^|[;\n])[ \t]*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^};]*\})\s+from\s+(['"])(\.\.?\/[^'"\n]+)\1/gmu;
function findSpanAt(spans, offset) {
	let lo = 0;
	let hi = spans.length - 1;
	while (lo <= hi) {
		const mid = lo + hi >> 1;
		const span = spans[mid];
		if (offset < span.start) hi = mid - 1;
		else if (offset >= span.end) lo = mid + 1;
		else return span;
	}
}
function extractStaticRelativeImports(source) {
	if (!source.includes("./") && !source.includes("../")) return [];
	const lexed = lexSource(source);
	const refs = [];
	const patterns = [
		IMPORT_FROM_RE,
		IMPORT_SIDE_EFFECT_RE,
		EXPORT_FROM_RE
	];
	for (let p = 0, { length } = patterns; p < length; p += 1) {
		const re = new RegExp(patterns[p].source, "gmu");
		let match = re.exec(lexed.codeWithStrings);
		while (match !== null) {
			const full = match[0];
			const quote = match[1];
			const specifier = match[2];
			if (quote && specifier) {
				const kwOffset = full.search(/\b(?:import|export)\b/u);
				const absKwOffset = kwOffset >= 0 ? match.index + kwOffset : match.index;
				const specQuoteOffset = match.index + full.lastIndexOf(`${quote}${specifier}${quote}`);
				const quoteSpan = findSpanAt(lexed.nonCodeSpans, specQuoteOffset);
				if (!isOffsetInNonCode(lexed.nonCodeSpans, absKwOffset) && quoteSpan?.kind === "string") refs.push({
					line: offsetToLine(lexed.lineStarts, absKwOffset),
					specifier
				});
			}
			match = re.exec(lexed.codeWithStrings);
		}
	}
	return refs.toSorted((a, b) => a.line - b.line || a.specifier.localeCompare(b.specifier));
}
function isExistingFile(rootDir, resolvedRel, index) {
	if (resolvedRel.startsWith("..") || path.isAbsolute(resolvedRel)) return false;
	if (index?.fileSet.has(resolvedRel)) return true;
	const abs = path.resolve(rootDir, resolvedRel);
	if (!existsSync(abs)) return false;
	try {
		return statSync(abs).isFile();
	} catch {
		return false;
	}
}
function checkScriptImportsText(rootDir, relFile, source, index) {
	const refs = extractStaticRelativeImports(source);
	const violations = [];
	const dir = path.posix.dirname(toPosix(relFile));
	for (let i = 0, { length } = refs; i < length; i += 1) {
		const ref = refs[i];
		const cleanSpecifier = ref.specifier.split(/[?#]/u, 1)[0];
		const resolvedPath = toPosix(path.posix.normalize(path.posix.join(dir, cleanSpecifier)));
		if (!isExistingFile(rootDir, resolvedPath, index)) violations.push({
			file: relFile,
			line: ref.line,
			rule: "broken-relative-import",
			specifier: ref.specifier,
			resolvedPath,
			message: `Relative import "${ref.specifier}" resolves to missing file "${resolvedPath}".`
		});
	}
	return {
		checkedImports: refs.length,
		violations
	};
}
function checkScriptImports(rootDir = REPO_ROOT, roots) {
	const resolvedRoots = roots ?? resolveDefaultCatalogRoots(rootDir);
	const index = getActiveRepoFileIndex(rootDir);
	const files = [];
	for (const relRoot of resolvedRoots) {
		const absRoot = path.resolve(rootDir, relRoot);
		if (!index && !existsSync(absRoot)) continue;
		collectFiles(rootDir, absRoot, (name) => name.endsWith(".mts") && !name.endsWith(".test.mts"), files, true, skipDirsForCatalogRoot(relRoot));
	}
	const unique = [...new Set(index ? files : files.map(toPosix))].toSorted();
	const violations = [];
	let checkedImports = 0;
	const brokenFileSet = /* @__PURE__ */ new Set();
	for (let i = 0, { length } = unique; i < length; i += 1) {
		const relFile = unique[i];
		const res = checkScriptImportsText(rootDir, relFile, readTextCached(rootDir, relFile), index);
		checkedImports += res.checkedImports;
		if (res.violations.length > 0) {
			brokenFileSet.add(relFile);
			violations.push(...res.violations);
		}
	}
	return {
		ok: violations.length === 0,
		scannedFiles: unique.length,
		checkedImports,
		brokenFiles: brokenFileSet.size,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/check-script-imports.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/check-script-imports.mts",
					"--json"
				],
				safe: false
			},
			...v
		}))
	};
}
function runCheckScriptImportsCli(args, rootDir = REPO_ROOT) {
	const summary = checkScriptImports(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Script imports check passed (${summary.scannedFiles} script(s), ${summary.checkedImports} relative import(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$10 = {
	describe: "Verify all static relative imports in cataloged .mts scripts resolve to existing files on disk",
	help: "Usage: node packages/check/codify/check-script-imports.mts [--json]",
	json: "native",
	mutates: false,
	intents: ["check broken script imports", "verify relative imports across catalog scripts"],
	replaces: ["find broken imports"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckScriptImportsCli, meta$10);

const PLACEHOLDER_HINT_RE = /(?:example|placeholder|dummy|fake|sample|test[_-]?token|abcdefghijklmnopqrstuvwxyz|0{8,}|x{8,})/iu;
const SECRET_PATTERNS = [
	{
		rule: "secret-github-token",
		pattern: /\b(?:(?:ghp|gho|ghr)_[A-Za-z0-9]{36}|(?:ghs|ghu)_[A-Za-z0-9._]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/u,
		label: "GitHub personal access token"
	},
	{
		rule: "secret-npm-token",
		pattern: /\bnpm_[A-Za-z0-9]{36}\b/u,
		label: "npm access token"
	},
	{
		rule: "secret-aws-key",
		pattern: /\bAKIA[0-9A-Z]{16}\b/u,
		label: "AWS access key ID"
	},
	{
		rule: "secret-stripe-key",
		pattern: /\bsk_live_[A-Za-z0-9]{20,}\b/u,
		label: "Stripe live secret key"
	},
	{
		rule: "secret-anthropic-key",
		pattern: /\bsk-ant-api03-[A-Za-z0-9_-]{20,}\b/u,
		label: "Anthropic API key"
	},
	{
		rule: "secret-slack-token",
		pattern: /\bxox[baprs]-[0-9]{8,}-[0-9A-Za-z-]{10,}\b/u,
		label: "Slack API token"
	},
	{
		rule: "secret-slack-webhook",
		pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{16,}/u,
		label: "Slack incoming webhook URL"
	},
	{
		rule: "secret-discord-webhook",
		pattern: /https:\/\/discord(?:app)?\.com\/api\/webhooks\/\d{16,}\/[A-Za-z0-9_-]{30,}/u,
		label: "Discord webhook URL"
	},
	{
		rule: "secret-google-api-key",
		pattern: /\bAIza[0-9A-Za-z_-]{35}\b/u,
		label: "Google API key"
	},
	{
		rule: "secret-huggingface-token",
		pattern: /\bhf_[A-Za-z0-9]{30,}\b/u,
		label: "HuggingFace access token"
	},
	{
		rule: "secret-digitalocean-token",
		pattern: /\bdop_v1_[a-f0-9]{64}\b/u,
		label: "DigitalOcean personal access token"
	},
	{
		rule: "secret-gitlab-token",
		pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/u,
		label: "GitLab personal access token"
	},
	{
		rule: "secret-pem-private-key",
		pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u,
		label: "PEM private key header"
	}
];
const SECRET_PREFILTER_RE = /(?:ghp|gho|ghs|ghu|ghr)_|github_pat_|npm_|AKIA|sk_live_|sk-ant-api03-|xox[baprs]-|hooks\.slack\.com\/services\/|discord(?:app)?\.com\/api\/webhooks\/|AIza|hf_|dop_v1_|glpat-|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u;
function scanSecretsText(relPath, text) {
	if (!SECRET_PREFILTER_RE.test(text)) return [];
	const violations = [];
	const lines = text.split("\n");
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const line = lines[index];
		if (PLACEHOLDER_HINT_RE.test(line)) continue;
		for (const { rule, pattern, label } of SECRET_PATTERNS) if (pattern.test(line)) violations.push({
			file: relPath,
			line: index + 1,
			rule,
			message: `Potential ${label} leaked in "${relPath}"; store secrets in env vars or OS keychain.`
		});
	}
	return violations;
}
const MAX_SECRET_SCAN_BYTES = 2097152;
function checkSecrets(rootDir = REPO_ROOT, relRoots = [
	"src",
	"scripts",
	"docs",
	"agents",
	".github/workflows"
]) {
	const index = getActiveRepoFileIndex(rootDir);
	const files = [];
	for (const relRoot of relRoots) {
		const absRoot = path.resolve(rootDir, relRoot);
		if (!index && !existsSync(absRoot)) continue;
		collectFiles(rootDir, absRoot, (rel) => /\.(?:mts|mjs|ts|js|md|yml|yaml|json)$/u.test(rel) && !rel.endsWith(".test.mts"), files, true);
	}
	const unique = [...new Set(index ? files : files.map(toPosix))].toSorted();
	const cleanScope = openCleanBlobScope(rootDir, index, "secrets");
	const violations = [];
	let scannedFiles = 0;
	for (const relFile of unique) {
		if (cleanScope?.isClean(relFile)) {
			scannedFiles += 1;
			continue;
		}
		const cached = index?.textCache.get(relFile);
		if (cached === void 0 && statSync(path.resolve(rootDir, relFile)).size > MAX_SECRET_SCAN_BYTES) continue;
		scannedFiles += 1;
		const hits = scanSecretsText(relFile, cached ?? readTextCached(rootDir, relFile));
		if (hits.length === 0) cleanScope?.markClean(relFile);
		else violations.push(...hits);
	}
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		scannedFiles,
		violations
	};
}
function runCheckSecretsCli(args, rootDir = REPO_ROOT) {
	const summary = checkSecrets(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Secrets check passed (${summary.scannedFiles} file(s) scanned).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$9 = {
	describe: "Scan committed source, docs, and workflows for high-confidence leaked credentials and private keys",
	help: "Usage: node check-secrets.mts [--json]",
	json: "native",
	intents: [
		"check secrets in repo",
		"scan repo for leaked secrets",
		"check secrets"
	],
	mutates: false,
	replaces: ["gitleaks git", "trufflehog"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckSecretsCli, meta$9);

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---/u;
const MD_LINK_RE = /\[[^\]]+\]\(([^)\s]+)\)/gu;
const KEBAB_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
function stripQuotes(raw) {
	const trimmed = raw.trim();
	if (trimmed.startsWith("\"") && trimmed.endsWith("\"") || trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1);
	return trimmed;
}
function parseSkillFrontmatter(markdown) {
	const match = FRONTMATTER_RE.exec(markdown);
	if (!match?.[1]) return null;
	const fields = {};
	for (const line of match[1].split("\n")) {
		const kv = /^\s*([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/u.exec(line);
		if (!kv) continue;
		const key = kv[1];
		const value = stripQuotes(kv[2]);
		if (key === "name" && !fields.name) fields.name = value;
		else if (key === "description" && !fields.description) fields.description = value;
		else if (key === "internal") fields.internal = value;
		else if (key === "mcp-expose") fields.mcpExpose = value;
	}
	return fields;
}
function findSymlinks(rootDir, currentDir, relDir, out) {
	const index = getActiveRepoFileIndex(rootDir);
	if (index) {
		if (index.symlinks.length === 0) return;
		const prefix = `${relDir}/`;
		for (const sym of index.symlinks) if (sym.startsWith(prefix)) out.push(sym);
		return;
	}
	const entries = readdirSync(currentDir, { withFileTypes: true }).toSorted((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
	for (const entry of entries) {
		const full = path.join(currentDir, entry.name);
		const childRel = `${relDir}/${entry.name}`;
		if (entry.isSymbolicLink()) out.push(childRel);
		else if (entry.isDirectory()) findSymlinks(rootDir, full, childRel, out);
	}
}
function extractRelativeLinks(body) {
	if (!body.includes("](")) return [];
	const links = [];
	const stripped = body.replace(/```[\s\S]*?```/gu, "").replace(/`[^`\n]+`/gu, " ");
	for (const match of stripped.matchAll(MD_LINK_RE)) {
		const rawTarget = match[1].split("#")[0];
		if (!rawTarget || rawTarget.startsWith("http://") || rawTarget.startsWith("https://") || rawTarget.startsWith("mailto:") || rawTarget.startsWith("skill://") || rawTarget.startsWith("/")) continue;
		links.push(rawTarget);
	}
	return links;
}
function verifyRelativeLinks(skillSlug, skillDir, relSkillDir, relLinks, rootDir) {
	if (relLinks.length === 0) return [];
	const index = getActiveRepoFileIndex(rootDir);
	const violations = [];
	for (const rawTarget of relLinks) {
		let targetExists;
		if (index) {
			const normalized = path.posix.normalize(`${relSkillDir}/${rawTarget}`).replace(/\/+$/u, "");
			targetExists = !normalized.startsWith("..") && (index.fileSet.has(normalized) || index.dirChildren.has(normalized)) ? true : existsSync(path.resolve(skillDir, rawTarget));
		} else targetExists = existsSync(path.resolve(skillDir, rawTarget));
		if (!targetExists) violations.push({
			skill: skillSlug,
			rule: "broken-skill-link",
			path: `${relSkillDir}/SKILL.md`,
			message: `Broken relative link "${rawTarget}" in ${skillSlug}/SKILL.md.`
		});
	}
	return violations;
}
function checkSingleSkill(rootDir, skillDir, relSkillDir, slug, skillsCache) {
	const violations = [];
	const symlinks = [];
	findSymlinks(rootDir, skillDir, relSkillDir, symlinks);
	for (const sym of symlinks) violations.push({
		skill: slug,
		rule: "skill-symlink",
		path: sym,
		message: `Skill "${slug}" contains symlink "${sym}".`
	});
	const skillMdPath = path.join(skillDir, "SKILL.md");
	const relSkillMd = `${relSkillDir}/SKILL.md`;
	if (!KEBAB_SLUG_RE.test(slug)) violations.push({
		skill: slug,
		rule: "non-kebab-skill-dir",
		path: relSkillDir,
		message: `Skill directory "${slug}" must use lowercase-with-hyphens naming.`
	});
	const index = getActiveRepoFileIndex(rootDir);
	if (!(index ? index.fileSet.has(relSkillMd) : existsSync(skillMdPath))) {
		violations.push({
			skill: slug,
			rule: "missing-skill-md",
			path: relSkillDir,
			message: `Skill directory "${slug}" has no SKILL.md.`
		});
		return violations;
	}
	const oid = skillsCache && index?.dirtyFiles && !index.dirtyFiles.has(relSkillMd) ? index.gitSnapshot?.blobOids?.get(relSkillMd) : void 0;
	const cachedSkill = oid ? skillsCache?.entries.get(oid) : void 0;
	if (cachedSkill && cachedSkill.slug === slug) {
		violations.push(...verifyRelativeLinks(slug, skillDir, relSkillDir, cachedSkill.relLinks, rootDir));
		return violations;
	}
	const text = readTextCached(rootDir, relSkillMd);
	const fm = parseSkillFrontmatter(text);
	if (!fm) {
		violations.push({
			skill: slug,
			rule: "missing-frontmatter",
			path: relSkillMd,
			message: `Skill "${slug}" is missing YAML frontmatter.`
		});
		return violations;
	}
	const startCount = violations.length;
	if (fm.name !== slug) violations.push({
		skill: slug,
		rule: "name-mismatch",
		path: relSkillMd,
		message: `Frontmatter name "${fm.name ?? ""}" does not match directory "${slug}".`
	});
	if (!fm.description) violations.push({
		skill: slug,
		rule: "missing-description",
		path: relSkillMd,
		message: `Skill "${slug}" is missing a frontmatter description.`
	});
	if (fm.mcpExpose === "true" && fm.internal !== "false") violations.push({
		skill: slug,
		rule: "conflicting-mcp-expose",
		path: relSkillMd,
		message: `Skill "${slug}" sets mcp-expose: true without internal: "false".`
	});
	const body = text.replace(FRONTMATTER_RE, "");
	if (!body.trim()) violations.push({
		skill: slug,
		rule: "empty-skill-body",
		path: relSkillMd,
		message: `Skill "${slug}" SKILL.md has an empty instruction body after frontmatter.`
	});
	const relLinks = extractRelativeLinks(body);
	if (oid && skillsCache && violations.length === startCount) {
		skillsCache.entries.set(oid, {
			slug,
			relLinks
		});
		skillsCache.dirty = true;
	}
	violations.push(...verifyRelativeLinks(slug, skillDir, relSkillDir, relLinks, rootDir));
	return violations;
}
function checkSkillsCatalog(rootDir = REPO_ROOT, options = {}) {
	const roots = options.roots ?? ["packages/ai/catalog/skills/pulk", "skills"];
	const index = getActiveRepoFileIndex(rootDir);
	let skillsCache;
	if (index && !isCleanBlobCacheDisabled() && getGitTrackedFileSet(rootDir)) {
		getGitDirtyFiles(rootDir);
		if (!index.skillsCache) index.skillsCache = loadSkillsCache(rootDir);
		skillsCache = index.skillsCache;
	}
	const violations = [];
	let checkedSkills = 0;
	for (const relRoot of roots) {
		const absRoot = path.resolve(rootDir, relRoot);
		if (!existsSync(absRoot)) continue;
		const entries = readdirSync(absRoot, { withFileTypes: true }).toSorted((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
		const normalizedRoot = toPosix(relRoot).replace(/\/+$/u, "");
		for (const entry of entries) {
			if (entry.name === "shared" || entry.name.startsWith(".")) continue;
			if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
			const skillDir = path.join(absRoot, entry.name);
			const relSkillDir = `${normalizedRoot}/${entry.name}`;
			checkedSkills += 1;
			violations.push(...checkSingleSkill(rootDir, skillDir, relSkillDir, entry.name, skillsCache));
		}
	}
	if (skillsCache) saveSkillsCache(rootDir, skillsCache);
	return {
		ok: violations.length === 0,
		checkedSkills,
		violations
	};
}
function runCheckSkillsCli(args, rootDir = REPO_ROOT) {
	const rootsRaw = readFlagValue(args, "--roots");
	const roots = rootsRaw ? rootsRaw.split(",").map((item) => item.trim()).filter(Boolean) : void 0;
	const summary = checkSkillsCatalog(rootDir, roots ? { roots } : {});
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Skills catalog check passed (${summary.checkedSkills} skill(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.skill} (${v.path}): ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$8 = {
	describe: "Verify SKILL.md frontmatter, mcp-expose/internal consistency, symlink absence, and relative links",
	help: "Usage: node check-skills.mts [--roots a,b] [--json]",
	json: "native",
	intents: ["check skills"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckSkillsCli, meta$8);

const ROOT_TAZE_FILES = [
	"taze.config.ts",
	"taze.config.mts",
	"taze.config.js",
	"taze.config.mjs",
	"taze.config.cjs",
	"taze.config.json",
	".tazerc",
	".tazerc.json"
];
const CONFIG_TAZE_FILES = [
	".config/taze.config.mts",
	".config/taze.config.ts",
	".config/taze.config.mjs",
	".config/taze.config.js"
];
function checkTazeConfigText(relFile, text) {
	const violations = [];
	if (/\binteractive\s*:\s*true\b/u.test(text)) violations.push({
		file: relFile,
		rule: "taze-interactive-enabled",
		message: `${relFile} sets interactive: true; keep taze non-interactive for automation.`
	});
	if (/\bmaturityPeriod\s*:\s*0(?:\b|[^\d])/u.test(text)) violations.push({
		file: relFile,
		rule: "taze-zero-maturity-period",
		message: `${relFile} sets maturityPeriod: 0; preserve dependency soak cooldown.`
	});
	if (/\brequestTimeout\s*:\s*0(?:\b|[^\d])/u.test(text)) violations.push({
		file: relFile,
		rule: "taze-disabled-timeout",
		message: `${relFile} disables requestTimeout (0); set a positive timeout.`
	});
	return violations;
}
function checkTazeConfig(rootDir = REPO_ROOT) {
	const violations = [];
	let checkedFiles = 0;
	for (const rel of ROOT_TAZE_FILES) if (hasRepoFile(rootDir, rel)) {
		checkedFiles += 1;
		violations.push({
			file: rel,
			rule: "root-taze-config-forbidden",
			message: `Root-level ${rel} is auto-discovered by taze and overrides CLI --include; move it under .config/.`
		});
	}
	for (const rel of CONFIG_TAZE_FILES) {
		if (!hasRepoFile(rootDir, rel)) continue;
		checkedFiles += 1;
		violations.push(...checkTazeConfigText(rel, readTextCached(rootDir, rel)));
	}
	return {
		ok: violations.length === 0,
		checkedFiles,
		violations
	};
}
function runCheckTazeConfigCli(args, rootDir = REPO_ROOT) {
	const summary = checkTazeConfig(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Taze config check passed (${summary.checkedFiles} file(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$7 = {
	describe: "Enforce taze config hygiene (no root auto-discovered config, non-interactive, positive maturityPeriod/timeout)",
	help: "Usage: node check-taze-config.mts [--json]",
	json: "native",
	intents: ["check taze config", "enforce taze config hygiene"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckTazeConfigCli, meta$7);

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
const MECHANICAL_LINE_FIXES = [
	[/\s*\((?:(?:verified|probed|captured|read|as of)\s+)?(?:202[4-9]-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12][0-9]|3[01]))?|(?:(?:0?[1-9]|[12][0-9]|3[01])\s+)?(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+202[4-9])\)/giu, ""],
	[/;\s*(?:verified|probed|captured)\s+202[4-9]-\d{2}-\d{2}/giu, ""],
	[/\s+Read\s+202[4-9]-\d{2}-\d{2}\./gu, ""],
	[/\bVerified on 202[4-9]-\d{2}-\d{2}:\s*/gu, ""],
	[/\bAs of 202[4-9]-\d{2}(?:-\d{2})?,\s*/gu, ""],
	[/,\s*202[4-9]-\d{2}-\d{2}(?=\))/gu, ""],
	[/\((\d+)\s+phases\)/giu, "($1 steps)"],
	[/\bshipped\s+API\b/gu, "published API"],
	[/\bshipped\s+entrypoints\b/gu, "published entrypoints"],
	[/\bshipped\s+declarations\b/gu, "published declarations"],
	[/\bshipped\s+release\b/gu, "published release"],
	[/\bshipped\s+source\b/gu, "published source"],
	[/\bshipped-code\b/gu, "production-code"],
	[/\bwork\s+shipped\b/gu, "work done"],
	[/\bnot\s+shipped\b/gu, "not packaged"]
];
function applyMechanicalLineFixes(line) {
	let current = line;
	let applied = 0;
	for (const [pattern, replacement] of MECHANICAL_LINE_FIXES) {
		const next = current.replace(pattern, replacement);
		if (next !== current) {
			applied += 1;
			current = next;
		}
	}
	return {
		line: current,
		applied
	};
}
function cleanTimelessDocsText(text) {
	const lines = text.split("\n");
	const out = [];
	const fence = {
		char: "",
		len: 0
	};
	let fixesApplied = 0;
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index];
		if (stepFenceState(line, fence) || fence.char || ALLOW_DIRECTIVE_RE.test(line)) {
			out.push(line);
			continue;
		}
		if (DATE_HEADER_RE.test(line)) {
			fixesApplied += 1;
			if (out.length > 0 && out[out.length - 1] === "" && index + 1 < lines.length && lines[index + 1] === "") index += 1;
			continue;
		}
		const protectedChunks = [];
		const { line: fixedMasked, applied } = applyMechanicalLineFixes(line.replace(/<!--[\s\S]*?-->|`[^`]*`|https?:\/\/\S+|"[^"]*"/gu, (token) => {
			return `\u0000${protectedChunks.push(token) - 1}\u0000`;
		}));
		if (applied > 0) {
			fixesApplied += applied;
			const restored = fixedMasked.replace(/\u0000(\d+)\u0000/gu, (_m, idx) => protectedChunks[Number(idx)] ?? "");
			out.push(restored);
		} else out.push(line);
	}
	const updated = out.join("\n");
	return {
		changed: updated !== text,
		text: updated,
		fixesApplied
	};
}

const DEFAULT_TIMELESS_DOC_ROOTS = [
	"docs",
	"agents",
	"template/base/conditional",
	"template/base/universal/docs"
];
function isScannableDocPath(rel) {
	if (path.basename(rel) === "CHANGELOG.md") return false;
	if (rel.startsWith("docs/audit/")) return false;
	if (rel.startsWith("template/base/conditional/")) return rel.includes("/docs/");
	return true;
}
function discoverTimelessDocFiles(rootDir = REPO_ROOT, relRoots = DEFAULT_TIMELESS_DOC_ROOTS) {
	const index = getActiveRepoFileIndex(rootDir);
	const files = [];
	for (const relRoot of relRoots) {
		const absRoot = path.resolve(rootDir, relRoot);
		if (relRoot.endsWith(".md")) {
			if (existsSync(absRoot)) {
				const rel = toPosix(path.relative(rootDir, absRoot));
				if (isScannableDocPath(rel)) files.push(rel);
			}
			continue;
		}
		if (!index && !existsSync(absRoot)) continue;
		collectFiles(rootDir, absRoot, (name) => name.endsWith(".md"), files, true);
	}
	return [...new Set(files.map(toPosix).filter(isScannableDocPath))].toSorted();
}
function checkTimelessDocs(rootDir = REPO_ROOT, options = {}) {
	const relRoots = options.roots ?? DEFAULT_TIMELESS_DOC_ROOTS;
	const index = getActiveRepoFileIndex(rootDir);
	const unique = discoverTimelessDocFiles(rootDir, relRoots);
	const cleanScope = options.roots === void 0 ? openCleanBlobScope(rootDir, index, "timeless-docs") : void 0;
	const violations = [];
	for (const relFile of unique) {
		if (cleanScope?.isClean(relFile)) continue;
		const hits = checkTimelessDocsText(relFile, readTextCached(rootDir, relFile));
		if (hits.length === 0) cleanScope?.markClean(relFile);
		else violations.push(...hits);
	}
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		scannedFiles: unique.length,
		violations: violations.map((v) => ({
			...v,
			fixCommand: "node packages/check/codify/check-timeless-docs.mts --fix",
			fix: {
				command: [
					"node",
					"packages/check/codify/check-timeless-docs.mts",
					"--fix"
				],
				safe: true
			}
		}))
	};
}
function fixTimelessDocs(rootDir = REPO_ROOT, options = {}) {
	const relRoots = options.roots ?? DEFAULT_TIMELESS_DOC_ROOTS;
	const dryRun = options.dryRun ?? false;
	const unique = discoverTimelessDocFiles(rootDir, relRoots);
	const changedFiles = [];
	let fixesApplied = 0;
	const remaining = [];
	for (const relFile of unique) {
		const before = readTextCached(rootDir, relFile);
		const result = cleanTimelessDocsText(before);
		const afterText = result.changed ? result.text : before;
		if (result.changed) {
			changedFiles.push(relFile);
			fixesApplied += result.fixesApplied;
			if (!dryRun) writeFileSync(path.resolve(rootDir, relFile), afterText, "utf8");
		}
		remaining.push(...checkTimelessDocsText(relFile, afterText));
	}
	return {
		changedFiles,
		fixesApplied,
		remaining
	};
}
function runCheckTimelessDocsCli(args, rootDir = REPO_ROOT) {
	const pathsRaw = readFlagValue(args, "--paths");
	const roots = pathsRaw ? pathsRaw.split(",").map((entry) => entry.trim()).filter(Boolean) : void 0;
	const json = args.includes("--json");
	if (args.includes("--fix") || args.includes("--dry-run")) {
		const dryRun = args.includes("--dry-run");
		const result = fixTimelessDocs(rootDir, {
			...roots ? { roots } : {},
			dryRun
		});
		const ok = result.remaining.length === 0;
		if (json) console.log(JSON.stringify({
			ok,
			dryRun,
			...result
		}, null, 2));
		else {
			console.log(`${dryRun ? "Would update" : "Updated"} ${result.changedFiles.length} file(s) (${result.fixesApplied} mechanical fix(es)); ${result.remaining.length} remaining finding(s).`);
			for (const v of result.remaining) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
		}
		return ok ? 0 : 1;
	}
	const summary = checkTimelessDocs(rootDir, roots ? { roots } : {});
	if (json) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Timeless docs check passed (${summary.scannedFiles} file(s) scanned).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$6 = {
	describe: "Block dated entries, implementation-stage phase/wave/tier labels, rollout vN tags, and shipped phrasing in docs (supports --fix)",
	help: "Usage: node check-timeless-docs.mts [--paths a,b] [--fix] [--dry-run] [--json]",
	json: "native",
	intents: ["check timeless docs"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckTimelessDocsCli, meta$6);

const checker = defineLineChecker({
	id: "vitest-config",
	label: "Vitest config",
	commentStyle: "slash",
	target: {
		kind: "dir-match",
		dirs: ["", ".config"],
		pattern: /^vitest(?:\.[^.]+)*\.config\.(?:mts|ts|mjs|js|cts|cjs)$/u
	},
	rules: [
		{
			rule: "vitest-ignore-unhandled-errors",
			re: /\bdangerouslyIgnoreUnhandledErrors\s*:\s*true\b/u,
			message: "Do not set dangerouslyIgnoreUnhandledErrors: true in Vitest config."
		},
		{
			rule: "vitest-allow-only",
			re: /\ballowOnly\s*:\s*true\b/u,
			message: "Do not enable allowOnly: true in Vitest config; focused tests hide skipped suites."
		},
		{
			rule: "vitest-isolate-disabled",
			re: /\bisolate\s*:\s*false\b/u,
			message: "Do not disable test isolation (isolate: false) globally in Vitest config."
		},
		{
			rule: "vitest-report-on-failure-disabled",
			re: /\breportOnFailure\s*:\s*false\b/u,
			message: "Keep reportOnFailure: true so coverage stays measurable on failing runs."
		},
		{
			rule: "vitest-coverage-disabled",
			re: /\benabled\s*:\s*false\b/u,
			message: "Do not disable Vitest coverage (enabled: false) in config."
		},
		{
			rule: "vitest-zero-timeout",
			re: /\btestTimeout\s*:\s*0(?:\b|[^\d])/u,
			message: "Do not disable Vitest testTimeout with 0."
		}
	]
});
const checkVitestConfigText = checker.checkText;
const checkVitestConfig = checker.check;
const runCheckVitestConfigCli = checker.runCli;
const meta$5 = {
	describe: "Enforce Vitest config hygiene (isolation, unhandled errors, allowOnly, coverage, timeouts)",
	help: "Usage: node check-vitest-config.mts [--json]",
	json: "native",
	intents: ["check vitest config", "enforce vitest config hygiene"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckVitestConfigCli, meta$5);

function scanQuotedEnd(text, start, quote) {
	for (let i = start + 1, { length } = text; i < length; i += 1) {
		const ch = text[i];
		if (quote === "'") {
			if (ch === "'") {
				if (text[i + 1] === "'") i += 1;
				else return i;
			}
		} else if (ch === "\\") i += 1;
		else if (ch === "\"") return i;
	}
	return -1;
}
function stripYamlComment(raw) {
	for (let i = 0, { length } = raw; i < length; i += 1) {
		const ch = raw[i];
		if (ch === "'" || ch === "\"") {
			const end = scanQuotedEnd(raw, i, ch);
			if (end === -1) return raw.trim();
			i = end;
		} else if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "	")) return raw.slice(0, i).trim();
	}
	return raw.trim();
}

function parseQuotedScalar(text, quote) {
	let out = "";
	for (let i = 1, { length } = text; i < length; i += 1) {
		const ch = text[i];
		if (quote === "'") {
			if (ch === "'" && text[i + 1] === "'") {
				out += "'";
				i += 1;
			} else if (ch === "'") return {
				value: out,
				endIndex: i + 1
			};
			else out += ch;
		} else if (ch === "\\" && i + 1 < length) {
			out += text[i + 1];
			i += 1;
		} else if (ch === "\"") return {
			value: out,
			endIndex: i + 1
		};
		else out += ch;
	}
}
function parseYamlScalar(raw) {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.startsWith("#")) return;
	if (trimmed[0] === "'" || trimmed[0] === "\"") {
		const parsed = parseQuotedScalar(trimmed, trimmed[0]);
		if (!parsed) return;
		const rest = trimmed.slice(parsed.endIndex).trim();
		return !rest || rest.startsWith("#") ? parsed.value : void 0;
	}
	const idx = trimmed.search(/\s#/u);
	return (idx === -1 ? trimmed : trimmed.slice(0, idx)).trim() || void 0;
}
function findUnquotedColonIndex(trimmed) {
	for (let i = 0, { length } = trimmed; i < length; i += 1) if (trimmed[i] === ":") {
		const next = trimmed[i + 1];
		if (next === void 0 || next === " " || next === "	") return i;
	}
	return -1;
}
function parseMappingLine(trimmed) {
	if (trimmed[0] === "'" || trimmed[0] === "\"") {
		const parsed = parseQuotedScalar(trimmed, trimmed[0]);
		const after = parsed ? trimmed.slice(parsed.endIndex).trimStart() : "";
		return parsed && after.startsWith(":") ? {
			key: parsed.value,
			rest: after.slice(1).trim()
		} : void 0;
	}
	const colonIdx = findUnquotedColonIndex(trimmed);
	if (colonIdx <= 0) return;
	const key = trimmed.slice(0, colonIdx).trim();
	return key ? {
		key,
		rest: trimmed.slice(colonIdx + 1).trim()
	} : void 0;
}
function stripRestComment(rest) {
	if (!rest || rest.startsWith("#")) return "";
	if (rest[0] === "'" || rest[0] === "\"") return rest;
	const idx = rest.search(/\s#/u);
	return (idx === -1 ? rest : rest.slice(0, idx)).trim();
}
function skipHorizontalSpace(text, index) {
	let i = index;
	while (i < text.length && (text[i] === " " || text[i] === "	")) i += 1;
	return i;
}
function readFlowItem(text, start) {
	const ch = text[start];
	if (ch === "'" || ch === "\"") {
		const parsed = parseQuotedScalar(text.slice(start), ch);
		return parsed ? {
			value: parsed.value,
			nextIndex: start + parsed.endIndex
		} : void 0;
	}
	let end = start;
	while (end < text.length && text[end] !== "," && text[end] !== "]") end += 1;
	const value = text.slice(start, end).trim();
	return value ? {
		value,
		nextIndex: end
	} : void 0;
}
function parseFlowSequence(raw) {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("[")) return;
	const items = [];
	let i = 1;
	while (i < trimmed.length) {
		i = skipHorizontalSpace(trimmed, i);
		if (trimmed[i] === "]") {
			const trailing = trimmed.slice(i + 1).trim();
			return !trailing || trailing.startsWith("#") ? items : void 0;
		}
		const item = readFlowItem(trimmed, i);
		if (!item) return;
		items.push(item.value);
		i = skipHorizontalSpace(trimmed, item.nextIndex);
		if (trimmed[i] === ",") i += 1;
		else if (trimmed[i] !== "]") return;
	}
}
function isSequenceItem(trimmed) {
	return trimmed === "-" || trimmed.startsWith("- ") || trimmed.startsWith("-	");
}

const SUPPORTED_VERSIONS = /* @__PURE__ */ new Set(["v0.0.2", "v0.0.3"]);
const ALLOWED_ROOT_KEYS = /* @__PURE__ */ new Set([
	"version",
	"workflows",
	"dependencies"
]);
const VALID_REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/u;
const INVALID_REF_CHAR_RE = /[\\\s\u0000-\u001f?#]/u;
const COMMIT_DIGEST_RE = /^(?:sha1-[a-f0-9]{40}|sha256-[a-f0-9]{64})$/iu;
const INVALID_DEP_SENTINEL = "\0invalid";
function isValidActionsCommitDigest(value) {
	return COMMIT_DIGEST_RE.test(value);
}
function isValidRepoSegment(seg) {
	return seg.length > 0 && seg !== "." && seg !== ".." && VALID_REPO_SEGMENT_RE.test(seg);
}
function hasValidSubpathSegments(parts) {
	for (let i = 2, { length } = parts; i < length; i += 1) {
		const seg = parts[i];
		if (!seg || seg === "." || seg === "..") return false;
	}
	return true;
}
function canonicalizeActionRef(raw) {
	if (!raw || raw.trim() !== raw) return;
	const atIndex = raw.lastIndexOf("@");
	if (atIndex <= 0 || atIndex === raw.length - 1) return;
	const specifier = raw.slice(0, atIndex);
	const ref = raw.slice(atIndex + 1);
	if (specifier.includes("@") || INVALID_REF_CHAR_RE.test(specifier) || INVALID_REF_CHAR_RE.test(ref)) return;
	const parts = specifier.split("/");
	if (parts.length < 2 || !isValidRepoSegment(parts[0]) || !isValidRepoSegment(parts[1]) || !hasValidSubpathSegments(parts)) return;
	return {
		key: `${parts[0].toLowerCase()}/${parts[1].toLowerCase()}@${ref}`,
		owner: parts[0],
		repository: parts[1],
		ref,
		hasSubpath: parts.length > 2
	};
}
function parseLockDependencyKey(raw) {
	const parsed = canonicalizeActionRef(raw);
	return parsed && !parsed.hasSubpath ? parsed.key : void 0;
}
function handleRootLine(state, trimmed) {
	state.currentWorkflow = void 0;
	state.currentDepKey = void 0;
	state.inDepUses = false;
	if (trimmed === "---") {
		if (state.sawDocumentStart || state.seenRootKeys.size > 0) return false;
		state.sawDocumentStart = true;
		return true;
	}
	const entry = parseMappingLine(trimmed);
	if (!entry || !ALLOWED_ROOT_KEYS.has(entry.key) || state.seenRootKeys.has(entry.key)) return false;
	state.seenRootKeys.add(entry.key);
	if (entry.key === "version") {
		state.version = parseYamlScalar(entry.rest);
		state.section = "none";
		return true;
	}
	const rest = stripRestComment(entry.rest);
	if (rest !== "" && rest !== "{}") return false;
	state.section = rest === "{}" ? "none" : entry.key;
	return true;
}
function appendWorkflowFlowRefs(refs, rawRest) {
	const flowItems = parseFlowSequence(rawRest);
	if (!flowItems) return false;
	for (const item of flowItems) {
		const depKey = parseLockDependencyKey(item);
		if (depKey) refs.push(depKey);
	}
	return true;
}
function handleWorkflowsLine(state, indent, trimmed) {
	if (state.currentWorkflow !== void 0 && indent >= state.workflowIndent && isSequenceItem(trimmed)) {
		const refVal = parseYamlScalar(trimmed.slice(1));
		const depKey = refVal ? parseLockDependencyKey(refVal) : void 0;
		if (depKey) state.workflowRefs.get(state.currentWorkflow).push(depKey);
		return true;
	}
	if (state.workflowIndent !== -1 && indent !== state.workflowIndent) return false;
	const entry = parseMappingLine(trimmed);
	const normalizedPath = entry ? toPosix(entry.key).replace(/^(?:\.\/)+/u, "") : "";
	if (!entry || state.workflowRefs.has(normalizedPath)) return false;
	state.workflowIndent = indent;
	const refs = [];
	state.workflowRefs.set(normalizedPath, refs);
	if (stripRestComment(entry.rest) === "") {
		state.currentWorkflow = normalizedPath;
		return true;
	}
	state.currentWorkflow = void 0;
	return appendWorkflowFlowRefs(refs, entry.rest);
}
function applyDependencyField(state, dep, indent, entry) {
	if (dep.seenFields.has(entry.key)) return false;
	dep.seenFields.add(entry.key);
	if (entry.key === "commit") dep.commit = parseYamlScalar(entry.rest) ?? "";
	else if (entry.key === "hostname") {
		dep.hasHostname = true;
		dep.hostname = parseYamlScalar(entry.rest) ?? "";
	} else if (entry.key === "uses") {
		if (stripRestComment(entry.rest) === "") {
			state.inDepUses = true;
			state.depUsesIndent = indent;
		} else {
			const flowItems = parseFlowSequence(entry.rest);
			if (!flowItems) dep.uses.push(INVALID_DEP_SENTINEL);
			else for (const item of flowItems) dep.uses.push(parseLockDependencyKey(item) ?? INVALID_DEP_SENTINEL);
		}
	}
	return true;
}
function startDependencyEntry(state, indent, trimmed) {
	state.inDepUses = false;
	const entry = parseMappingLine(trimmed);
	if (!entry) return false;
	state.depIndent = indent;
	const depKey = parseLockDependencyKey(entry.key);
	if (!depKey) {
		state.currentDepKey = void 0;
		return true;
	}
	if (state.dependencies.has(depKey)) return false;
	state.currentDepKey = depKey;
	state.dependencies.set(depKey, {
		hasHostname: false,
		seenFields: /* @__PURE__ */ new Set(),
		uses: []
	});
	return true;
}
function handleDependenciesLine(state, indent, trimmed) {
	if (state.inDepUses && state.currentDepKey !== void 0 && indent >= state.depUsesIndent && isSequenceItem(trimmed)) {
		const childVal = parseYamlScalar(trimmed.slice(1));
		const childKey = childVal ? parseLockDependencyKey(childVal) : void 0;
		state.dependencies.get(state.currentDepKey)?.uses.push(childKey ?? INVALID_DEP_SENTINEL);
		return true;
	}
	if (state.depIndent !== -1 && indent < state.depIndent) return false;
	if (state.depIndent === -1 || indent === state.depIndent) return startDependencyEntry(state, indent, trimmed);
	if (state.currentDepKey === void 0) return true;
	state.inDepUses = false;
	const entry = parseMappingLine(trimmed);
	return entry ? applyDependencyField(state, state.dependencies.get(state.currentDepKey), indent, entry) : true;
}
function isTransitivelyPinned(key, version, dependencies, visiting, validCache) {
	const cached = validCache.get(key);
	if (cached !== void 0) return cached;
	if (visiting.has(key)) return false;
	const dep = dependencies.get(key);
	const hostOk = !dep?.hasHostname || version !== "v0.0.2" && dep.hostname === "github.com";
	if (!dep?.commit || !isValidActionsCommitDigest(dep.commit) || !hostOk) {
		validCache.set(key, false);
		return false;
	}
	visiting.add(key);
	let ok = true;
	for (const child of dep.uses) if (!isTransitivelyPinned(child, version, dependencies, visiting, validCache)) {
		ok = false;
		break;
	}
	visiting.delete(key);
	validCache.set(key, ok);
	return ok;
}
function parseLockLines(yamlText) {
	const state = {
		version: void 0,
		section: "none",
		seenRootKeys: /* @__PURE__ */ new Set(),
		sawDocumentStart: false,
		workflowIndent: -1,
		currentWorkflow: void 0,
		depIndent: -1,
		currentDepKey: void 0,
		inDepUses: false,
		depUsesIndent: -1,
		workflowRefs: /* @__PURE__ */ new Map(),
		dependencies: /* @__PURE__ */ new Map()
	};
	const lines = yamlText.split(/\r?\n/u);
	for (let i = 0, { length } = lines; i < length; i += 1) {
		const line = lines[i];
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const indent = line.length - line.trimStart().length;
		if (indent === 0) {
			if (trimmed === "...") break;
			if (!handleRootLine(state, trimmed)) return;
		} else if (state.section === "workflows") {
			if (!handleWorkflowsLine(state, indent, trimmed)) return;
		} else if (state.section === "dependencies" && !handleDependenciesLine(state, indent, trimmed)) return;
	}
	return state;
}
function parseActionsLockPinnedRefs(yamlText) {
	const result = /* @__PURE__ */ new Map();
	const state = parseLockLines(yamlText);
	if (!state?.version || !SUPPORTED_VERSIONS.has(state.version)) return result;
	const validCache = /* @__PURE__ */ new Map();
	const visiting = /* @__PURE__ */ new Set();
	for (const [workflowPath, refs] of state.workflowRefs) {
		const pinned = /* @__PURE__ */ new Set();
		for (const key of refs) if (isTransitivelyPinned(key, state.version, state.dependencies, visiting, validCache)) pinned.add(key);
		result.set(workflowPath, pinned);
	}
	return result;
}

const DEFAULT_MAX_WORKFLOW_RUN_LINES = 3;
const USES_RE = /^\s*(?:-\s*)?uses\s*:\s*['"]?([^'"#\s]+)['"]?/u;
const FULL_SHA_RE = /^[a-f0-9]{40}$/u;
const PR_TARGET_RE = /\bpull_request_target\b/u;
const PR_HEAD_REF_RE = /github\.event\.pull_request\.head\.(?:sha|ref)/u;
const WRITE_ALL_PERMS_RE = /^\s*permissions\s*:\s*['"]?write-all['"]?\s*(?:#.*)?$/u;
const RUN_FIELD_RE = /^(\s*(?:-\s*)?)run\s*:\s*(.*)$/u;
const IF_FIELD_RE = /^(\s*(?:-\s*)?)if\s*:\s*(.*)$/u;
const SECRETS_EXPR_RE = /\bsecrets(?:\.[A-Za-z_][A-Za-z0-9_-]*|\s*\[)/u;
const UNTRUSTED_EXPR_RE = /\$\{\{\s*(?:github\.head_ref|github\.event\.(?:issue\.(?:title|body)|pull_request\.(?:title|body|head\.(?:ref|label))|comment\.body|review\.body|discussion\.(?:title|body)|head_commit\.message|commits\[[^\]]*\]\.message))\s*\}\}/u;
const WORKFLOW_CURL_PIPE_RE = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u;
const WORKFLOW_TLS_DISABLE_RE = /\bNODE_TLS_REJECT_UNAUTHORIZED\s*[:=]\s*['"]?0\b|\bcurl\b[^\n]*(?:\s-k(?:\s|$)|\s--insecure\b)/u;
const WORKFLOW_OBFUSCATED_PIPE_RE = /\bbase64\b[^\n|]*(?:-d|-D|--decode)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u;
const WORKFLOW_SSH_MITM_RE = /\bStrictHostKeyChecking\s*=\s*no\b/iu;
const WORKFLOW_PR_EVENT_RE = /\bpull_request(?:_target)?\b/u;
const WORKFLOW_SELF_HOSTED_RE = /^\s*runs-on\s*:[^\n]*\bself-hosted\b/iu;
const WORKFLOW_HTTP_DOWNLOAD_RE = /\b(?:curl|wget)\b[^\n]*http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu;
const SHA_LABEL_COMMENT_RE = /#\s*\S+/u;
const DOCKER_SHA256_RE = /@sha256:[a-f0-9]{64}$/u;
function checkActionUsesLine(relFile, line, lineNumber, lockedActionKeys) {
	const target = USES_RE.exec(line)?.[1];
	if (!target || target.startsWith("./")) return;
	if (target.startsWith("docker://")) {
		if (target.endsWith(":latest") || !DOCKER_SHA256_RE.test(target) && !target.includes(":")) return {
			file: relFile,
			line: lineNumber,
			rule: "unpinned-docker-image",
			message: `Docker action "${target}" uses an unpinned or :latest reference; pin a version tag or @sha256 digest.`
		};
		return;
	}
	const atIndex = target.lastIndexOf("@");
	const ref = atIndex >= 0 ? target.slice(atIndex + 1) : "";
	if (FULL_SHA_RE.test(ref)) {
		if (!SHA_LABEL_COMMENT_RE.test(line)) return {
			file: relFile,
			line: lineNumber,
			rule: "unlabelled-action-sha",
			message: `SHA-pinned action "${target}" must carry a trailing version/label comment (for example, "# v4").`
		};
		return;
	}
	const canonical = canonicalizeActionRef(target);
	if (canonical && lockedActionKeys?.has(canonical.key)) return;
	return {
		file: relFile,
		line: lineNumber,
		rule: "unpinned-action-ref",
		message: `Action "${target}" is not pinned to a 40-character commit SHA (or covered by actions.lock).`
	};
}
const BLOCK_SCALAR_RE = /^(?:&[\w-]+\s+)?[|>][+-]?\d*(?:\s*#.*)?$/u;
const ALLOW_RUN_RE = /#\s*code-is-law:\s*allow-run\b/u;
const SECRETS_IN_IF_MSG = "GitHub Actions forbids referencing secrets.* directly in if: expressions; pass secrets via env: in a prior step and gate on step outputs instead.";
function checkRunAndIfBlocks(relFile, lines, maxRunLines = 3, enforceThin = true) {
	const violations = [];
	let blockKind = "none";
	let blockIndent = -1;
	let runStartLine = 0;
	let runExecLines = 0;
	let runAllowed = false;
	const finishRunBlock = () => {
		if (blockKind === "run" && enforceThin && !runAllowed && runExecLines > maxRunLines) violations.push({
			file: relFile,
			line: runStartLine,
			rule: "thin-workflows",
			message: `Workflow run: block has ${runExecLines} executable lines (limit ${maxRunLines}); extract logic into a typed scripts/ci/*.mts CLI.`
		});
		blockKind = "none";
		blockIndent = -1;
		runStartLine = 0;
		runExecLines = 0;
		runAllowed = false;
	};
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const line = lines[index];
		const trimmed = line.trim();
		const indent = line.length - line.trimStart().length;
		if (blockKind !== "none") {
			if (trimmed.length > 0 && indent <= blockIndent) finishRunBlock();
			else {
				if (blockKind === "run") {
					if (trimmed.length > 0 && !trimmed.startsWith("#")) runExecLines += 1;
					if (UNTRUSTED_EXPR_RE.test(line)) violations.push({
						file: relFile,
						line: index + 1,
						rule: "workflow-template-injection",
						message: "Untrusted GitHub event expression interpolated directly in a run: block; pass it through env: instead."
					});
				} else if (blockKind === "if" && !trimmed.startsWith("#") && SECRETS_EXPR_RE.test(line)) violations.push({
					file: relFile,
					line: index + 1,
					rule: "workflow-secrets-in-if",
					message: SECRETS_IN_IF_MSG
				});
				continue;
			}
		}
		const runMatch = RUN_FIELD_RE.exec(line);
		if (runMatch) {
			const rest = runMatch[2].trim();
			if (BLOCK_SCALAR_RE.test(rest)) {
				blockKind = "run";
				blockIndent = runMatch[1].length;
				runStartLine = index + 1;
				runExecLines = 0;
				const prevLine = index > 0 ? lines[index - 1] : "";
				runAllowed = ALLOW_RUN_RE.test(rest) || ALLOW_RUN_RE.test(prevLine);
			} else if (UNTRUSTED_EXPR_RE.test(rest)) violations.push({
				file: relFile,
				line: index + 1,
				rule: "workflow-template-injection",
				message: "Untrusted GitHub event expression interpolated directly in run:; pass it through env: instead."
			});
			continue;
		}
		const ifMatch = IF_FIELD_RE.exec(line);
		if (!ifMatch) continue;
		const rest = ifMatch[2].trim();
		if (BLOCK_SCALAR_RE.test(rest)) {
			blockKind = "if";
			blockIndent = ifMatch[1].length;
		} else if (SECRETS_EXPR_RE.test(stripYamlComment(rest))) violations.push({
			file: relFile,
			line: index + 1,
			rule: "workflow-secrets-in-if",
			message: SECRETS_IN_IF_MSG
		});
	}
	finishRunBlock();
	return violations;
}
function checkWorkflowText(relFile, yamlText, lockedActionKeys) {
	const lines = yamlText.split("\n");
	const violations = [];
	let hasPermissions = false;
	let hasPrTarget = false;
	let hasPrEvent = false;
	let selfHostedLine = 0;
	let prHeadCheckoutLine = 0;
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const line = lines[index];
		if (/^permissions\s*:/u.test(line)) hasPermissions = true;
		if (WRITE_ALL_PERMS_RE.test(line)) violations.push({
			file: relFile,
			line: index + 1,
			rule: "broad-write-permissions",
			message: "Workflow grants \"permissions: write-all\"; declare explicit least-privilege permissions instead."
		});
		const isComment = line.trimStart().startsWith("#");
		if (!isComment && PR_TARGET_RE.test(line)) hasPrTarget = true;
		if (!isComment && WORKFLOW_PR_EVENT_RE.test(line)) hasPrEvent = true;
		if (!isComment && WORKFLOW_SELF_HOSTED_RE.test(line)) selfHostedLine = index + 1;
		if (!isComment && WORKFLOW_HTTP_DOWNLOAD_RE.test(line)) violations.push({
			file: relFile,
			line: index + 1,
			rule: "workflow-plaintext-http-download",
			message: "Downloading remote content over plaintext http:// with curl/wget in CI is forbidden; use https://."
		});
		if (!isComment && PR_HEAD_REF_RE.test(line)) prHeadCheckoutLine = index + 1;
		if (!isComment && WORKFLOW_CURL_PIPE_RE.test(line)) violations.push({
			file: relFile,
			line: index + 1,
			rule: "workflow-curl-pipe-shell",
			message: "Piping curl/wget directly into sh/bash in a GitHub Actions workflow is forbidden."
		});
		if (!isComment && WORKFLOW_TLS_DISABLE_RE.test(line)) violations.push({
			file: relFile,
			line: index + 1,
			rule: "workflow-tls-disabled",
			message: "Disabling TLS verification (`NODE_TLS_REJECT_UNAUTHORIZED=0` or `curl -k/--insecure`) in CI is forbidden."
		});
		if (!isComment && WORKFLOW_OBFUSCATED_PIPE_RE.test(line)) violations.push({
			file: relFile,
			line: index + 1,
			rule: "workflow-obfuscated-pipe",
			message: "Piping base64-decoded payload directly into sh/bash in CI is forbidden."
		});
		if (!isComment && WORKFLOW_SSH_MITM_RE.test(line)) violations.push({
			file: relFile,
			line: index + 1,
			rule: "workflow-ssh-mitm",
			message: "Disabling SSH host-key verification (`StrictHostKeyChecking=no`) in CI is forbidden."
		});
		const usesViolation = checkActionUsesLine(relFile, line, index + 1, lockedActionKeys);
		if (usesViolation) violations.push(usesViolation);
	}
	violations.push(...checkRunAndIfBlocks(relFile, lines));
	if (!hasPermissions) violations.push({
		file: relFile,
		line: 1,
		rule: "missing-permissions-block",
		message: "Workflow is missing a top-level permissions: block (declare least privilege explicitly)."
	});
	if (hasPrTarget && prHeadCheckoutLine > 0) violations.push({
		file: relFile,
		line: prHeadCheckoutLine,
		rule: "unsafe-pull-request-target-checkout",
		message: "Workflow combines pull_request_target with untrusted PR head ref checkout."
	});
	if (hasPrEvent && selfHostedLine > 0) violations.push({
		file: relFile,
		line: selfHostedLine,
		rule: "workflow-self-hosted-pr",
		message: "Running a self-hosted runner on untrusted pull_request/pull_request_target events risks persistent host compromise."
	});
	return violations;
}
function collectWorkflowFilesInDir(rootDir, workflowsRelDir, index) {
	const rawNormalizedDir = toPosix(workflowsRelDir).replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
	const normalizedDir = rawNormalizedDir === "." ? "" : rawNormalizedDir;
	if (index) return (index.dirChildren.get(normalizedDir) ?? []).filter((item) => item.base.endsWith(".yml") || item.base.endsWith(".yaml")).map((item) => item.rel).toSorted();
	const absDir = path.resolve(rootDir, workflowsRelDir);
	if (!existsSync(absDir)) return [];
	return readdirSync(absDir).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml")).toSorted().map((name) => normalizedDir ? `${normalizedDir}/${name}` : name);
}
function discoverPackageWorkflowDirs(rootDir) {
	const packagesDir = path.resolve(rootDir, "packages");
	if (!existsSync(packagesDir)) return [];
	const dirs = [];
	try {
		for (const entry of readdirSync(packagesDir, { withFileTypes: true }).toSorted((a, b) => a.name.localeCompare(b.name))) {
			if (!entry.isDirectory()) continue;
			const wfDir = path.join(packagesDir, entry.name, "github", "workflows");
			if (existsSync(wfDir)) dirs.push(`packages/${entry.name}/github/workflows`);
		}
	} catch {}
	return dirs;
}
function discoverTemplateWorkflowDirs(rootDir) {
	const templateRoot = path.resolve(rootDir, "template");
	if (!existsSync(templateRoot)) return [];
	const dirs = [];
	const stack = [{
		abs: templateRoot,
		rel: "template"
	}];
	while (stack.length > 0) {
		const cur = stack.pop();
		let entries;
		try {
			entries = readdirSync(cur.abs, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name === "node_modules") continue;
			const nextRel = `${cur.rel}/${entry.name}`;
			const nextAbs = path.join(cur.abs, entry.name);
			if (nextRel.endsWith("/.github/workflows")) dirs.push(nextRel);
			else stack.push({
				abs: nextAbs,
				rel: nextRel
			});
		}
	}
	return dirs.toSorted();
}
function checkShipAndTemplateWorkflowLongRuns(rootDir = REPO_ROOT, maxRunLines = 3) {
	const index = getActiveRepoFileIndex(rootDir);
	const targetDirs = [...discoverPackageWorkflowDirs(rootDir), ...discoverTemplateWorkflowDirs(rootDir)];
	const violations = [];
	let checkedWorkflows = 0;
	for (const dirRel of targetDirs) {
		const relFiles = collectWorkflowFilesInDir(rootDir, dirRel, index);
		checkedWorkflows += relFiles.length;
		for (const relFile of relFiles) {
			const hits = checkRunAndIfBlocks(relFile, readTextCached(rootDir, relFile).split("\n"), maxRunLines, true).filter((v) => v.rule === "thin-workflows");
			violations.push(...hits);
		}
	}
	return {
		ok: violations.length === 0,
		checkedWorkflows,
		violations
	};
}
function checkWorkflows(rootDir = REPO_ROOT, workflowsRelDir) {
	const index = getActiveRepoFileIndex(rootDir);
	const targetDirs = workflowsRelDir !== void 0 ? [workflowsRelDir] : [".github/workflows", ...discoverPackageWorkflowDirs(rootDir)];
	const violations = [];
	let checkedWorkflows = 0;
	for (const dirRel of targetDirs) {
		const rawNormalizedDir = toPosix(dirRel).replace(/^(?:\.\/)+/u, "").replace(/\/+$/u, "");
		const normalizedDir = rawNormalizedDir === "." ? "" : rawNormalizedDir;
		const relFiles = collectWorkflowFilesInDir(rootDir, dirRel, index);
		checkedWorkflows += relFiles.length;
		if (relFiles.length === 0) continue;
		const lockRel = normalizedDir ? `${normalizedDir}/actions.lock` : "actions.lock";
		const hasActionsLock = existsSync(path.resolve(rootDir, lockRel));
		const lockedByWorkflow = hasActionsLock ? parseActionsLockPinnedRefs(readTextCached(rootDir, lockRel)) : void 0;
		const cleanScope = hasActionsLock ? void 0 : openCleanBlobScope(rootDir, index, "workflows:4");
		for (const relFile of relFiles) {
			if (cleanScope?.isClean(relFile)) continue;
			const hits = checkWorkflowText(relFile, readTextCached(rootDir, relFile), lockedByWorkflow?.get(toPosix(relFile).replace(/^(?:\.\/)+/u, "")));
			if (hits.length === 0) cleanScope?.markClean(relFile);
			else violations.push(...hits);
		}
		cleanScope?.flush();
	}
	if (workflowsRelDir === void 0) for (const dirRel of discoverTemplateWorkflowDirs(rootDir)) {
		const relFiles = collectWorkflowFilesInDir(rootDir, dirRel, index);
		checkedWorkflows += relFiles.length;
		for (const relFile of relFiles) {
			const hits = checkRunAndIfBlocks(relFile, readTextCached(rootDir, relFile).split("\n"), 3, true).filter((v) => v.rule === "thin-workflows");
			violations.push(...hits);
		}
	}
	return {
		ok: violations.length === 0,
		checkedWorkflows,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/check-workflows.mts --json",
			...v
		}))
	};
}
function runCheckWorkflowsCli(args, rootDir = REPO_ROOT) {
	const summary = args.includes("--ship-and-template-runs") ? checkShipAndTemplateWorkflowLongRuns(rootDir) : checkWorkflows(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Workflows check passed (${summary.checkedWorkflows} workflow(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$4 = {
	describe: "Verify GitHub Actions workflows pin third-party actions to 40-char SHAs and declare least-privilege permissions",
	help: "Usage: node packages/check/codify/check-workflows.mts [--ship-and-template-runs] [--json]",
	intents: ["check workflows", "run security scan on workflows"],
	json: "native",
	mutates: false,
	replaces: ["actionlint", "zizmor"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckWorkflowsCli, meta$4);

const REMOVABLE_RE = /removable:\s*(\d{4}-\d{2}-\d{2})/u;
const ENTRY_LINE_RE = /^\s{2}-\s+['"]?([^'"#\n]+?)['"]?\s*(?:#.*)?$/u;
function parseSoakExcludes(yamlText) {
	const lines = yamlText.split("\n");
	const entries = [];
	let inBlock = false;
	let pendingRemovable;
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const line = lines[index];
		if (!inBlock) {
			if (/^minimumReleaseAgeExclude\s*:/u.test(line)) inBlock = true;
			continue;
		}
		if (line.length > 0 && !/^\s/u.test(line) && !line.startsWith("#")) break;
		const remMatch = REMOVABLE_RE.exec(line);
		if (remMatch?.[1]) {
			pendingRemovable = remMatch[1];
			continue;
		}
		const entryMatch = ENTRY_LINE_RE.exec(line);
		if (!entryMatch?.[1]) {
			if (line.trim() === "") pendingRemovable = void 0;
			continue;
		}
		const raw = entryMatch[1].trim();
		const atIndex = raw.lastIndexOf("@");
		if (atIndex <= 0) {
			pendingRemovable = void 0;
			continue;
		}
		const pkgName = raw.slice(0, atIndex);
		const versions = raw.slice(atIndex + 1).split("||").map((v) => v.trim()).filter(Boolean);
		entries.push({
			raw,
			pkgName,
			versions,
			line: index + 1,
			...pendingRemovable ? { removableDate: pendingRemovable } : {}
		});
		pendingRemovable = void 0;
	}
	return entries;
}
function extractLockfileSpecs(lockText) {
	const specs = /* @__PURE__ */ new Set();
	let start = 0;
	while (start < lockText.length) {
		let end = lockText.indexOf("\n", start);
		if (end === -1) end = lockText.length;
		const colon = lockText.indexOf(":", start);
		if (colon !== -1 && colon < end) {
			const at = lockText.indexOf("@", start);
			if (at !== -1 && at < colon) {
				let s = start;
				while (s < colon && (lockText.charCodeAt(s) === 32 || lockText.charCodeAt(s) === 9)) s += 1;
				let e = colon;
				if (e > s && (lockText.charCodeAt(s) === 39 || lockText.charCodeAt(s) === 34)) s += 1;
				if (e > s && (lockText.charCodeAt(e - 1) === 39 || lockText.charCodeAt(e - 1) === 34)) e -= 1;
				if (e > s) specs.add(lockText.slice(s, e));
			}
		}
		start = end + 1;
	}
	return specs;
}
function checkWorkspaceSoak(rootDir = REPO_ROOT, options = {}) {
	const workspacePath = path.resolve(rootDir, "pnpm-workspace.yaml");
	if (!existsSync(workspacePath)) return {
		ok: true,
		present: false,
		checkedEntries: 0,
		violations: []
	};
	const today = options.today ?? (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
	const entries = parseSoakExcludes(readTextCached(rootDir, "pnpm-workspace.yaml"));
	if (entries.length === 0) return {
		ok: true,
		present: true,
		checkedEntries: 0,
		violations: []
	};
	const lockPath = path.resolve(rootDir, "pnpm-lock.yaml");
	const lockSpecs = existsSync(lockPath) ? extractLockfileSpecs(readTextCached(rootDir, "pnpm-lock.yaml")) : void 0;
	const seenSpecs = /* @__PURE__ */ new Set();
	const violations = [];
	for (const entry of entries) {
		if (entry.removableDate && entry.removableDate < today) violations.push({
			rule: "expired-soak-exclude",
			line: entry.line,
			entry: entry.raw,
			message: `Soak exclusion "${entry.raw}" passed its removable date (${entry.removableDate} < ${today}).`
		});
		for (const version of entry.versions) {
			const spec = `${entry.pkgName}@${version}`;
			if (seenSpecs.has(spec)) violations.push({
				rule: "duplicate-soak-exclude",
				line: entry.line,
				entry: spec,
				message: `Duplicate minimumReleaseAgeExclude entry for "${spec}".`
			});
			seenSpecs.add(spec);
			if (lockSpecs && !version.includes("*") && !lockSpecs.has(spec)) violations.push({
				rule: "stale-soak-version",
				line: entry.line,
				entry: spec,
				message: `Excluded version "${spec}" is not present in pnpm-lock.yaml; prune stale exclusion.`
			});
		}
	}
	return {
		ok: violations.length === 0,
		present: true,
		checkedEntries: entries.length,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/check-workspace-soak.mts --prune",
			fix: {
				command: [
					"node",
					"packages/check/codify/check-workspace-soak.mts",
					"--prune"
				],
				safe: true
			},
			...v
		}))
	};
}
function formatExcludeLine(pkgName, versions) {
	const joined = `${pkgName}@${versions.join(" || ")}`;
	return pkgName.startsWith("@") ? `  - '${joined}'` : `  - ${joined}`;
}
function filterActiveVersions(pkgName, versions, seenSpecs, lockSpecs) {
	const kept = [];
	let removed = 0;
	for (const version of versions) {
		const spec = `${pkgName}@${version}`;
		const isDuplicate = seenSpecs.has(spec);
		const isStale = Boolean(lockSpecs) && !version.includes("*") && !lockSpecs.has(spec);
		if (isDuplicate || isStale) {
			removed += 1;
			continue;
		}
		seenSpecs.add(spec);
		kept.push(version);
	}
	return {
		kept,
		removed
	};
}
function flushPendingComment(out, state) {
	if (state.comment !== void 0) {
		out.push(state.comment);
		state.comment = void 0;
		state.removable = void 0;
	}
}
function pruneEntryLine(line, raw, atIndex, state) {
	if (state.pending.removable && state.pending.removable < state.today) {
		state.pending.comment = void 0;
		state.pending.removable = void 0;
		return 1;
	}
	const pkgName = raw.slice(0, atIndex);
	const versions = raw.slice(atIndex + 1).split("||").map((v) => v.trim()).filter(Boolean);
	const { kept, removed } = filterActiveVersions(pkgName, versions, state.seenSpecs, state.lockSpecs);
	if (kept.length === 0) {
		state.pending.comment = void 0;
		state.pending.removable = void 0;
		return removed;
	}
	flushPendingComment(state.out, state.pending);
	state.out.push(kept.length === versions.length ? line : formatExcludeLine(pkgName, kept));
	return removed;
}
function pruneSoakExcludes(yamlText, lockText, options = {}) {
	const state = {
		out: [],
		seenSpecs: /* @__PURE__ */ new Set(),
		pending: {},
		lockSpecs: lockText ? extractLockfileSpecs(lockText) : void 0,
		today: options.today ?? (/* @__PURE__ */ new Date()).toISOString().slice(0, 10)
	};
	let inBlock = false;
	let removedCount = 0;
	for (const line of yamlText.split("\n")) {
		if (!inBlock) {
			inBlock = /^minimumReleaseAgeExclude\s*:/u.test(line);
			state.out.push(line);
			continue;
		}
		if (line.length > 0 && !/^\s/u.test(line) && !line.startsWith("#")) {
			inBlock = false;
			flushPendingComment(state.out, state.pending);
			state.out.push(line);
			continue;
		}
		const remMatch = REMOVABLE_RE.exec(line);
		if (remMatch?.[1]) {
			state.pending.comment = line;
			state.pending.removable = remMatch[1];
			continue;
		}
		const raw = ENTRY_LINE_RE.exec(line)?.[1]?.trim();
		const atIndex = raw ? raw.lastIndexOf("@") : -1;
		if (!raw || atIndex <= 0) {
			flushPendingComment(state.out, state.pending);
			state.out.push(line);
			continue;
		}
		removedCount += pruneEntryLine(line, raw, atIndex, state);
	}
	const updatedYaml = state.out.join("\n");
	return {
		changed: updatedYaml !== yamlText,
		removedCount,
		updatedYaml
	};
}
function runCheckWorkspaceSoakCli(args, rootDir = REPO_ROOT) {
	const today = readFlagValue(args, "--today");
	if (args.includes("--prune")) {
		const workspacePath = path.resolve(rootDir, "pnpm-workspace.yaml");
		if (!existsSync(workspacePath)) return 0;
		const lockPath = path.resolve(rootDir, "pnpm-lock.yaml");
		const lockText = existsSync(lockPath) ? readFileSync(lockPath, "utf8") : "";
		const result = pruneSoakExcludes(readFileSync(workspacePath, "utf8"), lockText, today ? { today } : {});
		if (result.changed) writeFileSync(workspacePath, result.updatedYaml, "utf8");
		if (args.includes("--json")) console.log(JSON.stringify({
			ok: true,
			changed: result.changed,
			removedCount: result.removedCount
		}, null, 2));
		else console.log(`Pruned ${result.removedCount} expired/stale/duplicate soak exclusion(s).`);
		return 0;
	}
	const summary = checkWorkspaceSoak(rootDir, today ? { today } : {});
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Workspace soak exclusions check passed (${summary.checkedEntries} entry/entries verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] line ${v.line} (${v.entry}): ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$3 = {
	describe: "Verify pnpm-workspace.yaml minimumReleaseAgeExclude has no expired, duplicate, or stale lockfile entries",
	help: "Usage: node check-workspace-soak.mts [--today YYYY-MM-DD] [--prune] [--json]",
	json: "native",
	intents: ["check workspace soak"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckWorkspaceSoakCli, meta$3);

const CURL_PIPE_RE$2 = /\b(?:curl|wget)\b[^|\n]*\|\s*(?:ba|z|da)?sh\b/iu;
const DRONE_FILES = /* @__PURE__ */ new Set([
	".drone.yml",
	".drone.yaml",
	".woodpecker.yml",
	".woodpecker.yaml"
]);
const AIRFLOW_FILES = /* @__PURE__ */ new Set(["airflow.cfg", "airflow_local_settings.py"]);
const LOG_AGENT_FILES = /* @__PURE__ */ new Set([
	"vector.toml",
	"vector.yaml",
	"vector.yml",
	"fluent-bit.conf",
	"fluent-bit.yaml"
]);
const LOKI_TEMPO_FILES = /* @__PURE__ */ new Set([
	"loki.yaml",
	"loki-config.yaml",
	"loki-config.yml",
	"tempo.yaml",
	"tempo-config.yaml",
	"mimir.yaml"
]);
const NATS_FILES = /* @__PURE__ */ new Set(["nats-server.conf", "nats.conf"]);
const S3_FILES = /* @__PURE__ */ new Set([
	"minio.env",
	"minio.conf",
	"rclone.conf",
	".s3cfg",
	"s3cfg"
]);
const APACHE_FILES = /* @__PURE__ */ new Set([
	"httpd.conf",
	"apache2.conf",
	"vhost.conf",
	"vhosts.conf"
]);
const PROXY_CACHE_FILES = /* @__PURE__ */ new Set([
	"default.vcl",
	"varnish.vcl",
	"squid.conf"
]);
const CICD_OPS_RULE_PACKS = [
	defineLineChecker({
		id: "drone-woodpecker-ci",
		label: "Drone/Woodpecker CI config",
		target: {
			kind: "names",
			names: DRONE_FILES
		},
		rules: [
			{
				rule: "drone-privileged-step",
				re: /^\s*privileged\s*:\s*true\b/iu,
				message: "Avoid privileged: true in Drone/Woodpecker CI steps."
			},
			{
				rule: "drone-floating-image",
				re: /^\s*image\s*:\s*['"]?[^\s'"]+:latest\b/iu,
				message: "Pin Drone/Woodpecker step images to immutable tags or digests instead of :latest."
			},
			{
				rule: "drone-curl-pipe-shell",
				re: CURL_PIPE_RE$2,
				message: "Do not pipe curl/wget into a shell inside CI pipeline steps."
			},
			{
				rule: "drone-host-docker-sock",
				re: /\/var\/run\/docker\.sock\b/u,
				message: "Avoid mounting /var/run/docker.sock into Drone/Woodpecker CI containers."
			}
		]
	}),
	defineLineChecker({
		id: "jenkinsfile-config",
		label: "Jenkinsfile",
		target: {
			kind: "walk",
			match: (name) => name === "Jenkinsfile" || name.startsWith("Jenkinsfile.")
		},
		commentStyle: "slash",
		rules: [
			{
				rule: "jenkins-curl-pipe-shell",
				re: CURL_PIPE_RE$2,
				message: "Avoid piping curl/wget into a shell in Jenkinsfile stages."
			},
			{
				rule: "jenkins-hardcoded-credentials",
				re: /\b(?:password|secret|api_?token)\s*[:=]\s*['"](?!\$)[A-Za-z0-9._/+=-]{8,}['"]/iu,
				message: "Use Jenkins credentials(...) bindings instead of hardcoded secrets in Jenkinsfile."
			},
			{
				rule: "jenkins-insecure-curl",
				re: /\bcurl\b[^\n]*(?:\s-k\b|--insecure\b)/u,
				message: "Do not pass -k/--insecure to curl in Jenkinsfile steps."
			},
			{
				rule: "jenkins-world-writable-chmod",
				re: /\bchmod\s+(?:-R\s+)?0?777\b/u,
				message: "Avoid world-writable chmod 777 permissions in Jenkinsfile steps."
			}
		]
	}),
	defineLineChecker({
		id: "tekton-pipeline",
		label: "Tekton pipeline",
		target: {
			kind: "exts",
			exts: [".yml", ".yaml"],
			filter: (name) => /^(?:tekton|pipelinerun|taskrun).*\.ya?ml$/iu.test(name)
		},
		rules: [
			{
				rule: "tekton-privileged-container",
				re: /^\s*privileged\s*:\s*true\b/iu,
				message: "Avoid privileged: true in Tekton task securityContext."
			},
			{
				rule: "tekton-floating-image",
				re: /^\s*-?\s*image\s*:\s*['"]?[^\s'"]+:latest\b/iu,
				message: "Pin Tekton step images by digest or immutable tag instead of :latest."
			},
			{
				rule: "tekton-root-user",
				re: /^\s*(?:runAsUser\s*:\s*0\b|runAsNonRoot\s*:\s*false\b)/u,
				message: "Run Tekton task containers as non-root (runAsNonRoot: true)."
			}
		]
	}),
	defineLineChecker({
		id: "airflow-dag-config",
		label: "Apache Airflow config",
		target: {
			kind: "names",
			names: AIRFLOW_FILES
		},
		rules: [
			{
				rule: "airflow-expose-config",
				re: /^\s*expose_config\s*=\s*True\b/iu,
				message: "Set expose_config = False in airflow.cfg to avoid leaking secrets via UI/API."
			},
			{
				rule: "airflow-weak-auth",
				re: /^\s*(?:rbac\s*=\s*False|auth_backends\s*=\s*.*default_auth)\b/iu,
				message: "Enable RBAC and authenticated backends in airflow.cfg."
			},
			{
				rule: "airflow-hardcoded-fernet-key",
				re: /^\s*(?:fernet_key|secret_key)\s*=\s*(?!\$|\{)[A-Za-z0-9._/+=-]{16,}/iu,
				message: "Provide Airflow fernet_key/secret_key via environment variables or a secrets backend."
			},
			{
				rule: "airflow-plaintext-webserver",
				re: /^\s*base_url\s*=\s*http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for non-local Airflow webserver base_url."
			}
		]
	}),
	defineLineChecker({
		id: "vector-fluentbit-config",
		label: "Vector/Fluent Bit config",
		target: {
			kind: "names",
			names: LOG_AGENT_FILES
		},
		rules: [
			{
				rule: "log-agent-tls-disabled",
				re: /\b(?:verify_certificate\s*[:=]\s*false|verify_hostname\s*[:=]\s*false|tls\.verify\s+off)\b/iu,
				message: "Keep TLS certificate and hostname verification enabled in Vector/Fluent Bit."
			},
			{
				rule: "log-agent-plaintext-sink",
				re: /\b(?:endpoint|uri|url)\s*[:=]\s*['"]?http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for remote Vector/Fluent Bit log sink endpoints."
			},
			{
				rule: "log-agent-wildcard-bind",
				re: /\b(?:HTTP_Listen\s+0\.0\.0\.0|address\s*[:=]\s*['"]0\.0\.0\.0:\d+['"])/iu,
				message: "Bind Vector/Fluent Bit management APIs to loopback rather than 0.0.0.0."
			}
		]
	}),
	defineLineChecker({
		id: "loki-tempo-config",
		label: "Grafana Loki/Tempo/Mimir config",
		target: {
			kind: "names",
			names: LOKI_TEMPO_FILES
		},
		rules: [
			{
				rule: "grafana-stack-auth-disabled",
				re: /^\s*auth_enabled\s*:\s*false\b/iu,
				message: "Keep auth_enabled: true in multi-tenant Loki/Tempo/Mimir configs."
			},
			{
				rule: "grafana-stack-insecure-storage",
				re: /^\s*(?:insecure|insecure_skip_verify)\s*:\s*true\b/iu,
				message: "Keep TLS verification enabled for Loki/Tempo/Mimir storage and gRPC links."
			},
			{
				rule: "grafana-stack-inline-secret",
				re: /^\s*(?:secret_access_key|access_key_id)\s*:\s*['"]?(?!\$)[A-Za-z0-9._/+=-]{12,}/iu,
				message: "Inject object storage credentials via environment or workload identity instead of inline YAML."
			}
		]
	}),
	defineLineChecker({
		id: "nats-config",
		label: "NATS Server config",
		target: {
			kind: "names",
			names: NATS_FILES
		},
		rules: [
			{
				rule: "nats-no-tls-verify",
				re: /^\s*(?:verify\s*:\s*false|insecure\s*:\s*true)\b/iu,
				message: "Keep TLS client/peer verification enabled in nats-server.conf."
			},
			{
				rule: "nats-plaintext-password",
				re: /^\s*(?:password|token)\s*:\s*['"]?(?!\$)[A-Za-z0-9._/+=-]{8,}/iu,
				message: "Use bcrypt hashes or environment variables instead of plaintext NATS passwords/tokens."
			},
			{
				rule: "nats-monitor-wildcard",
				re: /^\s*http\s*:\s*['"]?0\.0\.0\.0:\d+/iu,
				message: "Bind NATS HTTP monitoring to 127.0.0.1 instead of 0.0.0.0."
			}
		]
	}),
	defineLineChecker({
		id: "minio-s3-config",
		label: "MinIO/S3 client config",
		target: {
			kind: "names",
			names: S3_FILES
		},
		rules: [
			{
				rule: "s3-hardcoded-root-creds",
				re: /^\s*(?:MINIO_ROOT_PASSWORD|secret_access_key|secret_key)\s*=\s*(?!\$|\{)[A-Za-z0-9._/+=-]{8,}/iu,
				message: "Do not hardcode MinIO/S3 root passwords or secret access keys in config files."
			},
			{
				rule: "s3-plaintext-endpoint",
				re: /^\s*(?:use_https\s*=\s*False|endpoint\s*=\s*http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\])))/iu,
				message: "Use HTTPS endpoints for MinIO/S3 connections."
			},
			{
				rule: "s3-skip-cert-check",
				re: /^\s*(?:check_ssl_certificate\s*=\s*False|no_check_certificate\s*=\s*true)\b/iu,
				message: "Keep SSL certificate verification enabled for S3/rclone configs."
			}
		]
	}),
	defineLineChecker({
		id: "apache-httpd-config",
		label: "Apache HTTPd config",
		target: {
			kind: "names",
			names: APACHE_FILES
		},
		rules: [
			{
				rule: "apache-weak-tls-protocol",
				re: /^\s*SSLProtocol\b[^\n]*(?:\s\+?(?:SSLv2|SSLv3|TLSv1(?:\.0|\.1)?)(?!\.\d)\b)/iu,
				message: "Disable legacy SSLv2/SSLv3/TLSv1.0/TLSv1.1 protocols in Apache SSLProtocol."
			},
			{
				rule: "apache-server-tokens-full",
				re: /^\s*(?:ServerTokens\s+(?:Full|OS)|ServerSignature\s+On)\b/iu,
				message: "Set ServerTokens Prod and ServerSignature Off in Apache config."
			},
			{
				rule: "apache-directory-indexes",
				re: /^\s*Options\b[^\n]*\s\+?Indexes\b/iu,
				message: "Disable directory listing (-Indexes) in Apache Options directives."
			},
			{
				rule: "apache-proxy-ssl-unverified",
				re: /^\s*(?:SSLProxyVerify\s+none|SSLProxyCheckPeer(?:CN|Name)\s+off)\b/iu,
				message: "Keep SSLProxyVerify and peer hostname checks enabled for Apache reverse proxies."
			}
		]
	}),
	defineLineChecker({
		id: "varnish-squid-config",
		label: "Varnish/Squid proxy config",
		target: {
			kind: "names",
			names: PROXY_CACHE_FILES
		},
		rules: [
			{
				rule: "squid-allow-all",
				re: /^\s*http_access\s+allow\s+all\b/iu,
				message: "Never configure Squid as an open proxy with \"http_access allow all\"."
			},
			{
				rule: "varnish-ssl-verify-off",
				re: /\bssl_verify_peer\s*=\s*false\b/iu,
				message: "Keep ssl_verify_peer enabled for Varnish TLS backends."
			},
			{
				rule: "squid-expose-version",
				re: /^\s*httpd_suppress_version_string\s+off\b/iu,
				message: "Enable httpd_suppress_version_string on in squid.conf."
			}
		]
	})
];

const HTTP_REMOTE_RE$3 = /\bhttp:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu;
const CURL_PIPE_RE$1 = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u;
const CLOUD_GATEWAY_RULE_PACKS = [
	defineLineChecker({
		id: "kong-gateway",
		label: "Kong Gateway config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set([
				"kong.yml",
				"kong.yaml",
				"kong.conf"
			])
		},
		rules: [{
			rule: "kong-public-admin-api",
			re: /^admin_listen\s*=\s*0\.0\.0\.0:/iu,
			message: "Bind Kong Admin API to 127.0.0.1 instead of 0.0.0.0."
		}, {
			rule: "kong-tls-verify-disabled",
			re: /\b(?:ssl_verify|lua_ssl_verify_depth)\s*[:=]\s*(?:false|off|0)\b/iu,
			message: "Keep upstream TLS verification enabled in Kong Gateway."
		}]
	}),
	defineLineChecker({
		id: "istio-mesh",
		label: "Istio mesh config",
		target: {
			kind: "walk",
			dirs: ["istio"],
			match: (name) => name.endsWith(".yml") || name.endsWith(".yaml")
		},
		rules: [{
			rule: "istio-mtls-weakened",
			re: /\b(?:mode|tlsMode)\s*:\s*(?:DISABLE|PERMISSIVE)\b/u,
			message: "Enforce STRICT mTLS in Istio PeerAuthentication/DestinationRule manifests."
		}]
	}),
	defineLineChecker({
		id: "cilium-network",
		label: "Cilium network config",
		target: {
			kind: "walk",
			dirs: ["cilium"],
			match: (name) => name.endsWith(".yml") || name.endsWith(".yaml")
		},
		rules: [{
			rule: "cilium-policy-enforcement-disabled",
			re: /\bpolicy[-_]?[Ee]nforcement\s*:\s*['"]?never['"]?\b/u,
			message: "Do not set Cilium policyEnforcement: never."
		}, {
			rule: "cilium-encryption-disabled",
			re: /\bencryptNode\s*:\s*false\b/u,
			message: "Keep Cilium node encryption enabled (encryptNode: true)."
		}]
	}),
	defineJsoncChecker({
		id: "aws-cdk-config",
		label: "AWS CDK config",
		target: {
			kind: "exact",
			paths: ["cdk.json"]
		},
		invalidRule: "invalid-cdk-json",
		rules: [{
			rule: "cdk-approval-never",
			check: (doc) => doc["requireApproval"] === "never" ? "Do not set requireApproval: \"never\" in cdk.json; review IAM/security diffs." : void 0
		}, {
			rule: "cdk-unsafe-app-command",
			check: (doc) => typeof doc["app"] === "string" && (CURL_PIPE_RE$1.test(doc["app"]) || /\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*0\b/u.test(doc["app"])) ? "Avoid curl|sh or TLS bypass in cdk.json \"app\" command." : void 0
		}]
	}),
	defineLineChecker({
		id: "gcp-cloudbuild",
		label: "GCP Cloud Build",
		target: {
			kind: "exact",
			paths: ["cloudbuild.yaml", "cloudbuild.yml"]
		},
		matchRawLine: true,
		rules: [
			{
				rule: "cloudbuild-latest-image",
				re: /^\s*(?:-\s*)?name\s*:\s*['"]?[^'"#\s]+:latest['"]?\s*(?:#.*)?$/u,
				message: "Pin Cloud Build step images to an explicit version tag or @sha256 digest."
			},
			{
				rule: "cloudbuild-curl-pipe-shell",
				re: CURL_PIPE_RE$1,
				message: "Avoid piping curl/wget into a shell in Cloud Build steps."
			},
			{
				rule: "cloudbuild-tls-disabled",
				re: /\b(?:NODE_TLS_REJECT_UNAUTHORIZED\s*[:=]\s*['"]?0\b|curl\b[^\n]*(?:\s-k(?:\s|$)|\s--insecure\b))/iu,
				message: "Do not disable TLS verification in Cloud Build."
			},
			{
				rule: "cloudbuild-ssh-mitm",
				re: /\bStrictHostKeyChecking\s*=\s*no\b/iu,
				message: "Do not disable SSH host key checking in Cloud Build."
			}
		]
	}),
	defineLineChecker({
		id: "gitpod-config",
		label: "Gitpod config",
		target: {
			kind: "exact",
			paths: [".gitpod.yml"]
		},
		rules: [
			{
				rule: "gitpod-latest-image",
				re: /^image\s*:\s*['"]?[^'"#\s]+:latest['"]?\s*$/u,
				message: "Pin .gitpod.yml image to an explicit version tag or digest."
			},
			{
				rule: "gitpod-public-port",
				re: /^visibility\s*:\s*public\b/iu,
				message: "Keep .gitpod.yml workspace ports private (visibility: private)."
			},
			{
				rule: "gitpod-curl-pipe-shell",
				re: CURL_PIPE_RE$1,
				message: "Avoid piping curl/wget into a shell in .gitpod.yml tasks."
			}
		]
	}),
	defineLineChecker({
		id: "render-railway",
		label: "Render/Railway config",
		target: {
			kind: "exact",
			paths: [
				"render.yaml",
				"railway.toml",
				"railway.json"
			]
		},
		rules: [
			{
				rule: "paas-plaintext-http",
				re: HTTP_REMOTE_RE$3,
				message: "Use https:// for remote URLs in Render/Railway config."
			},
			{
				rule: "paas-curl-pipe-shell",
				re: CURL_PIPE_RE$1,
				message: "Avoid piping curl/wget into a shell in Render/Railway build commands."
			},
			{
				rule: "paas-tls-disabled",
				re: /\bNODE_TLS_REJECT_UNAUTHORIZED\s*[:=]\s*['"]?0['"]?\b/u,
				message: "Do not set NODE_TLS_REJECT_UNAUTHORIZED=0 in Render/Railway config."
			}
		]
	}),
	defineLineChecker({
		id: "skaffold-tilt",
		label: "Skaffold/Tilt config",
		target: {
			kind: "exact",
			paths: [
				"skaffold.yaml",
				"skaffold.yml",
				"Tiltfile"
			]
		},
		rules: [
			{
				rule: "skaffold-insecure-registry",
				re: /^insecureRegistries\s*:/u,
				message: "Avoid insecureRegistries in Skaffold; use TLS-verified container registries."
			},
			{
				rule: "tilt-wildcard-k8s-context",
				re: /\ballow_k8s_contexts\s*\(\s*['"]\*['"]\s*\)/u,
				message: "Restrict allow_k8s_contexts(...) in Tiltfile to explicit dev contexts."
			},
			{
				rule: "skaffold-tilt-curl-pipe-shell",
				re: CURL_PIPE_RE$1,
				message: "Avoid piping curl/wget into a shell in Skaffold/Tiltfile."
			}
		]
	}),
	defineLineChecker({
		id: "crossplane-config",
		label: "Crossplane manifest",
		target: {
			kind: "walk",
			dirs: ["crossplane"],
			match: (name) => name.endsWith(".yml") || name.endsWith(".yaml")
		},
		rules: [
			{
				rule: "crossplane-tls-skip-verify",
				re: /\binsecureSkipVerify\s*:\s*true\b/u,
				message: "Do not set insecureSkipVerify: true in Crossplane manifests."
			},
			{
				rule: "crossplane-publicly-accessible",
				re: /\bpubliclyAccessible\s*:\s*true\b/u,
				message: "Keep Crossplane managed databases private (publiclyAccessible: false)."
			},
			{
				rule: "crossplane-plaintext-http",
				re: HTTP_REMOTE_RE$3,
				message: "Use https:// for remote endpoints in Crossplane manifests."
			}
		]
	}),
	defineLineChecker({
		id: "opa-rego-policy",
		label: "OPA Rego policy",
		target: {
			kind: "exts",
			exts: [".rego"]
		},
		rules: [
			{
				rule: "rego-fail-open-default-allow",
				re: /^default\s+allow\s*:?=\s*true\b/u,
				message: "OPA/Rego policies must fail closed (default allow := false)."
			},
			{
				rule: "rego-tls-skip-verify",
				re: /"tls_insecure_skip_verify"\s*:\s*true\b/u,
				message: "Do not set tls_insecure_skip_verify: true in Rego http.send calls."
			},
			{
				rule: "rego-plaintext-http",
				re: HTTP_REMOTE_RE$3,
				message: "Use https:// in Rego http.send requests."
			}
		]
	})
];

const CASSANDRA_FILES = /* @__PURE__ */ new Set(["cassandra.yaml", "scylla.yaml"]);
const MEMCACHED_VALKEY_FILES = /* @__PURE__ */ new Set([
	"memcached.conf",
	"valkey.conf",
	"dragonfly.conf"
]);
const OPENSEARCH_SOLR_FILES = /* @__PURE__ */ new Set([
	"opensearch.yml",
	"opensearch_dashboards.yml",
	"solr.in.sh",
	"solr.xml"
]);
const SPARK_FLINK_FILES = /* @__PURE__ */ new Set(["spark-defaults.conf", "flink-conf.yaml"]);
const MLFLOW_RAY_FILES = /* @__PURE__ */ new Set([
	"mlflow.yaml",
	"mlflow.env",
	"ray-cluster.yaml",
	"ray.yaml"
]);
const VECTORDB_FILES = /* @__PURE__ */ new Set([
	"qdrant.yaml",
	"milvus.yaml",
	"weaviate.yaml",
	"chroma.yaml"
]);
const BI_FILES = /* @__PURE__ */ new Set([
	"superset_config.py",
	"metabase.env",
	"redash.env"
]);
const KAFKA_CONNECT_FILES = /* @__PURE__ */ new Set([
	"connect-distributed.properties",
	"connect-standalone.properties",
	"debezium.properties"
]);
const SQL_PROXY_FILES = /* @__PURE__ */ new Set([
	"pgbouncer.ini",
	"proxysql.cnf",
	"odyssey.conf"
]);
const DATA_ML_RULE_PACKS = [
	defineLineChecker({
		id: "cassandra-scylla-config",
		label: "Cassandra/ScyllaDB config",
		target: {
			kind: "names",
			names: CASSANDRA_FILES
		},
		rules: [
			{
				rule: "cassandra-allow-all-authenticator",
				re: /^\s*authenticator\s*:\s*AllowAllAuthenticator\b/u,
				message: "Replace AllowAllAuthenticator with PasswordAuthenticator in Cassandra/ScyllaDB."
			},
			{
				rule: "cassandra-allow-all-authorizer",
				re: /^\s*authorizer\s*:\s*AllowAllAuthorizer\b/u,
				message: "Replace AllowAllAuthorizer with CassandraAuthorizer for role-based access control."
			},
			{
				rule: "cassandra-internode-encryption-none",
				re: /^\s*internode_encryption\s*:\s*none\b/iu,
				message: "Enable internode_encryption (all/dc/rack) in Cassandra/ScyllaDB."
			},
			{
				rule: "cassandra-public-listen",
				re: /^\s*(?:rpc_address|listen_address)\s*:\s*0\.0\.0\.0\b/u,
				message: "Bind Cassandra/ScyllaDB rpc_address/listen_address to private interfaces instead of 0.0.0.0."
			}
		]
	}),
	defineLineChecker({
		id: "neo4j-config",
		label: "Neo4j config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["neo4j.conf"])
		},
		rules: [
			{
				rule: "neo4j-auth-disabled",
				re: /^\s*(?:dbms|server)\.security\.auth_enabled\s*=\s*false\b/iu,
				message: "Keep Neo4j authentication enabled (auth_enabled=true)."
			},
			{
				rule: "neo4j-unrestricted-procedures",
				re: /^\s*dbms\.security\.procedures\.unrestricted\s*=\s*\*\s*$/u,
				message: "Avoid unrestricted=\"*\" for Neo4j procedures; allowlist specific packages only."
			},
			{
				rule: "neo4j-bolt-tls-disabled",
				re: /^\s*(?:server\.bolt|dbms\.connector\.bolt)\.tls_level\s*=\s*DISABLED\b/iu,
				message: "Require TLS for Neo4j Bolt connections instead of DISABLED."
			},
			{
				rule: "neo4j-http-enabled",
				re: /^\s*(?:server\.http|dbms\.connector\.http)\.enabled\s*=\s*true\b/iu,
				message: "Disable plaintext Neo4j HTTP connector in favor of HTTPS."
			}
		]
	}),
	defineLineChecker({
		id: "memcached-valkey-config",
		label: "Memcached/Valkey/Dragonfly config",
		target: {
			kind: "names",
			names: MEMCACHED_VALKEY_FILES
		},
		rules: [
			{
				rule: "memcached-public-listen",
				re: /^\s*-l\s+(?:0\.0\.0\.0|::)\b/u,
				message: "Bind Memcached to 127.0.0.1 or a private interface instead of 0.0.0.0/::."
			},
			{
				rule: "memcached-udp-enabled",
				re: /^\s*-U\s+(?!0\b)\d+\b/u,
				message: "Disable Memcached UDP (-U 0) to prevent amplification attacks."
			},
			{
				rule: "valkey-protected-mode-off",
				re: /^\s*(?:protected-mode\s+no|bind\s+(?:0\.0\.0\.0|::))\b/iu,
				message: "Keep protected-mode yes and private binds in Valkey/Dragonfly config."
			}
		]
	}),
	defineLineChecker({
		id: "opensearch-solr-config",
		label: "OpenSearch/Solr config",
		target: {
			kind: "names",
			names: OPENSEARCH_SOLR_FILES
		},
		rules: [
			{
				rule: "opensearch-security-disabled",
				re: /^\s*plugins\.security\.disabled\s*:\s*true\b/iu,
				message: "Keep OpenSearch security plugin enabled in opensearch.yml."
			},
			{
				rule: "opensearch-ssl-verification-off",
				re: /\b(?:ssl\.verification_mode|ssl\.verificationMode)\s*:\s*none\b/iu,
				message: "Enable full certificate verification for OpenSearch TLS."
			},
			{
				rule: "opensearch-public-bind",
				re: /^\s*network\.host\s*:\s*['"]?0\.0\.0\.0['"]?\b/u,
				message: "Avoid binding OpenSearch directly to 0.0.0.0."
			},
			{
				rule: "solr-ssl-disabled",
				re: /^\s*SOLR_SSL_ENABLED\s*=\s*false\b/iu,
				message: "Keep SOLR_SSL_ENABLED=true in solr.in.sh."
			}
		]
	}),
	defineLineChecker({
		id: "spark-flink-config",
		label: "Apache Spark/Flink config",
		target: {
			kind: "names",
			names: SPARK_FLINK_FILES
		},
		rules: [
			{
				rule: "spark-auth-disabled",
				re: /^\s*spark\.(?:authenticate|acls\.enable)\s+false\b/iu,
				message: "Keep spark.authenticate and spark.acls.enable enabled in spark-defaults.conf."
			},
			{
				rule: "spark-ssl-disabled",
				re: /^\s*spark\.(?:ssl\.enabled|network\.crypto\.enabled)\s+false\b/iu,
				message: "Enable TLS/network encryption for Spark cluster communication."
			},
			{
				rule: "flink-ssl-disabled",
				re: /^\s*security\.ssl\.(?:internal|rest)\.enabled\s*:\s*false\b/iu,
				message: "Keep Flink internal and REST SSL enabled in flink-conf.yaml."
			},
			{
				rule: "flink-public-rest-bind",
				re: /^\s*rest\.bind-address\s*:\s*0\.0\.0\.0\b/u,
				message: "Avoid exposing Flink REST API on 0.0.0.0 without network isolation."
			}
		]
	}),
	defineLineChecker({
		id: "mlflow-ray-config",
		label: "MLflow/Ray config",
		target: {
			kind: "names",
			names: MLFLOW_RAY_FILES
		},
		rules: [
			{
				rule: "mlflow-insecure-tls",
				re: /\b(?:MLFLOW_TRACKING_INSECURE_TLS\s*=\s*true|insecure_tls\s*:\s*true)\b/iu,
				message: "Keep TLS verification enabled for MLflow tracking servers."
			},
			{
				rule: "ray-dashboard-public",
				re: /\bdashboard-host\s*[:=]\s*['"]?0\.0\.0\.0\b/iu,
				message: "Bind Ray dashboard to 127.0.0.1 instead of 0.0.0.0 to prevent unauthenticated job execution."
			},
			{
				rule: "ml-plaintext-tracking-uri",
				re: /\b(?:MLFLOW_TRACKING_URI|tracking_uri)\s*[:=]\s*['"]?http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for remote MLflow tracking URIs."
			}
		]
	}),
	defineLineChecker({
		id: "vectordb-config",
		label: "Vector DB config",
		target: {
			kind: "names",
			names: VECTORDB_FILES
		},
		rules: [
			{
				rule: "vectordb-tls-disabled",
				re: /^\s*(?:enable_tls|tls)\s*:\s*false\b/iu,
				message: "Keep TLS enabled in vector database server configs."
			},
			{
				rule: "vectordb-anonymous-access",
				re: /\b(?:AUTHENTICATION_ANONYMOUS_ACCESS_ENABLED\s*[:=]\s*['"]?true|authorizationEnabled\s*:\s*false)\b/iu,
				message: "Disable anonymous access and keep authorization enabled on vector databases."
			},
			{
				rule: "vectordb-hardcoded-api-key",
				re: /^\s*api_key\s*:\s*['"]?(?!\$)[A-Za-z0-9._/+=-]{12,}/iu,
				message: "Inject vector database api_key via environment/secret manager instead of YAML."
			}
		]
	}),
	defineLineChecker({
		id: "bi-analytics-config",
		label: "Superset/Metabase/Redash config",
		target: {
			kind: "names",
			names: BI_FILES
		},
		rules: [
			{
				rule: "bi-hardcoded-secret-key",
				re: /^\s*(?:SECRET_KEY|MB_ENCRYPTION_SECRET_KEY|REDASH_COOKIE_SECRET)\s*=\s*['"]?(?!\$|os\.)[A-Za-z0-9._/+=-]{8,}/u,
				message: "Load BI secret/encryption keys from environment variables instead of hardcoding."
			},
			{
				rule: "bi-csrf-or-talisman-disabled",
				re: /^\s*(?:WTF_CSRF_ENABLED|TALISMAN_ENABLED)\s*=\s*False\b/u,
				message: "Keep CSRF protection and Talisman security headers enabled in Superset."
			},
			{
				rule: "bi-public-role-admin",
				re: /^\s*(?:PUBLIC_ROLE_LIKE|AUTH_ROLE_PUBLIC)\s*=\s*['"]Admin['"]/u,
				message: "Never grant Admin privileges to the unauthenticated public role."
			}
		]
	}),
	defineLineChecker({
		id: "kafka-connect-debezium",
		label: "Kafka Connect / Debezium config",
		target: {
			kind: "names",
			names: KAFKA_CONNECT_FILES
		},
		rules: [
			{
				rule: "kafka-connect-plaintext-protocol",
				re: /^\s*security\.protocol\s*=\s*PLAINTEXT\b/iu,
				message: "Use SSL or SASL_SSL instead of PLAINTEXT in Kafka Connect."
			},
			{
				rule: "kafka-connect-hardcoded-password",
				re: /^\s*(?:database\.password|ssl\.keystore\.password)\s*=\s*(?!\$|\{)\S+/iu,
				message: "Use Kafka Connect config providers (${...}) instead of inline passwords."
			},
			{
				rule: "kafka-connect-ssl-endpoint-disabled",
				re: /^\s*ssl\.endpoint\.identification\.algorithm\s*=\s*$/u,
				message: "Keep ssl.endpoint.identification.algorithm=https to verify Kafka broker hostnames."
			}
		]
	}),
	defineLineChecker({
		id: "pgbouncer-proxysql-config",
		label: "PgBouncer/ProxySQL config",
		target: {
			kind: "names",
			names: SQL_PROXY_FILES
		},
		commentStyle: "hash-semi",
		rules: [
			{
				rule: "pgbouncer-trust-auth",
				re: /^\s*auth_type\s*=\s*(?:trust|any)\b/iu,
				message: "Use scram-sha-256 instead of trust/any auth_type in pgbouncer.ini."
			},
			{
				rule: "pgbouncer-ssl-disabled",
				re: /^\s*(?:client|server)_tls_sslmode\s*=\s*disable\b/iu,
				message: "Require TLS for PgBouncer client and server connections."
			},
			{
				rule: "pgbouncer-wildcard-listen",
				re: /^\s*listen_addr\s*=\s*(?:\*|0\.0\.0\.0)(?:\s|$)/u,
				message: "Bind PgBouncer listen_addr to specific private addresses instead of */0.0.0.0."
			},
			{
				rule: "proxysql-default-admin-creds",
				re: /\badmin_credentials\s*=\s*['"]admin:admin['"]/u,
				message: "Change default ProxySQL admin:admin credentials."
			}
		]
	})
];

const DATA_INFRA_RULE_PACKS = [
	defineLineChecker({
		id: "mongodb-config",
		label: "MongoDB config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["mongod.conf"])
		},
		rules: [
			{
				rule: "mongo-auth-disabled",
				re: /\bauthorization\s*:\s*disabled\b/iu,
				message: "Keep security.authorization: enabled in mongod.conf."
			},
			{
				rule: "mongo-public-bind",
				re: /\bbindIp\s*:\s*['"]?(?:0\.0\.0\.0|::)['"]?\b/u,
				message: "Avoid binding MongoDB publicly to 0.0.0.0 or ::."
			},
			{
				rule: "mongo-tls-disabled",
				re: /\bmode\s*:\s*disabled\b/iu,
				message: "Do not disable TLS mode in mongod.conf."
			}
		]
	}),
	defineLineChecker({
		id: "mysql-config",
		label: "MySQL config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["my.cnf", "mysqld.cnf"])
		},
		rules: [
			{
				rule: "mysql-skip-grant-tables",
				re: /^skip-grant-tables\b/iu,
				message: "Never commit skip-grant-tables in MySQL config."
			},
			{
				rule: "mysql-public-bind",
				re: /^bind-address\s*=\s*(?:0\.0\.0\.0|::)\b/iu,
				message: "Avoid binding MySQL publicly to 0.0.0.0 or ::."
			},
			{
				rule: "mysql-insecure-transport",
				re: /^require_secure_transport\s*=\s*(?:OFF|0|false)\b/iu,
				message: "Keep require_secure_transport = ON in MySQL config."
			},
			{
				rule: "mysql-local-infile",
				re: /^local[_-]infile\s*=\s*(?:ON|1|true)\b/iu,
				message: "Disable local_infile in MySQL config to prevent client file-read attacks."
			}
		]
	}),
	defineLineChecker({
		id: "kafka-config",
		label: "Kafka config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["server.properties", "kafka.properties"])
		},
		rules: [
			{
				rule: "kafka-allow-everyone",
				re: /^allow\.everyone\.if\.no\.acl\.found\s*=\s*true\b/iu,
				message: "Set allow.everyone.if.no.acl.found=false in Kafka broker config."
			},
			{
				rule: "kafka-plaintext-public-listener",
				re: /\bPLAINTEXT:\/\/0\.0\.0\.0:/u,
				message: "Avoid exposing PLAINTEXT Kafka listeners on 0.0.0.0."
			},
			{
				rule: "kafka-ssl-hostname-disabled",
				re: /^ssl\.endpoint\.identification\.algorithm\s*=\s*$/u,
				message: "Keep ssl.endpoint.identification.algorithm=https in Kafka config."
			}
		]
	}),
	defineLineChecker({
		id: "rabbitmq-config",
		label: "RabbitMQ config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["rabbitmq.conf"])
		},
		rules: [
			{
				rule: "rabbitmq-remote-guest",
				re: /^loopback_users\.guest\s*=\s*false\b/iu,
				message: "Do not allow remote RabbitMQ guest logins (loopback_users.guest = false)."
			},
			{
				rule: "rabbitmq-tls-verify-none",
				re: /^ssl_options\.verify\s*=\s*verify_none\b/iu,
				message: "Require peer certificate verification (ssl_options.verify = verify_peer) in RabbitMQ."
			},
			{
				rule: "rabbitmq-default-guest-pass",
				re: /^default_pass\s*=\s*guest\b/iu,
				message: "Do not use default_pass = guest in rabbitmq.conf."
			}
		]
	}),
	defineLineChecker({
		id: "elasticsearch-config",
		label: "Elasticsearch/OpenSearch config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["elasticsearch.yml", "opensearch.yml"])
		},
		rules: [
			{
				rule: "es-security-disabled",
				re: /^(?:xpack\.security\.enabled\s*:\s*false|plugins\.security\.disabled\s*:\s*true)\b/iu,
				message: "Keep Elasticsearch/OpenSearch security enabled."
			},
			{
				rule: "es-wildcard-cors",
				re: /^http\.cors\.allow-origin\s*:\s*['"]?\*['"]?\s*$/iu,
				message: "Avoid wildcard http.cors.allow-origin: \"*\" in Elasticsearch/OpenSearch."
			},
			{
				rule: "es-public-network-host",
				re: /^network\.host\s*:\s*['"]?0\.0\.0\.0['"]?\s*$/u,
				message: "Avoid binding Elasticsearch/OpenSearch network.host to 0.0.0.0 without explicit firewalling."
			}
		]
	}),
	defineLineChecker({
		id: "clickhouse-config",
		label: "ClickHouse config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["clickhouse-server.xml", "clickhouse-users.xml"])
		},
		commentStyle: "xml",
		rules: [{
			rule: "clickhouse-empty-password",
			re: /<password>\s*<\/password>/iu,
			message: "Never configure empty <password></password> entries in ClickHouse."
		}, {
			rule: "clickhouse-tls-verify-none",
			re: /<verificationMode>\s*none\s*<\/verificationMode>/iu,
			message: "Require strict TLS <verificationMode> in ClickHouse."
		}]
	}),
	defineLineChecker({
		id: "grafana-config",
		label: "Grafana config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["grafana.ini"])
		},
		rules: [
			{
				rule: "grafana-cookie-insecure",
				re: /^cookie_secure\s*=\s*false\b/iu,
				message: "Keep cookie_secure = true in grafana.ini."
			},
			{
				rule: "grafana-html-sanitize-disabled",
				re: /^disable_sanitize_html\s*=\s*true\b/iu,
				message: "Keep HTML sanitization enabled (disable_sanitize_html = false) in Grafana."
			},
			{
				rule: "grafana-anonymous-admin",
				re: /^org_role\s*=\s*Admin\b/iu,
				message: "Never grant Admin role to anonymous/default Grafana users."
			}
		]
	}),
	defineLineChecker({
		id: "vault-config",
		label: "HashiCorp Vault config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["vault.hcl", "vault-server.hcl"])
		},
		rules: [
			{
				rule: "vault-tls-disabled",
				re: /\btls_disable\s*=\s*(?:true|1|['"]true['"])\b/iu,
				message: "Keep TLS enabled in HashiCorp Vault listener config."
			},
			{
				rule: "vault-mlock-disabled",
				re: /\bdisable_mlock\s*=\s*true\b/iu,
				message: "Keep mlock enabled (disable_mlock = false) in Vault."
			},
			{
				rule: "vault-raw-storage-enabled",
				re: /\braw_storage_endpoint\s*=\s*true\b/iu,
				message: "Do not enable raw_storage_endpoint in Vault."
			}
		]
	}),
	defineLineChecker({
		id: "consul-nomad-config",
		label: "Consul/Nomad config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["consul.hcl", "nomad.hcl"])
		},
		rules: [
			{
				rule: "consul-tls-verify-disabled",
				re: /\bverify_(?:incoming|outgoing)\s*=\s*false\b/iu,
				message: "Keep verify_incoming and verify_outgoing enabled in Consul/Nomad."
			},
			{
				rule: "consul-acl-default-allow",
				re: /\bdefault_policy\s*=\s*['"]allow['"]/iu,
				message: "Set ACL default_policy = \"deny\" in Consul/Nomad."
			},
			{
				rule: "consul-script-checks-enabled",
				re: /\benable_script_checks\s*=\s*true\b/iu,
				message: "Avoid enable_script_checks = true; use enable_local_script_checks if required."
			}
		]
	}),
	defineLineChecker({
		id: "etcd-config",
		label: "etcd config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["etcd.conf.yml", "etcd.yaml"])
		},
		rules: [
			{
				rule: "etcd-auto-tls",
				re: /^auto-tls\s*:\s*true\b/iu,
				message: "Use provisioned CA certificates instead of self-signed auto-tls in etcd."
			},
			{
				rule: "etcd-client-cert-auth-disabled",
				re: /^(?:peer-)?client-cert-auth\s*:\s*false\b/iu,
				message: "Keep client-cert-auth and peer-client-cert-auth enabled in etcd."
			},
			{
				rule: "etcd-plaintext-public-url",
				re: /\bhttp:\/\/0\.0\.0\.0:/u,
				message: "Use https:// for public etcd listen URLs."
			}
		]
	})
];

const CERT_MANAGER_FILES = /* @__PURE__ */ new Set([
	"cluster-issuer.yaml",
	"clusterissuer.yaml",
	"issuer.yaml",
	"certificate.yaml"
]);
const FALCO_FILES = /* @__PURE__ */ new Set([
	"falco.yaml",
	"falco_rules.yaml",
	"falco_rules.local.yaml"
]);
const SCANNER_FILES = /* @__PURE__ */ new Set([
	"trivy.yaml",
	"trivy.yml",
	".trivyignore",
	".grype.yaml",
	"grype.yaml"
]);
const SECRET_SCANNER_FILES = /* @__PURE__ */ new Set([
	".gitleaks.toml",
	"gitleaks.toml",
	".trufflehog.yaml",
	"trufflehog.yaml"
]);
const OIDC_FILES = /* @__PURE__ */ new Set([
	"oauth2-proxy.cfg",
	"oidc.yaml",
	"oidc.json",
	"tenant.yaml",
	"tenant.json"
]);
const APOLLO_MESH_FILES = /* @__PURE__ */ new Set([
	"router.yaml",
	"supergraph.yaml",
	"apollo.config.js",
	"apollo.config.cjs",
	"apollo.config.mjs",
	".meshrc.yaml",
	".meshrc.yml"
]);
const WORKER_FILES = /* @__PURE__ */ new Set([
	"celeryconfig.py",
	"temporal.yaml",
	"temporal-config.yaml"
]);
const NIX_CONF_FILES = /* @__PURE__ */ new Set(["nix.conf", "devenv.yaml"]);
const BOUNDARY_WAYPOINT_FILES = /* @__PURE__ */ new Set(["boundary.hcl", "waypoint.hcl"]);
const ECOSYSTEM_RULE_PACKS = [
	defineLineChecker({
		id: "cert-manager-config",
		label: "cert-manager config",
		target: {
			kind: "names",
			names: CERT_MANAGER_FILES
		},
		rules: [
			{
				rule: "certmanager-deprecated-acme-v01",
				re: /acme-v01\.api\.letsencrypt\.org/iu,
				message: "Replace retired ACME v01 Let\u2019s Encrypt endpoint with ACME v02."
			},
			{
				rule: "certmanager-insecure-skip-verify",
				re: /^\s*skipTLSVerify\s*:\s*true\b/iu,
				message: "Do not set skipTLSVerify: true in cert-manager issuers."
			},
			{
				rule: "certmanager-weak-key-size",
				re: /^\s*size\s*:\s*(?:512|1024)\b/u,
				message: "Use RSA >= 2048 bits (or ECDSA) for cert-manager privateKey.size."
			},
			{
				rule: "certmanager-plaintext-server",
				re: /^\s*server\s*:\s*['"]?http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for cert-manager ACME/Vault issuer server URLs."
			}
		]
	}),
	defineLineChecker({
		id: "kyverno-policy",
		label: "Kyverno policy",
		target: {
			kind: "exts",
			exts: [".yml", ".yaml"],
			filter: (name) => /^(?:kyverno|clusterpolicy).*\.ya?ml$/iu.test(name)
		},
		rules: [
			{
				rule: "kyverno-failure-policy-ignore",
				re: /^\s*failurePolicy\s*:\s*Ignore\b/iu,
				message: "Avoid failurePolicy: Ignore in Kyverno admission policies; fail closed."
			},
			{
				rule: "kyverno-verify-images-disabled",
				re: /^\s*(?:verifyDigest|mutateDigest|required)\s*:\s*false\b/iu,
				message: "Keep image digest verification and enforcement enabled in Kyverno verifyImages rules."
			},
			{
				rule: "kyverno-background-disabled",
				re: /^\s*background\s*:\s*false\b/iu,
				message: "Keep background: true on Kyverno policies so existing cluster resources are audited."
			}
		]
	}),
	defineLineChecker({
		id: "falco-security-config",
		label: "Falco runtime security config",
		target: {
			kind: "names",
			names: FALCO_FILES
		},
		rules: [
			{
				rule: "falco-rule-disabled",
				re: /^\s*enabled\s*:\s*false\b/iu,
				message: "Avoid globally disabling Falco runtime security rules; scope exceptions narrowly instead."
			},
			{
				rule: "falco-plaintext-webhook",
				re: /^\s*url\s*:\s*['"]?http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for remote Falco alert webhook URLs."
			},
			{
				rule: "falco-insecure-tls",
				re: /^\s*(?:insecure|insecure_skip_verify)\s*:\s*true\b/iu,
				message: "Keep TLS verification enabled for Falco outputs and gRPC channels."
			}
		]
	}),
	defineLineChecker({
		id: "trivy-grype-config",
		label: "Trivy/Grype scanner config",
		target: {
			kind: "names",
			names: SCANNER_FILES
		},
		rules: [
			{
				rule: "scanner-zero-exit-code",
				re: /^\s*exit-code\s*:\s*0\b/u,
				message: "Set a non-zero exit-code in Trivy/Grype so critical vulnerabilities fail CI."
			},
			{
				rule: "scanner-skip-db-update",
				re: /^\s*(?:skip-db-update|skip-java-db-update|offline-scan)\s*:\s*true\b/iu,
				message: "Keep vulnerability database updates enabled in Trivy/Grype configs."
			},
			{
				rule: "scanner-insecure-registry",
				re: /^\s*insecure\s*:\s*true\b/iu,
				message: "Do not enable insecure registry TLS bypass in Trivy/Grype."
			},
			{
				rule: "scanner-wildcard-trivyignore",
				re: /^\s*(?:CVE-\*|\*)\s*$/iu,
				message: "Do not suppress all vulnerabilities with wildcard entries in .trivyignore."
			}
		]
	}),
	defineLineChecker({
		id: "gitleaks-trufflehog-config",
		label: "Gitleaks/TruffleHog config",
		target: {
			kind: "names",
			names: SECRET_SCANNER_FILES
		},
		rules: [
			{
				rule: "secret-scanner-catch-all-allowlist",
				re: /['"](?:\.\*|\.\+|\*\*)['"]/u,
				message: "Avoid catch-all wildcard patterns (\".*\", \".+\", \"**\") in secret scanner allowlists."
			},
			{
				rule: "secret-scanner-disabled-default",
				re: /^\s*useDefault\s*=\s*false\b/iu,
				message: "Keep useDefault = true in Gitleaks config so built-in secret detectors remain active."
			},
			{
				rule: "secret-scanner-no-verify",
				re: /^\s*no-verification\s*:\s*true\b/iu,
				message: "Avoid disabling TruffleHog verification globally in config."
			}
		]
	}),
	defineLineChecker({
		id: "oauth2-proxy-oidc-config",
		label: "OAuth2 Proxy / OIDC config",
		target: {
			kind: "names",
			names: OIDC_FILES
		},
		rules: [
			{
				rule: "oauth2-proxy-cookie-insecure",
				re: /^\s*cookie_(?:secure|httponly)\s*=\s*false\b/iu,
				message: "Keep cookie_secure and cookie_httponly set to true in oauth2-proxy.cfg."
			},
			{
				rule: "oauth2-proxy-ssl-skip",
				re: /^\s*ssl_(?:upstream_)?insecure_skip_verify\s*=\s*true\b/iu,
				message: "Do not disable TLS certificate validation in oauth2-proxy.cfg."
			},
			{
				rule: "oauth2-proxy-wildcard-email",
				re: /^\s*email_domains\s*=\s*\[\s*['"]\*['"]\s*\]/u,
				message: "Restrict oauth2-proxy email_domains instead of allowing wildcard \"*\"."
			},
			{
				rule: "oidc-plaintext-issuer",
				re: /\b(?:oidc_issuer_url|issuer)\b\s*[:=]\s*['"]?http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for OIDC issuer URLs."
			}
		]
	}),
	defineLineChecker({
		id: "apollo-mesh-config",
		label: "Apollo Router / GraphQL Mesh config",
		target: {
			kind: "names",
			names: APOLLO_MESH_FILES
		},
		rules: [
			{
				rule: "apollo-introspection-enabled",
				re: /^\s*introspection\s*:\s*true\b/iu,
				message: "Disable GraphQL introspection in production Apollo Router/Mesh configs."
			},
			{
				rule: "apollo-sandbox-enabled",
				re: /^\s*(?:sandbox|playground)\s*:\s*true\b/iu,
				message: "Disable interactive GraphQL sandbox/playground in production router configs."
			},
			{
				rule: "apollo-cors-wildcard",
				re: /^\s*allow_any_origin\s*:\s*true\b/iu,
				message: "Avoid allow_any_origin: true in Apollo Router CORS configuration."
			},
			{
				rule: "apollo-plaintext-subgraph",
				re: /^\s*(?:routing_url|endpoint)\s*:\s*['"]?http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for remote GraphQL subgraph routing_url/endpoint."
			}
		]
	}),
	defineLineChecker({
		id: "celery-temporal-config",
		label: "Celery/Temporal worker config",
		target: {
			kind: "names",
			names: WORKER_FILES
		},
		rules: [
			{
				rule: "celery-pickle-serializer",
				re: /\b(?:accept_content|task_serializer|result_serializer)\b[^\n]*['"]pickle['"]/iu,
				message: "Never allow the pickle serializer in Celery configs (arbitrary code execution risk)."
			},
			{
				rule: "celery-embedded-broker-creds",
				re: /\bbroker_url\s*=\s*['"](?:redis|amqp):\/\/[^:\s'"]+:[^@\s'"]+@(?!(?:localhost|127\.0\.0\.1))/iu,
				message: "Use TLS (rediss:// or amqps://) and env secrets for Celery broker_url."
			},
			{
				rule: "temporal-tls-host-verification-off",
				re: /^\s*(?:disableHostVerification\s*:\s*true|enableHostVerification\s*:\s*false)\b/iu,
				message: "Keep TLS host verification enabled in Temporal worker/server configs."
			}
		]
	}),
	defineLineChecker({
		id: "nix-conf-security",
		label: "Nix / devenv config",
		target: {
			kind: "names",
			names: NIX_CONF_FILES
		},
		rules: [
			{
				rule: "nix-sandbox-disabled",
				re: /^\s*sandbox\s*=\s*(?:false|relaxed)\b/iu,
				message: "Keep sandbox = true in nix.conf for reproducible, isolated builds."
			},
			{
				rule: "nix-require-sigs-disabled",
				re: /^\s*require-sigs\s*=\s*false\b/iu,
				message: "Keep require-sigs = true in nix.conf so unsigned binary caches are rejected."
			},
			{
				rule: "nix-plaintext-substituter",
				re: /\b(?:substituters|extra-substituters)\b[^\n]*http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for Nix binary cache substituters."
			}
		]
	}),
	defineLineChecker({
		id: "boundary-waypoint-config",
		label: "HashiCorp Boundary/Waypoint config",
		target: {
			kind: "names",
			names: BOUNDARY_WAYPOINT_FILES
		},
		commentStyle: "hash-slash",
		rules: [
			{
				rule: "boundary-tls-disabled",
				re: /^\s*tls_disable\s*=\s*true\b/iu,
				message: "Keep TLS enabled (tls_disable = false) on Boundary/Waypoint listeners."
			},
			{
				rule: "boundary-tls-skip-verify",
				re: /^\s*(?:tls_skip_verify|insecure)\s*=\s*true\b/iu,
				message: "Keep TLS verification enabled in Boundary/Waypoint configs."
			},
			{
				rule: "boundary-hardcoded-kms-key",
				re: /^\s*key\s*=\s*"(?!env:\/\/)[A-Za-z0-9+/=]{16,}"/u,
				message: "Reference Boundary KMS AEAD keys via env:// or cloud KMS instead of inline literals."
			},
			{
				rule: "waypoint-plaintext-url",
				re: /^\s*url\s*=\s*"http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for remote Waypoint server/runner URLs."
			}
		]
	})
];

const DNS_FILES = /* @__PURE__ */ new Set([
	"Corefile",
	"named.conf",
	"named.conf.options",
	"unbound.conf"
]);
const MAIL_FILES = /* @__PURE__ */ new Set([
	"main.cf",
	"dovecot.conf",
	"10-ssl.conf",
	"10-auth.conf"
]);
const LDAP_FILES = /* @__PURE__ */ new Set([
	"slapd.conf",
	"ldap.conf",
	"sssd.conf"
]);
const SNMP_NTP_FILES = /* @__PURE__ */ new Set([
	"snmpd.conf",
	"chrony.conf",
	"ntp.conf"
]);
const FIREWALL_FILES = /* @__PURE__ */ new Set([
	"nftables.conf",
	"iptables.rules",
	"ufw.conf",
	"pf.conf"
]);
const CONTAINER_RUNTIME_FILES = /* @__PURE__ */ new Set([
	"containerd.toml",
	"crio.conf",
	"daemon.json",
	"registries.conf"
]);
const REGISTRY_FILES = /* @__PURE__ */ new Set([
	"harbor.yml",
	"harbor.yaml",
	"registry-config.yml",
	"zot-config.json"
]);
const ZTNA_FILES = /* @__PURE__ */ new Set([
	"teleport.yaml",
	"tailscale-acl.hujson",
	"policy.hujson",
	"headscale.yaml"
]);
const SPIRE_FILES = /* @__PURE__ */ new Set(["spire-server.conf", "spire-agent.conf"]);
const SUPPLY_CHAIN_VERIFY_FILES = /* @__PURE__ */ new Set([
	"cosign.yaml",
	"slsa-verifier.yaml",
	"syft.yaml",
	".syft.yaml"
]);
const INFRA_EDGE_RULE_PACKS = [
	defineLineChecker({
		id: "coredns-bind-config",
		label: "CoreDNS/BIND/Unbound config",
		target: {
			kind: "names",
			names: DNS_FILES
		},
		commentStyle: "hash-slash",
		rules: [
			{
				rule: "dns-open-recursion",
				re: /\ballow-recursion\s*\{\s*any\s*;/iu,
				message: "Restrict DNS recursion to trusted internal networks instead of any."
			},
			{
				rule: "dns-open-zone-transfer",
				re: /\b(?:allow-transfer\s*\{\s*any\s*;|transfer\s*\{\s*to\s+\*)/iu,
				message: "Restrict DNS zone transfers (AXFR) to authorized secondary servers."
			},
			{
				rule: "dns-dnssec-disabled",
				re: /\bdnssec-(?:validation|enable)\s+no\b/iu,
				message: "Keep DNSSEC validation enabled in BIND/Unbound configs."
			}
		]
	}),
	defineLineChecker({
		id: "postfix-dovecot-mail",
		label: "Postfix/Dovecot mail config",
		target: {
			kind: "names",
			names: MAIL_FILES
		},
		rules: [
			{
				rule: "mail-plaintext-auth-allowed",
				re: /^\s*disable_plaintext_auth\s*=\s*no\b/iu,
				message: "Keep disable_plaintext_auth = yes in Dovecot."
			},
			{
				rule: "mail-ssl-disabled",
				re: /^\s*(?:ssl\s*=\s*no|smtpd_tls_security_level\s*=\s*none)\b/iu,
				message: "Keep TLS enabled for Postfix and Dovecot mail servers."
			},
			{
				rule: "mail-open-relay",
				re: /^\s*mynetworks\s*=\s*0\.0\.0\.0\/0\b/u,
				message: "Never configure Postfix mynetworks = 0.0.0.0/0 (open mail relay)."
			},
			{
				rule: "mail-weak-tls-protocol",
				re: /^\s*ssl_min_protocol\s*=\s*(?:SSLv[23]|TLSv1(?:\.0|\.1)?)(?!\.\d)\b/iu,
				message: "Set ssl_min_protocol to TLSv1.2 or higher in Dovecot."
			}
		]
	}),
	defineLineChecker({
		id: "ldap-sssd-config",
		label: "OpenLDAP/SSSD config",
		target: {
			kind: "names",
			names: LDAP_FILES
		},
		rules: [
			{
				rule: "ldap-tls-reqcert-never",
				re: /^\s*(?:TLS_REQCERT|ldap_tls_reqcert)\s*[= ]\s*(?:never|allow)\b/iu,
				message: "Set TLS_REQCERT/ldap_tls_reqcert to demand or hard."
			},
			{
				rule: "ldap-plaintext-uri",
				re: /^\s*(?:URI|ldap_uri)\s*[= ]\s*ldap:\/\/(?!(?:localhost|127\.0\.0\.1))/iu,
				message: "Use ldaps:// instead of plaintext ldap:// for remote directory servers."
			},
			{
				rule: "ldap-cleartext-rootpw",
				re: /^\s*rootpw\s+(?!\{(?:SSHA|ARGON2|PBKDF2|CRYPT)\}|\$)\S+/iu,
				message: "Hash OpenLDAP rootpw values (SSHA/Argon2) instead of storing cleartext."
			}
		]
	}),
	defineLineChecker({
		id: "snmp-ntp-network",
		label: "SNMP/NTP network config",
		target: {
			kind: "names",
			names: SNMP_NTP_FILES
		},
		rules: [
			{
				rule: "snmp-default-community",
				re: /^\s*r[ow]community6?\s+(?:public|private)\b/iu,
				message: "Do not use default SNMP public/private community strings; prefer SNMPv3."
			},
			{
				rule: "snmp-rw-world",
				re: /^\s*rwcommunity6?\s+\S+\s+(?:default|0\.0\.0\.0(?:\/0)?)\b/iu,
				message: "Never grant world-accessible rwcommunity in snmpd.conf."
			},
			{
				rule: "ntp-monlist-enabled",
				re: /^\s*enable\s+monitor\b/iu,
				message: "Disable NTP monitor/monlist to prevent amplification DDoS attacks."
			}
		]
	}),
	defineLineChecker({
		id: "firewall-rules-config",
		label: "Firewall rules config",
		target: {
			kind: "names",
			names: FIREWALL_FILES
		},
		rules: [
			{
				rule: "firewall-default-accept-input",
				re: /(?:^:INPUT\s+ACCEPT\b|\bhook\s+input\b[^\n]*\bpolicy\s+accept\b)/iu,
				message: "Use a default-deny (drop/reject) policy on firewall input chains."
			},
			{
				rule: "firewall-ufw-disabled",
				re: /^\s*ENABLED\s*=\s*no\b/iu,
				message: "Keep UFW enabled (ENABLED=yes) in ufw.conf."
			},
			{
				rule: "firewall-pass-all",
				re: /^\s*(?:pass\s+(?:quick\s+|in\s+)?all\b|-A\s+INPUT\s+-j\s+ACCEPT\s*$)/iu,
				message: "Avoid blanket allow-all ingress rules in firewall configs."
			}
		]
	}),
	defineLineChecker({
		id: "container-runtime-config",
		label: "containerd/CRI-O/Docker daemon config",
		target: {
			kind: "names",
			names: CONTAINER_RUNTIME_FILES
		},
		rules: [
			{
				rule: "container-runtime-insecure-registry",
				re: /(?:"insecure-registries"|^\s*(?:insecure_skip_verify|insecure)\s*=\s*true\b)/iu,
				message: "Avoid insecure registries and TLS verification bypasses in container runtime configs."
			},
			{
				rule: "docker-daemon-tcp-unencrypted",
				re: /\btcp:\/\/0\.0\.0\.0:2375\b/u,
				message: "Never expose unencrypted Docker daemon API on tcp://0.0.0.0:2375."
			},
			{
				rule: "container-runtime-no-new-privs-off",
				re: /"no-new-privileges"\s*:\s*false\b/u,
				message: "Keep \"no-new-privileges\": true in Docker daemon.json."
			}
		]
	}),
	defineLineChecker({
		id: "registry-harbor-config",
		label: "Harbor/OCI Registry config",
		target: {
			kind: "names",
			names: REGISTRY_FILES
		},
		rules: [
			{
				rule: "harbor-default-admin-password",
				re: /^\s*harbor_admin_password\s*:\s*['"]?(?!\$)\S+/iu,
				message: "Do not commit plaintext harbor_admin_password values in harbor.yml."
			},
			{
				rule: "registry-tls-insecure",
				re: /^\s*(?:insecure|skip_tls_verify)\s*:\s*true\b/iu,
				message: "Keep TLS verification enabled for container registries."
			},
			{
				rule: "registry-anonymous-push",
				re: /(?:"allowAnonymous"\s*:\s*true|^\s*allow_anonymous\s*:\s*true\b)/iu,
				message: "Disable anonymous access in private OCI registry configs."
			}
		]
	}),
	defineLineChecker({
		id: "ztna-teleport-headscale",
		label: "Teleport/Tailscale/Headscale config",
		target: {
			kind: "names",
			names: ZTNA_FILES
		},
		commentStyle: "hash-slash",
		rules: [
			{
				rule: "ztna-wildcard-acl",
				re: /"src"\s*:\s*\[\s*"\*"\s*\][^\n]*"dst"\s*:\s*\[\s*"\*:\*"\s*\]/u,
				message: "Avoid blanket src:[\"*\"] -> dst:[\"*:*\"] Tailscale ACL rules; scope by group/tag."
			},
			{
				rule: "teleport-insecure-mode",
				re: /^\s*(?:insecure\s*:\s*true|proxy_checks_host_keys\s*:\s*no)\b/iu,
				message: "Keep host key checking and TLS enabled in Teleport config."
			},
			{
				rule: "headscale-plaintext-url",
				re: /^\s*server_url\s*:\s*['"]?http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for Headscale server_url."
			},
			{
				rule: "headscale-grpc-insecure",
				re: /^\s*grpc_allow_insecure\s*:\s*true\b/iu,
				message: "Keep grpc_allow_insecure: false in headscale.yaml."
			}
		]
	}),
	defineLineChecker({
		id: "spire-identity-config",
		label: "SPIFFE/SPIRE config",
		target: {
			kind: "names",
			names: SPIRE_FILES
		},
		rules: [
			{
				rule: "spire-insecure-bootstrap",
				re: /^\s*insecure_bootstrap\s*=\s*true\b/iu,
				message: "Disable insecure_bootstrap in spire-agent.conf and provide a trust bundle."
			},
			{
				rule: "spire-tmp-socket-path",
				re: /^\s*socket_path\s*=\s*"\/tmp\//u,
				message: "Avoid placing SPIRE Workload/Admin sockets inside world-writable /tmp."
			},
			{
				rule: "spire-hardcoded-join-token",
				re: /^\s*join_token\s*=\s*"(?!\$)[A-Za-z0-9._-]{8,}"/u,
				message: "Pass SPIRE join tokens dynamically at runtime instead of committing them to config."
			}
		]
	}),
	defineLineChecker({
		id: "cosign-syft-supply-chain",
		label: "Cosign/SLSA/Syft config",
		target: {
			kind: "names",
			names: SUPPLY_CHAIN_VERIFY_FILES
		},
		rules: [
			{
				rule: "cosign-ignore-tlog-or-sct",
				re: /\binsecure-ignore-(?:tlog|sct)\s*:\s*true\b/iu,
				message: "Do not bypass transparency log (Rekor) or SCT verification in Cosign config."
			},
			{
				rule: "cosign-skip-rekor",
				re: /^\s*(?:skip-rekor|offline)\s*:\s*true\b/iu,
				message: "Keep online Rekor transparency log verification enabled."
			},
			{
				rule: "sbom-insecure-registry",
				re: /^\s*(?:insecure-use-http|insecure-skip-tls-verify)\s*:\s*true\b/iu,
				message: "Keep HTTPS and TLS verification enabled for Syft/SBOM registry scans."
			}
		]
	})
];

const HTTP_REMOTE_RE$2 = /\bhttp:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu;
function asObj(value) {
	return value && typeof value === "object" && !Array.isArray(value) ? value : void 0;
}
const PLATFORM_RULE_PACKS = [
	defineLineChecker({
		id: "android-manifest",
		label: "AndroidManifest.xml",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["AndroidManifest.xml"])
		},
		commentStyle: "xml",
		rules: [
			{
				rule: "android-debuggable-true",
				re: /android:debuggable\s*=\s*"true"/u,
				message: "Never hardcode android:debuggable=\"true\" in AndroidManifest.xml."
			},
			{
				rule: "android-allow-backup-true",
				re: /android:allowBackup\s*=\s*"true"/u,
				message: "Set android:allowBackup=\"false\" unless encrypted backup rules are explicitly configured."
			},
			{
				rule: "android-cleartext-traffic",
				re: /android:usesCleartextTraffic\s*=\s*"true"/u,
				message: "Disallow cleartext HTTP traffic (android:usesCleartextTraffic=\"false\")."
			}
		]
	}),
	defineLineChecker({
		id: "ios-info-plist",
		label: "iOS Info.plist",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["Info.plist"])
		},
		commentStyle: "xml",
		rules: [{
			rule: "ios-ats-arbitrary-loads",
			re: /<key>\s*NSAllowsArbitraryLoads(?:InWebContent)?\s*<\/key>/u,
			message: "Do not disable iOS App Transport Security via NSAllowsArbitraryLoads."
		}, {
			rule: "ios-ats-insecure-http-exception",
			re: /<key>\s*NSExceptionAllowsInsecureHTTPLoads\s*<\/key>/u,
			message: "Avoid NSExceptionAllowsInsecureHTTPLoads in Info.plist; serve endpoints over HTTPS."
		}]
	}),
	defineJsoncChecker({
		id: "tauri-capacitor-config",
		label: "Tauri/Capacitor config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["tauri.conf.json", "capacitor.config.json"])
		},
		invalidRule: "invalid-desktop-mobile-config",
		rules: [
			{
				rule: "tauri-csp-disabled",
				check: (doc) => {
					const sec = asObj(asObj(doc["tauri"])?.["security"]) ?? asObj(asObj(doc["app"])?.["security"]);
					return sec && sec["csp"] === null ? "Do not set security.csp: null in tauri.conf.json." : void 0;
				}
			},
			{
				rule: "tauri-allowlist-all",
				check: (doc) => {
					return asObj(asObj(doc["tauri"])?.["allowlist"])?.["all"] === true ? "Scope tauri.allowlist explicitly instead of allowlist.all: true." : void 0;
				}
			},
			{
				rule: "capacitor-cleartext-enabled",
				check: (doc) => {
					const server = asObj(doc["server"]);
					const android = asObj(doc["android"]);
					return server?.["cleartext"] === true || android?.["allowMixedContent"] === true ? "Disallow cleartext/mixed HTTP content in capacitor.config.json." : void 0;
				}
			}
		]
	}),
	defineLineChecker({
		id: "firebase-rules",
		label: "Firebase security rules",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set([
				"firestore.rules",
				"storage.rules",
				"database.rules.json"
			])
		},
		commentStyle: "slash",
		rules: [{
			rule: "firebase-open-rules",
			re: /allow\s+(?:read|write|read\s*,\s*write)\s*:\s*if\s+true\b/u,
			message: "Never deploy wide-open Firebase rules (\"if true\"); require authentication/authorization."
		}, {
			rule: "firebase-rtdb-open-rules",
			re: /"\.(?:read|write)"\s*:\s*(?:true|"true")/u,
			message: "Never set \".read\": true or \".write\": true in Firebase Realtime Database rules."
		}]
	}),
	defineLineChecker({
		id: "supabase-config",
		label: "Supabase config",
		target: {
			kind: "exact",
			paths: ["supabase/config.toml"]
		},
		rules: [
			{
				rule: "supabase-anonymous-signin",
				re: /^enable_anonymous_sign_ins\s*=\s*true\b/iu,
				message: "Keep enable_anonymous_sign_ins = false unless explicitly audited."
			},
			{
				rule: "supabase-unconfirmed-email-change",
				re: /^double_confirm_changes\s*=\s*false\b/iu,
				message: "Keep double_confirm_changes = true in supabase/config.toml."
			},
			{
				rule: "supabase-hardcoded-jwt-secret",
				re: /^jwt_secret\s*=\s*"(?!env\()[^"]{8,}"/iu,
				message: "Reference env(...) for jwt_secret in supabase/config.toml instead of committing a literal."
			}
		]
	}),
	defineLineChecker({
		id: "prisma-schema",
		label: "Prisma schema",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["schema.prisma"])
		},
		commentStyle: "slash",
		rules: [{
			rule: "prisma-hardcoded-database-url",
			re: /^url\s*=\s*"(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^"]+"/iu,
			message: "Use env(\"DATABASE_URL\") instead of hardcoding database URLs in schema.prisma."
		}, {
			rule: "prisma-ssl-disabled",
			re: /\bsslmode=disable\b/iu,
			message: "Do not disable SSL (sslmode=disable) in schema.prisma."
		}]
	}),
	defineLineChecker({
		id: "drizzle-typeorm-config",
		label: "Drizzle/TypeORM config",
		target: {
			kind: "root-match",
			pattern: /^(?:drizzle\.config\.(?:ts|mts|js|mjs)|ormconfig\.json)$/u
		},
		commentStyle: "slash",
		rules: [{
			rule: "orm-synchronize-enabled",
			re: /"?synchronize"?\s*:\s*true\b/u,
			message: "Avoid synchronize: true in TypeORM config; use explicit migrations."
		}, {
			rule: "orm-tls-disabled",
			re: /(?:"?rejectUnauthorized"?\s*:\s*false\b|"?ssl"?\s*:\s*false\b)/u,
			message: "Keep TLS verification enabled in Drizzle/TypeORM database config."
		}]
	}),
	defineLineChecker({
		id: "jupyter-config",
		label: "Jupyter server config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set([
				"jupyter_notebook_config.py",
				"jupyter_server_config.py",
				"jupyter_lab_config.py"
			])
		},
		rules: [
			{
				rule: "jupyter-allow-root",
				re: /\.allow_root\s*=\s*True\b/u,
				message: "Do not set allow_root = True in Jupyter config."
			},
			{
				rule: "jupyter-empty-token",
				re: /\.token\s*=\s*['"]['"]/u,
				message: "Never disable Jupyter authentication with an empty token."
			},
			{
				rule: "jupyter-xsrf-disabled",
				re: /\.disable_check_xsrf\s*=\s*True\b/u,
				message: "Keep Jupyter XSRF protection enabled (disable_check_xsrf = False)."
			}
		]
	}),
	defineLineChecker({
		id: "scala-sbt-config",
		label: "Scala sbt / Haskell stack config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set([
				"build.sbt",
				"plugins.sbt",
				"stack.yaml"
			])
		},
		commentStyle: "slash",
		rules: [
			{
				rule: "sbt-plaintext-http-resolver",
				re: HTTP_REMOTE_RE$2,
				message: "Use https:// for sbt/Stack repository and resolver URLs."
			},
			{
				rule: "sbt-insecure-protocol",
				re: /\ballowInsecureProtocol\b/u,
				message: "Do not enable allowInsecureProtocol in build.sbt."
			},
			{
				rule: "sbt-snapshot-plugin",
				re: /addSbtPlugin\([^\n]*-SNAPSHOT"/u,
				message: "Pin sbt plugins to immutable releases instead of -SNAPSHOT versions."
			}
		]
	}),
	defineLineChecker({
		id: "vpn-config",
		label: "OpenVPN/WireGuard config",
		target: {
			kind: "exts",
			exts: [".ovpn", ".conf"],
			filter: (name) => name.endsWith(".ovpn") || /^wg\d+\.conf$/u.test(name)
		},
		rules: [
			{
				rule: "vpn-weak-cipher",
				re: /^cipher\s+(?:BF-CBC|DES|RC2|NONE)\b/iu,
				message: "Use AEAD ciphers (AES-256-GCM / CHACHA20-POLY1305) in OpenVPN config."
			},
			{
				rule: "vpn-weak-digest",
				re: /^auth\s+(?:MD5|SHA1|none)\b/iu,
				message: "Use SHA256 or SHA512 digest authentication in OpenVPN config."
			},
			{
				rule: "vpn-weak-tls",
				re: /^tls-version-min\s+1\.[01]\b/iu,
				message: "Require tls-version-min 1.2 or higher in OpenVPN config."
			},
			{
				rule: "wireguard-committed-private-key",
				re: /^PrivateKey\s*=\s*[A-Za-z0-9+/]{42,44}=?\s*$/u,
				message: "Never commit WireGuard PrivateKey material in repository configs."
			}
		]
	})
];

const HTTP_REMOTE_RE$1 = /\bhttp:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu;
const CURL_PIPE_RE = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u;
const APP_SECURITY_RULE_PACKS = [
	defineLineChecker({
		id: "spring-boot-config",
		label: "Spring Boot config",
		target: {
			kind: "exts",
			exts: [
				".properties",
				".yml",
				".yaml"
			],
			filter: (name) => /^application(?:-[a-z0-9_-]+)?\.(?:properties|ya?ml)$/u.test(name)
		},
		rules: [
			{
				rule: "spring-actuator-wildcard",
				re: /management\.endpoints\.web\.exposure\.include\s*[:=]\s*['"]?\*['"]?/u,
				message: "Expose only specific Spring Actuator endpoints instead of \"*\"."
			},
			{
				rule: "spring-h2-console-enabled",
				re: /spring\.h2\.console\.enabled\s*[:=]\s*true\b/iu,
				message: "Keep spring.h2.console.enabled=false in committed Spring configs."
			},
			{
				rule: "spring-ssl-disabled",
				re: /server\.ssl\.enabled\s*[:=]\s*false\b/iu,
				message: "Do not disable server.ssl.enabled in Spring Boot config."
			},
			{
				rule: "spring-hardcoded-password",
				re: /spring\.security\.user\.password\s*[:=]\s*(?!\$\{)[^\s#]+/u,
				message: "Use ${...} placeholders instead of literal Spring Security passwords."
			}
		]
	}),
	defineLineChecker({
		id: "django-settings",
		label: "Django settings",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set([
				"settings.py",
				"prod.py",
				"production.py"
			])
		},
		rules: [
			{
				rule: "django-wildcard-allowed-hosts",
				re: /^ALLOWED_HOSTS\s*=\s*\[\s*['"]\*['"]\s*\]/u,
				message: "Restrict Django ALLOWED_HOSTS to explicit domain names instead of [\"*\"]."
			},
			{
				rule: "django-cors-allow-all",
				re: /^CORS_(?:ALLOW_ALL_ORIGINS|ORIGIN_ALLOW_ALL)\s*=\s*True\b/u,
				message: "Configure explicit CORS_ALLOWED_ORIGINS instead of allowing all origins."
			},
			{
				rule: "django-insecure-cookie",
				re: /^(?:SESSION|CSRF)_COOKIE_SECURE\s*=\s*False\b/u,
				message: "Keep SESSION_COOKIE_SECURE and CSRF_COOKIE_SECURE enabled in Django."
			},
			{
				rule: "django-hardcoded-insecure-secret",
				re: /^SECRET_KEY\s*=\s*['"]django-insecure-/u,
				message: "Load Django SECRET_KEY from environment; never commit django-insecure-* keys."
			}
		]
	}),
	defineLineChecker({
		id: "rails-config",
		label: "Rails production config",
		target: {
			kind: "exact",
			paths: ["config/environments/production.rb", "config/initializers/cors.rb"]
		},
		rules: [
			{
				rule: "rails-force-ssl-disabled",
				re: /\bconfig\.force_ssl\s*=\s*false\b/u,
				message: "Keep config.force_ssl = true in Rails production config."
			},
			{
				rule: "rails-local-errors-exposed",
				re: /\bconfig\.consider_all_requests_local\s*=\s*true\b/u,
				message: "Keep config.consider_all_requests_local = false in Rails production."
			},
			{
				rule: "rails-csrf-disabled",
				re: /\ballow_forgery_protection\s*=\s*false\b/u,
				message: "Never disable allow_forgery_protection in Rails."
			},
			{
				rule: "rails-ssl-verify-none",
				re: /\bOpenSSL::SSL::VERIFY_NONE\b/u,
				message: "Never set OpenSSL::SSL::VERIFY_NONE in Rails config."
			}
		]
	}),
	defineLineChecker({
		id: "php-ini-config",
		label: "PHP ini config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["php.ini", ".user.ini"])
		},
		commentStyle: "hash-semi",
		rules: [
			{
				rule: "php-display-errors-on",
				re: /^display_errors\s*=\s*(?:On|1|true)\b/iu,
				message: "Set display_errors = Off in php.ini to avoid leaking stack traces."
			},
			{
				rule: "php-expose-php-on",
				re: /^expose_php\s*=\s*(?:On|1|true)\b/iu,
				message: "Set expose_php = Off in php.ini."
			},
			{
				rule: "php-allow-url-include-on",
				re: /^allow_url_include\s*=\s*(?:On|1|true)\b/iu,
				message: "Disable allow_url_include (Off) in php.ini to prevent RFI."
			},
			{
				rule: "php-insecure-session-cookie",
				re: /^session\.cookie_(?:secure|httponly)\s*=\s*(?:Off|0|false)\b/iu,
				message: "Enable session.cookie_secure and session.cookie_httponly in php.ini."
			}
		]
	}),
	defineLineChecker({
		id: "keycloak-config",
		label: "Keycloak config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set([
				"keycloak.conf",
				"keycloak.json",
				"realm-export.json"
			])
		},
		rules: [{
			rule: "keycloak-ssl-none",
			re: /(?:"(?:sslRequired|ssl-required)"\s*:\s*"none"|hostname-strict\s*=\s*false\b)/iu,
			message: "Require SSL and strict hostname verification in Keycloak."
		}, {
			rule: "keycloak-audience-unverified",
			re: /"verifyTokenAudience"\s*:\s*false\b/u,
			message: "Keep verifyTokenAudience: true in Keycloak configs."
		}]
	}),
	defineLineChecker({
		id: "ai-runtime-config",
		label: "LiteLLM/Ollama config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set([
				"litellm_config.yaml",
				"litellm.yaml",
				"ollama.env"
			])
		},
		rules: [
			{
				rule: "ollama-public-bind",
				re: /^OLLAMA_HOST\s*=\s*(?:0\.0\.0\.0|\[::\])/u,
				message: "Bind Ollama to 127.0.0.1 instead of exposing it unauthenticated on 0.0.0.0."
			},
			{
				rule: "ollama-wildcard-origins",
				re: /^OLLAMA_ORIGINS\s*=\s*\*$/u,
				message: "Restrict OLLAMA_ORIGINS instead of wildcard \"*\"."
			},
			{
				rule: "litellm-hardcoded-api-key",
				re: /\bapi_key\s*:\s*['"]?sk-[A-Za-z0-9_-]{12,}/u,
				message: "Use os.environ/... in LiteLLM config instead of committed API keys."
			},
			{
				rule: "litellm-ssl-verify-disabled",
				re: /\bssl_verify\s*:\s*false\b/iu,
				message: "Keep ssl_verify: true in LiteLLM config."
			}
		]
	}),
	defineLineChecker({
		id: "agent-framework-config",
		label: "Agent framework config",
		target: {
			kind: "exact",
			paths: [
				"langgraph.json",
				"crewai.yaml",
				"autogen.json"
			]
		},
		rules: [
			{
				rule: "agent-config-embedded-secret",
				re: /\b(?:AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|sk-[A-Za-z0-9]{20,})\b/u,
				message: "Never embed API keys or tokens in agent framework configs."
			},
			{
				rule: "agent-config-plaintext-http",
				re: HTTP_REMOTE_RE$1,
				message: "Use https:// for remote model/tool endpoints in agent framework configs."
			},
			{
				rule: "agent-config-unsandboxed-exec",
				re: /"?use_docker"?\s*[:=]\s*false\b/iu,
				message: "Keep sandboxed container execution enabled (use_docker: true) for agent code execution."
			}
		]
	}),
	defineLineChecker({
		id: "docs-site-config",
		label: "Docusaurus/MkDocs config",
		target: {
			kind: "root-match",
			pattern: /^(?:mkdocs\.ya?ml|docusaurus\.config\.(?:ts|mts|js|mjs))$/u
		},
		commentStyle: "hash-slash",
		rules: [
			{
				rule: "docs-broken-links-ignored",
				re: /\bonBrokenLinks\s*:\s*['"]ignore['"]/u,
				message: "Do not set onBrokenLinks: \"ignore\" in Docusaurus config; fail builds on broken links."
			},
			{
				rule: "mkdocs-strict-disabled",
				re: /^strict\s*:\s*false\b/iu,
				message: "Keep strict: true in mkdocs.yml to catch broken references."
			},
			{
				rule: "docs-plaintext-site-url",
				re: /\b(?:site_url|url)\s*:\s*['"]?http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for published documentation site_url/url."
			}
		]
	}),
	defineLineChecker({
		id: "fastlane-config",
		label: "Fastlane config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set([
				"Fastfile",
				"Appfile",
				"Matchfile"
			])
		},
		rules: [
			{
				rule: "fastlane-plaintext-git-url",
				re: /\bgit_url\s*\(?\s*['"]http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// or ssh for Fastlane Match git_url certificate repositories."
			},
			{
				rule: "fastlane-curl-pipe-shell",
				re: CURL_PIPE_RE,
				message: "Avoid piping curl/wget into a shell in Fastlane lanes."
			},
			{
				rule: "fastlane-ssl-verify-none",
				re: /(?:SSL_VERIFY_NONE|\bVERIFY_NONE)\b/u,
				message: "Do not disable SSL verification (VERIFY_NONE) in Fastlane scripts."
			}
		]
	}),
	defineLineChecker({
		id: "sast-config",
		label: "SonarQube/CodeQL config",
		target: {
			kind: "exact",
			paths: [
				"sonar-project.properties",
				".github/codeql/codeql-config.yml",
				".github/codeql/codeql-config.yaml"
			]
		},
		rules: [
			{
				rule: "sonar-catch-all-exclusions",
				re: /^sonar\.exclusions\s*=\s*(?:\*\*|\*\*\/\*|\*)\s*$/u,
				message: "Do not disable SonarQube analysis repo-wide with wildcard sonar.exclusions."
			},
			{
				rule: "sonar-hardcoded-token",
				re: /^sonar\.(?:login|token|password)\s*=\s*(?!\$)\S+/u,
				message: "Pass SonarQube tokens via CI environment variables instead of sonar-project.properties."
			},
			{
				rule: "sonar-plaintext-host",
				re: /^sonar\.host\.url\s*=\s*http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
				message: "Use https:// for sonar.host.url."
			},
			{
				rule: "codeql-default-queries-disabled",
				re: /^disable-default-queries\s*:\s*true\b/iu,
				message: "Keep default security queries enabled in CodeQL config."
			}
		]
	})
];

const HTTP_REMOTE_RE = /\bhttp:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu;
const INFRA_CORE_RULE_PACKS = [
	defineLineChecker({
		id: "ssh-config",
		label: "SSH config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["sshd_config", "ssh_config"])
		},
		rules: [
			{
				rule: "ssh-permit-root-login",
				re: /^PermitRootLogin\s+yes\b/iu,
				message: "Set PermitRootLogin no (or prohibit-password) in sshd_config."
			},
			{
				rule: "ssh-password-auth-enabled",
				re: /^PasswordAuthentication\s+yes\b/iu,
				message: "Disable PasswordAuthentication in favor of SSH keys."
			},
			{
				rule: "ssh-permit-empty-passwords",
				re: /^PermitEmptyPasswords\s+yes\b/iu,
				message: "Never allow PermitEmptyPasswords yes in sshd_config."
			},
			{
				rule: "ssh-strict-host-key-off",
				re: /^StrictHostKeyChecking\s+no\b/iu,
				message: "Keep StrictHostKeyChecking enabled in ssh_config."
			}
		]
	}),
	defineLineChecker({
		id: "redis-config",
		label: "Redis config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["redis.conf"])
		},
		rules: [
			{
				rule: "redis-protected-mode-off",
				re: /^protected-mode\s+no\b/iu,
				message: "Keep protected-mode yes in redis.conf."
			},
			{
				rule: "redis-public-bind",
				re: /^bind\s+(?:0\.0\.0\.0|::)(?:\s|$)/iu,
				message: "Avoid binding Redis publicly to 0.0.0.0 or ::."
			},
			{
				rule: "redis-tls-auth-disabled",
				re: /^tls-auth-clients\s+no\b/iu,
				message: "Keep tls-auth-clients enabled for Redis TLS."
			}
		]
	}),
	defineLineChecker({
		id: "postgres-config",
		label: "PostgreSQL config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["postgresql.conf", "pg_hba.conf"])
		},
		rules: [{
			rule: "postgres-ssl-disabled",
			re: /^ssl\s*=\s*(?:off|false)\b/iu,
			message: "Keep ssl = on in postgresql.conf."
		}, {
			rule: "postgres-trust-auth",
			re: /^(?:host|hostssl|hostnossl)\s+\S+\s+\S+\s+\S+\s+trust\b/iu,
			message: "Avoid passwordless \"trust\" authentication in pg_hba.conf."
		}]
	}),
	defineLineChecker({
		id: "otel-config",
		label: "OpenTelemetry Collector",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set([
				"otel-collector.yaml",
				"otel-collector-config.yaml",
				"otel-collector.yml"
			])
		},
		rules: [{
			rule: "otel-tls-insecure",
			re: /\b(?:insecure|insecure_skip_verify)\s*:\s*true\b/iu,
			message: "Keep TLS verification enabled in OpenTelemetry Collector config."
		}, {
			rule: "otel-plaintext-endpoint",
			re: /\bendpoint\s*:\s*['"]?http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu,
			message: "Use https:// for remote OpenTelemetry Collector endpoints."
		}]
	}),
	defineLineChecker({
		id: "sops-config",
		label: "SOPS config",
		target: {
			kind: "exact",
			paths: [".sops.yaml", ".sops.yml"]
		},
		rules: [{
			rule: "sops-unencrypted-wildcard",
			re: /\bunencrypted_regex\s*:\s*['"]?\.\*['"]?\s*$/u,
			message: "Never set unencrypted_regex: .* in .sops.yaml."
		}, {
			rule: "sops-plaintext-kms",
			re: HTTP_REMOTE_RE,
			message: "Use https:// for SOPS KMS/Vault endpoints."
		}]
	}),
	defineLineChecker({
		id: "dbt-project",
		label: "dbt config",
		target: {
			kind: "exact",
			paths: ["dbt_project.yml", "profiles.yml"]
		},
		rules: [{
			rule: "dbt-ssl-disabled",
			re: /\bsslmode\s*:\s*['"]?disable['"]?\b/iu,
			message: "Require SSL (sslmode: require/verify-full) in dbt profiles."
		}, {
			rule: "dbt-plaintext-password",
			re: /^(?:pass|password)\s*:\s*(?!['"]?\{\{\s*env_var)[^\s#]+/iu,
			message: "Use {{ env_var(...) }} instead of plaintext passwords in dbt profiles."
		}]
	}),
	defineLineChecker({
		id: "traefik-config",
		label: "Traefik config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set([
				"traefik.yml",
				"traefik.yaml",
				"traefik.toml"
			])
		},
		rules: [
			{
				rule: "traefik-insecure-api",
				re: /\binsecure\s*[:=]\s*true\b/iu,
				message: "Do not enable Traefik api.insecure: true."
			},
			{
				rule: "traefik-tls-skip-verify",
				re: /\binsecureSkipVerify\s*[:=]\s*true\b/iu,
				message: "Do not set insecureSkipVerify: true in Traefik."
			},
			{
				rule: "traefik-weak-tls",
				re: /\bminVersion\s*[:=]\s*['"]?VersionTLS1[01]['"]?\b/u,
				message: "Require VersionTLS12 or VersionTLS13 in Traefik."
			}
		]
	}),
	defineLineChecker({
		id: "envoy-config",
		label: "Envoy config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["envoy.yaml", "envoy.yml"])
		},
		rules: [{
			rule: "envoy-weak-tls",
			re: /\bminimum_protocol_version\s*:\s*TLSv1_[01]\b/u,
			message: "Require TLSv1_2 or TLSv1_3 in Envoy TLS configuration."
		}, {
			rule: "envoy-public-admin",
			re: /\baddress\s*:\s*['"]?0\.0\.0\.0['"]?\s*$/u,
			message: "Avoid binding Envoy admin listeners to 0.0.0.0."
		}]
	}),
	defineLineChecker({
		id: "sentry-config",
		label: "Sentry CLI config",
		target: {
			kind: "exact",
			paths: [".sentryclirc", "sentry.properties"]
		},
		rules: [{
			rule: "sentry-hardcoded-token",
			re: /^(?:token|auth\.token)\s*=\s*(?!\$)\S+/iu,
			message: "Pass SENTRY_AUTH_TOKEN via environment instead of committing it."
		}, {
			rule: "sentry-plaintext-url",
			re: HTTP_REMOTE_RE,
			message: "Use https:// for Sentry server URLs."
		}]
	}),
	defineLineChecker({
		id: "datadog-config",
		label: "Datadog Agent config",
		target: {
			kind: "names",
			names: /* @__PURE__ */ new Set(["datadog.yaml", "datadog.yml"])
		},
		rules: [
			{
				rule: "datadog-hardcoded-key",
				re: /^(?:api_key|app_key)\s*:\s*['"]?(?!ENC\[|\$)[A-Za-z0-9]{16,}['"]?\s*$/u,
				message: "Use Datadog ENC[...] secret backend or env vars instead of committed API keys."
			},
			{
				rule: "datadog-skip-ssl",
				re: /\bskip_ssl_validation\s*:\s*true\b/iu,
				message: "Keep skip_ssl_validation: false in datadog.yaml."
			},
			{
				rule: "datadog-plaintext-url",
				re: HTTP_REMOTE_RE,
				message: "Use https:// for Datadog endpoints."
			}
		]
	})
];
const RULE_PACK_CATEGORIES = {
	"infra-core": INFRA_CORE_RULE_PACKS,
	"data-stores": DATA_INFRA_RULE_PACKS,
	"app-platform": PLATFORM_RULE_PACKS,
	"cloud-mesh": CLOUD_GATEWAY_RULE_PACKS,
	"app-security": APP_SECURITY_RULE_PACKS,
	"cicd-ops": CICD_OPS_RULE_PACKS,
	"k8s-supply-chain": ECOSYSTEM_RULE_PACKS,
	"data-ml": DATA_ML_RULE_PACKS,
	"network-edge": INFRA_EDGE_RULE_PACKS
};
const RULE_PACK_CATEGORY_NAMES = Object.keys(RULE_PACK_CATEGORIES);
const DECLARATIVE_RULE_PACKS = Object.values(RULE_PACK_CATEGORIES).flat();
function checkDeclarativeRulePacks(rootDir = REPO_ROOT, options = {}) {
	const packs = options.category ? RULE_PACK_CATEGORIES[options.category] : DECLARATIVE_RULE_PACKS;
	return withRepoFileIndex(rootDir, () => {
		let checkedFiles = 0;
		const violations = [];
		for (const pack of packs) {
			const res = pack.check(rootDir);
			checkedFiles += res.checkedFiles;
			violations.push(...res.violations);
		}
		return {
			ok: violations.length === 0,
			checkedPacks: packs.length,
			...options.category ? { category: options.category } : {},
			checkedFiles,
			violations
		};
	});
}
function runCheckRulePacksCli(args, rootDir = REPO_ROOT) {
	if (args.includes("--list-categories")) {
		console.log(RULE_PACK_CATEGORY_NAMES.join("\n"));
		return 0;
	}
	const rawCategory = readFlagValue(args, "--category");
	if (rawCategory && !Object.hasOwn(RULE_PACK_CATEGORIES, rawCategory)) {
		console.error(`Unknown rule-pack category "${rawCategory}". Available: ${RULE_PACK_CATEGORY_NAMES.join(", ")}`);
		return 1;
	}
	const category = rawCategory;
	const summary = checkDeclarativeRulePacks(rootDir, category ? { category } : {});
	const label = category ? `Declarative rule packs (${category})` : "Declarative rule packs";
	return runSectionCli(label, summary, args);
}
const meta$2 = {
	describe: "Run all 90 declarative config security rule packs across 9 categories in a single repo pass",
	help: "Usage: node rule-packs.mts [--category <name>] [--list-categories] [--json]",
	json: "native",
	mutates: false,
	intents: ["check declarative config rule packs", "run infrastructure security rule packs"]
};
if (isMainModule(import.meta.url)) runMain(runCheckRulePacksCli, meta$2);

const SECRET_FILE_EXT_RE = /\.(?:mts|mjs|ts|js|md|yml|yaml|json)$/u;
const MAX_SCOPED_SECRET_BYTES = 2097152;
function runScopedFileSizes(rootDir, matchedFiles) {
	if (!matchedFiles || matchedFiles.length === 0) return checkFileSizes(rootDir);
	const violations = [];
	for (const rel of matchedFiles) {
		if (!rel.endsWith(".mts") || rel.endsWith(".test.mts") || rel.endsWith(".generated.mts")) continue;
		const abs = path.resolve(rootDir, rel);
		if (!existsSync(abs)) continue;
		const hit = checkFileSizeText(rel, readFileSync(abs, "utf8"));
		if (hit) violations.push(hit);
	}
	return {
		ok: violations.length === 0,
		violations
	};
}
function runScopedSecrets(rootDir, matchedFiles) {
	if (!matchedFiles || matchedFiles.length === 0) return checkSecrets(rootDir);
	const violations = [];
	for (const rel of matchedFiles) {
		if (!SECRET_FILE_EXT_RE.test(rel) || rel.endsWith(".test.mts")) continue;
		const abs = path.resolve(rootDir, rel);
		if (!existsSync(abs) || statSync(abs).size > MAX_SCOPED_SECRET_BYTES) continue;
		violations.push(...scanSecretsText(rel, readFileSync(abs, "utf8")));
	}
	return {
		ok: violations.length === 0,
		violations
	};
}
function runScopedRolldown(rootDir, matchedFiles) {
	if (!matchedFiles || matchedFiles.length === 0) return checkRolldownConfig(rootDir);
	const violations = [];
	for (const rel of matchedFiles) {
		if (!/\.config\.(?:mts|ts|mjs|js)$/u.test(rel)) continue;
		const abs = path.resolve(rootDir, rel);
		if (!existsSync(abs)) continue;
		violations.push(...checkRolldownConfigText(rel, readFileSync(abs, "utf8")));
	}
	return {
		ok: violations.length === 0,
		violations
	};
}
const SCOPED_CHECKS = [
	{
		id: "agents-index",
		group: "pulk",
		repoWide: true,
		matches: (f) => f === "AGENTS.md" || f.startsWith("agents/"),
		run: (rootDir) => checkAgentsIndex(rootDir)
	},
	{
		id: "skills",
		group: "pulk",
		repoWide: true,
		matches: (f) => f.includes("/SKILL.md") || f.startsWith("skills/"),
		run: (rootDir) => checkSkillsCatalog(rootDir)
	},
	{
		id: "workflows",
		group: "ci",
		matches: (f) => f.startsWith(".github/workflows/"),
		run: (rootDir) => checkWorkflows(rootDir)
	},
	{
		id: "package-security",
		group: "security",
		matches: (f) => f === "package.json" || f.endsWith("/package.json"),
		run: (rootDir, files) => checkPackageSecurity(rootDir, files && files.length > 0 ? files : void 0)
	},
	{
		id: "package-scripts",
		group: "js",
		matches: (f) => f === "package.json" || f.endsWith("/package.json"),
		run: (rootDir) => checkPackageScripts(rootDir)
	},
	{
		id: "linter-config",
		group: "js",
		matches: (f) => f === ".oxlintrc.json" || f.startsWith(".config/oxlint"),
		run: (rootDir) => checkLinterConfig(rootDir)
	},
	{
		id: "ast-grep-config",
		group: "js",
		matches: (f) => f === "sgconfig.yml" || f === "sgconfig.yaml" || f.startsWith(".config/ast-grep/"),
		run: (rootDir) => checkAstGrepConfig(rootDir)
	},
	{
		id: "markdownlint-config",
		group: "pulk",
		matches: (f) => f.includes("markdownlint"),
		run: (rootDir) => checkMarkdownlintConfig(rootDir)
	},
	{
		id: "taze-config",
		group: "pulk",
		matches: (f) => f.includes("taze.config") || f.startsWith(".tazerc"),
		run: (rootDir) => checkTazeConfig(rootDir)
	},
	{
		id: "vitest-config",
		group: "js",
		matches: (f) => f.includes("vitest") && f.includes(".config."),
		run: (rootDir) => checkVitestConfig(rootDir)
	},
	{
		id: "rolldown-config",
		group: "js",
		matches: (f) => f.includes("rolldown") || f.includes("rollup"),
		run: (rootDir, files) => runScopedRolldown(rootDir, files)
	},
	{
		id: "tsconfig",
		group: "js",
		matches: (f) => f.includes("tsconfig") && f.endsWith(".json"),
		run: (rootDir, files) => checkTsconfigs(rootDir, files && files.length > 0 ? files : void 0)
	},
	{
		id: "ignore-files",
		group: "pulk",
		matches: (f) => f.endsWith(".gitignore") || f.endsWith(".prettierignore") || f.endsWith(".dockerignore"),
		run: (rootDir) => {
			const a = checkGitignore(rootDir);
			const b = checkPrettierIgnore(rootDir);
			const c = checkDockerignore(rootDir);
			return {
				ok: a.ok && b.ok && c.ok,
				violations: [
					...a.violations,
					...b.violations,
					...c.violations
				]
			};
		}
	},
	{
		id: "docker-hygiene",
		group: "infra",
		repoWide: true,
		matches: (f) => f.includes("Dockerfile"),
		run: (rootDir) => checkDockerHygiene(rootDir)
	},
	{
		id: "workspace-soak",
		group: "security",
		matches: (f) => f === "pnpm-workspace.yaml" || f === "pnpm-lock.yaml",
		run: (rootDir) => checkWorkspaceSoak(rootDir)
	},
	{
		id: "cross-file-parity",
		group: "parity",
		matches: (f) => f === ".npmrc" || f === ".mise.toml" || f === ".node-version" || f === "pnpm-workspace.yaml" || f === ".config/fetch-allowlist.json" || f === ".pulk/scripts/constants/soak.mts",
		run: (rootDir) => checkCrossFileParity(rootDir)
	},
	{
		id: "json-integrity",
		group: "js",
		matches: (f) => f.endsWith(".json"),
		run: (rootDir, files) => checkJsonIntegrity(rootDir, files && files.length > 0 ? files : void 0)
	},
	{
		id: "script-imports",
		group: "pulk",
		matches: (f) => f.endsWith(".mts") && !f.endsWith(".test.mts") && (f.startsWith("scripts/") || f.startsWith(".pulk/scripts/") || f.startsWith("packages/check/") || /^packages\/[^/]+\/scripts\//u.test(f)),
		run: (rootDir, files) => {
			if (!files || files.length === 0) return checkScriptImports(rootDir);
			const violations = [];
			for (const rel of files) {
				const abs = path.resolve(rootDir, rel);
				if (!existsSync(abs)) continue;
				violations.push(...checkScriptImportsText(rootDir, rel, readFileSync(abs, "utf8")).violations);
			}
			return {
				ok: violations.length === 0,
				violations
			};
		}
	},
	{
		id: "file-size",
		group: "pulk",
		matches: (f) => f.startsWith("packages/check/codify/"),
		run: (rootDir, files) => runScopedFileSizes(rootDir, files)
	},
	{
		id: "declarative-packs",
		group: "infra",
		repoWide: true,
		matches: (f) => /(?:sshd_config|ssh_config|redis\.conf|postgresql\.conf|pg_hba\.conf|otel-collector|\.sops\.ya?ml|dbt_project\.yml|profiles\.yml|traefik\.|envoy\.ya?ml|\.sentryclirc|sentry\.properties|datadog\.ya?ml)$/u.test(f),
		run: (rootDir) => checkDeclarativeRulePacks(rootDir)
	},
	{
		id: "timeless-docs",
		group: "pulk",
		matches: (f) => f.endsWith(".md") && !f.endsWith("/CHANGELOG.md") && f !== "CHANGELOG.md" && !f.startsWith("docs/audit/") && (f.startsWith("docs/") || f.startsWith("agents/") || f.startsWith("template/base/universal/docs/") || f.startsWith("template/base/conditional/") && f.includes("/docs/")),
		run: (rootDir, files) => {
			if (!files || files.length === 0) return checkTimelessDocs(rootDir);
			const violations = [];
			for (const rel of files) {
				const abs = path.resolve(rootDir, rel);
				if (!existsSync(abs)) continue;
				violations.push(...checkTimelessDocsText(rel, readFileSync(abs, "utf8")));
			}
			return {
				ok: violations.length === 0,
				violations
			};
		}
	},
	{
		id: "ghcr",
		group: "security",
		matches: isGhcrScannedFile,
		run(rootDir, matchedFiles) {
			if (!matchedFiles || matchedFiles.length === 0) return checkGhcr(rootDir);
			const violations = [];
			for (const rel of matchedFiles) {
				const abs = path.resolve(rootDir, rel);
				if (existsSync(abs)) violations.push(...checkGhcrText(rel, readFileSync(abs, "utf8")));
			}
			return {
				ok: violations.length === 0,
				violations
			};
		}
	},
	{
		id: "secrets",
		group: "security",
		matches: () => true,
		run: (rootDir, files) => runScopedSecrets(rootDir, files)
	}
];
function discoverChangedFiles(rootDir = REPO_ROOT, stagedOnly = false) {
	const res = spawnSync("git", stagedOnly ? [
		"diff",
		"--cached",
		"--name-only",
		"--diff-filter=ACMR"
	] : ["status", "--porcelain"], {
		cwd: rootDir,
		encoding: "utf8"
	});
	if (res.status !== 0 || !res.stdout) return [];
	const files = [];
	for (const rawLine of res.stdout.split("\n")) {
		if (!rawLine.trim()) continue;
		const candidate = stagedOnly ? rawLine.trim() : rawLine.slice(3).trim();
		const clean = candidate.includes(" -> ") ? candidate.split(" -> ").pop() : candidate;
		files.push(toPosix(clean));
	}
	return [...new Set(files)].toSorted();
}
function selectScopedChecks(changedFiles, group) {
	return SCOPED_CHECKS.filter((entry) => {
		if (group && entry.group !== group) return false;
		if (changedFiles.length === 0) return Boolean(group);
		return changedFiles.some((file) => entry.matches(file));
	});
}
function runScopedChecks(rootDir = REPO_ROOT, options = {}) {
	const changedFiles = options.files ? [...options.files].map(toPosix).toSorted() : discoverChangedFiles(rootDir, Boolean(options.stagedOnly));
	const selected = selectScopedChecks(changedFiles, options.group);
	const needsRepoIndex = selected.some((entry) => entry.repoWide);
	const execute = () => selected.map((entry) => {
		const matched = changedFiles.length > 0 ? changedFiles.filter((file) => entry.matches(file)) : void 0;
		const res = entry.run(rootDir, matched);
		return {
			id: entry.id,
			ok: res.ok,
			violations: res.violations.length
		};
	});
	const executedChecks = needsRepoIndex ? withRepoFileIndex(rootDir, execute) : execute();
	return {
		ok: executedChecks.every((item) => item.ok),
		changedFiles,
		executedChecks
	};
}
function runScopedChecksCli(args, rootDir = REPO_ROOT) {
	if (args.includes("--list-checks")) {
		for (const entry of SCOPED_CHECKS) console.log(`${entry.id}\t[${entry.group}]`);
		return 0;
	}
	const filesArg = readFlagValue(args, "--files");
	const groupArg = readFlagValue(args, "--group");
	const stagedOnly = args.includes("--staged");
	const files = filesArg ? filesArg.split(",").map((s) => s.trim()).filter(Boolean) : void 0;
	const summary = runScopedChecks(rootDir, {
		...files ? { files } : {},
		stagedOnly,
		...groupArg ? { group: groupArg } : {}
	});
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Scoped checks passed (${summary.executedChecks.length} check(s) for ${summary.changedFiles.length} changed file(s)).`);
	else for (const item of summary.executedChecks) if (!item.ok) console.error(`FAIL [${item.id}]: ${item.violations} violation(s).`);
	return summary.ok ? 0 : 1;
}
const meta$1 = {
	describe: "Run only code-is-law checks affected by staged or changed files (--staged, --files a,b, --group <g>, --list-checks)",
	help: "Usage: node scoped-runner.mts [--staged] [--files a,b] [--group <group>] [--list-checks] [--json]",
	json: "native",
	mutates: false,
	intents: ["run only code-is-law checks affected by staged or changed files", "run scoped codify checks on changed files"]
};
if (isMainModule(import.meta.url)) runMain(runScopedChecksCli, meta$1);

const meta = {
	describe: "Bundled lightweight code-is-law scoped gate (--staged / --changed-only / --files)",
	help: "Usage: node codify-scoped.generated.mjs [--staged] [--files a,b] [--group <g>] [--list-checks] [--json]",
	json: "native",
	mutates: false,
	intents: ["bundled lightweight code-is-law scoped gate", "run bundled scoped codify checks"]
};
if (isMainModule(import.meta.url, process.argv[1], true)) runMain(runScopedChecksCli, meta);

export { REPO_ROOT, SCOPED_CHECKS, discoverChangedFiles, findRepoRoot, isMainModule, runMain, runScopedChecks, runScopedChecksCli, selectScopedChecks };