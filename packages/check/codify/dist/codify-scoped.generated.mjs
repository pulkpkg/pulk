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
function getGitTrackedFiles(rootDir) {
	return loadGitSnapshot(rootDir)?.trackedFiles;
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
function collectAgentLinkGraphViolations(rootDir, agentsDir, hasAgentsDir, content, indexedDocs, violations) {
	const indexedSet = new Set(indexedDocs);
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
	if (!hasAgentsDir) return;
	const actualDocs = [];
	collectFiles(rootDir, agentsDir, (name) => name.endsWith(".md"), actualDocs);
	for (const relDoc of actualDocs.toSorted()) if (!indexedSet.has(relDoc)) violations.push({
		rule: "orphan-agent-doc",
		path: relDoc,
		message: `Agent doc "${relDoc}" is not indexed in AGENTS.md.`
	});
}
function collectAgentsIndexBodyViolations(content, nonEmptyLines, hasAgentsDir, maxLines, maxBulletChars, violations) {
	const overLineCap = hasAgentsDir && nonEmptyLines > maxLines;
	if (overLineCap) violations.push({
		rule: "agents-index-too-long",
		path: "AGENTS.md",
		message: `AGENTS.md has ${nonEmptyLines} non-empty lines (limit ${maxLines}); move inline rules into agents/*.md.`
	});
	const byteLength = Buffer.byteLength(content, "utf8");
	const overByteCap = byteLength > DEFAULT_MAX_INDEX_BYTES;
	if (overByteCap) violations.push({
		rule: "agents-index-exceeds-byte-cap",
		path: "AGENTS.md",
		message: `AGENTS.md is ${byteLength} bytes (limit ${DEFAULT_MAX_INDEX_BYTES} bytes); keep it a thin index.`
	});
	for (const hit of scanAgentsBulletIndexLines(content, {
		maxBulletChars,
		checkProseParagraphs: !overLineCap && !overByteCap
	})) violations.push({
		rule: hit.rule,
		path: "AGENTS.md",
		line: hit.line,
		message: hit.message
	});
}
function checkAgentsIndex(rootDir = REPO_ROOT, options = {}) {
	const maxLines = options.maxLines ?? 40;
	const maxBulletChars = options.maxBulletChars ?? 340;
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
	if (hasIndex) collectAgentsIndexBodyViolations(content, nonEmptyLines, hasAgentsDir, maxLines, maxBulletChars, violations);
	collectAgentLinkGraphViolations(rootDir, agentsDir, hasAgentsDir, content, indexedDocs, violations);
	for (const upstreamRel of ["template/preset/universal/AGENTS.md", "packages/ai/catalog/guidance/AGENTS.md"]) {
		const upstreamAbs = path.resolve(rootDir, upstreamRel);
		if (!existsSync(upstreamAbs)) continue;
		const upstreamText = readFileSync(upstreamAbs, "utf8");
		const upstreamBytes = Buffer.byteLength(upstreamText, "utf8");
		if (upstreamBytes > 40960) violations.push({
			rule: "agents-index-exceeds-byte-cap",
			path: upstreamRel,
			message: `${upstreamRel} is ${upstreamBytes} bytes (limit ${DEFAULT_MAX_INDEX_BYTES} bytes); keep it a thin index.`
		});
		for (const hit of scanAgentsBulletIndexLines(upstreamText, { maxBulletChars })) violations.push({
			rule: hit.rule,
			path: upstreamRel,
			line: hit.line,
			message: hit.message
		});
	}
	return {
		ok: violations.length === 0,
		present: true,
		nonEmptyLines,
		indexedDocs,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/checks/agents-index.mts --json",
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
const meta$31 = {
	describe: "Verify AGENTS.md stays a thin index with no broken links or orphan agents/*.md docs",
	help: "Usage: node check-agents-index.mts [--max-lines 40] [--json]",
	json: "native",
	intents: ["check agents index"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckAgentsIndexCli, meta$31);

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
const meta$30 = {
	describe: "Validate sgconfig.yml, ast-grep rules, utilities, and rule tests when present",
	help: "Usage: node check-ast-grep-config.mts [--json]",
	json: "native",
	intents: ["check ast grep config"],
	mutates: false,
	replaces: ["ast-grep scan", "ast-grep test"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckAstGrepConfigCli, meta$30);

const CLEAN_BLOB_CACHE_REL = ".cache/codify/clean-blobs.json";
const CLEAN_BLOB_CACHE_VERSION = 1;
const SCRIPT_CATALOG_CACHE_REL = ".cache/codify/script-catalog.json";
const SCRIPT_CATALOG_CACHE_VERSION = 17;
const SKILLS_CACHE_REL = ".cache/codify/skills-cache.json";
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
const meta$29 = {
	describe: "Validate root and .config/ tsconfig files for JSONC syntax and strict TypeScript settings",
	help: "Usage: node check-tsconfig.mts [--json]",
	json: "native",
	intents: ["check tsconfig"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckTsconfigCli, meta$29);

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

const RETIRED_AZURE_BLADE_RE = /Microsoft_Azure_CodeSigning\/CodeSigningMenuBlade/u;
const MUTABLE_OIDC_SUBJECT_RE = /`repo:\$\{[^}]+\}\/\$\{[^}]+\}:environment:\$\{[^}]+\}`/u;
const GH_STDIN_INHERIT_RE = /exec(?:FileSync|Sync)?\(\s*['"]gh['"][\s\S]{0,240}['"]--input['"][\s\S]{0,120}stdio\s*:\s*['"]inherit['"]/u;
const HARDCODED_SIGNING_IDENTITY_RE = new RegExp(`\\b(?:${[
	"jdalton",
	"John-David\\s+Dalton",
	"84GPGTTWR2",
	"M4CF8MMKFD",
	"ffi-pty"
].join("|")})\\b`, "u");
function isBinarySigningScannedFile(relPath) {
	const norm = toPosix(relPath);
	if (norm.includes("/test/") || norm.endsWith(".test.mts")) return false;
	return norm.startsWith(".pulk/scripts/") || norm.startsWith("scripts/") || norm.startsWith(".github/workflows/") || norm.startsWith("docs/") || norm.startsWith("packages/ai/catalog/skills/");
}
function checkBinarySigningSource(relPath, text) {
	const norm = toPosix(relPath);
	const violations = [];
	if (RETIRED_AZURE_BLADE_RE.test(text) && norm !== "packages/check/codify/checks/binary-signing.mts") violations.push({
		file: norm,
		rule: "azure-retired-codesigning-blade",
		message: "Retired Azure CodeSigningMenuBlade URL detected; use #browse/Microsoft.CodeSigning%2FcodeSigningAccounts."
	});
	if (norm === ".pulk/scripts/registry/azure/artifact-signing.mts" && MUTABLE_OIDC_SUBJECT_RE.test(text)) violations.push({
		file: norm,
		rule: "azure-oidc-subject-must-bind-numeric-ids",
		message: "Azure OIDC subject must bind durable @ownerId and @repoId (repo:<owner>@<ownerId>/<repo>@<repoId>:environment:<env>)."
	});
	if (norm.startsWith(".pulk/scripts/registry/") && norm !== ".pulk/scripts/registry/signing-browser.mts" && (text.includes("openSigningBrowserSession(") || text.includes("openSession({")) && (!text.includes("finally") || !text.includes(".close()"))) violations.push({
		file: norm,
		rule: "signing-browser-session-must-close-in-finally",
		message: "Signing driver opening a browser session must close it inside a finally block."
	});
	if ((norm.startsWith(".pulk/scripts/") || norm.startsWith("scripts/")) && GH_STDIN_INHERIT_RE.test(text)) violations.push({
		file: norm,
		rule: "gh-api-stdin-must-pipe",
		message: "gh --input - must pipe stdin rather than using stdio: \"inherit\"."
	});
	if ((norm === ".pulk/scripts/registry/apple/repo-signing.mts" || norm === "packages/ai/catalog/skills/pulk/setting-up-binary-signing/SKILL.md") && !text.includes("DeveloperIDG2CA.cer")) violations.push({
		file: norm,
		rule: "apple-g2-intermediate-ca-documented",
		message: "Apple Developer ID onboarding must reference DeveloperIDG2CA.cer intermediate CA."
	});
	if ((norm.startsWith(".pulk/scripts/registry/") || norm.startsWith(".pulk/scripts/windows/") || norm.startsWith(".pulk/scripts/apple/") || norm.startsWith("packages/ai/catalog/skills/pulk/setting-up-binary-signing/") || norm === "docs/pulk/binary-signing.md") && HARDCODED_SIGNING_IDENTITY_RE.test(text)) violations.push({
		file: norm,
		rule: "no-hardcoded-signing-identities",
		message: "Signing drivers, skills, and docs must not hardcode personal names, usernames, or issued Team/Key IDs."
	});
	if (norm.startsWith(".github/workflows/") && (norm.endsWith(".yml") || norm.endsWith(".yaml"))) {
		if (text.includes(".pulk/scripts/windows/sign.mts") && !text.includes("--dry-run") && (!text.includes("sign-azure-artifact") || !text.includes("id-token: write"))) violations.push({
			file: norm,
			rule: "workflow-signing-environment-binding",
			message: "Workflow running .pulk/scripts/windows/sign.mts must bind environment sign-azure-artifact and id-token: write."
		});
		if (text.includes(".pulk/scripts/apple/ci-sign.mts") && !text.includes("--dry-run") && !text.includes("sign-apple-developer-id")) violations.push({
			file: norm,
			rule: "workflow-signing-environment-binding",
			message: "Workflow running .pulk/scripts/apple/ci-sign.mts must bind environment sign-apple-developer-id."
		});
		const lines = text.split("\n");
		let lastRealSignLine = -1;
		for (let i = 0, { length } = lines; i < length; i += 1) {
			const line = lines[i];
			if ((line.includes(".pulk/scripts/windows/sign.mts") || line.includes(".pulk/scripts/apple/ci-sign.mts")) && !line.includes("--dry-run") && !line.includes("--ad-hoc")) lastRealSignLine = i;
		}
		if (lastRealSignLine >= 0) {
			if (/\bpush:\s*\n\s+branches:/u.test(text) && /github\.event_name\s*==\s*['"]push['"]/u.test(text) && !text.includes("refs/tags/v")) violations.push({
				file: norm,
				rule: "workflow-no-branch-push-signing",
				message: "Workflow must not gate real binary signing on branch push events; use release/tag or explicit publish dispatch, and --ad-hoc/--dry-run on branch pushes."
			});
			const afterSign = lines.slice(lastRealSignLine + 1).join("\n");
			if (!afterSign.includes("native-binaries.mts smoke") && !afterSign.includes("--smoke") && !afterSign.includes("ship-gate.mts") && !afterSign.includes("--help")) violations.push({
				file: norm,
				rule: "workflow-signed-binaries-must-smoke-test",
				message: "Workflow performing real binary signing must run a post-sign smoke test after signing."
			});
		}
	}
	return violations;
}
function collectBinarySigningFiles(rootDir, index) {
	if (index) return [...index.fileSet].filter(isBinarySigningScannedFile).toSorted();
	const files = [];
	for (const relRoot of [
		".pulk/scripts",
		"scripts",
		".github/workflows",
		"docs",
		"packages/ai/catalog/skills"
	]) {
		const abs = path.resolve(rootDir, relRoot);
		if (!existsSync(abs)) continue;
		collectFiles(rootDir, abs, (name) => name.endsWith(".mts") || name.endsWith(".md") || name.endsWith(".yml") || name.endsWith(".yaml"), files);
	}
	return files.filter(isBinarySigningScannedFile).toSorted();
}
function checkBinarySigning(rootDir = REPO_ROOT) {
	const index = getActiveRepoFileIndex(rootDir);
	const files = collectBinarySigningFiles(rootDir, index);
	const cleanScope = openCleanBlobScope(rootDir, index, "binary-signing:1");
	const violations = [];
	for (let i = 0, { length } = files; i < length; i += 1) {
		const rel = files[i];
		if (cleanScope?.isClean(rel)) continue;
		const hits = checkBinarySigningSource(rel, readTextCached(rootDir, rel));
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
function runCheckBinarySigningCli(args, rootDir = REPO_ROOT) {
	const summary = checkBinarySigning(rootDir);
	return runSectionCli("Binary signing", summary, args);
}
const meta$28 = {
	describe: "Enforce Azure Artifact Signing, Apple Developer ID, and GitHub Actions secret invariants",
	help: "Usage: node check-binary-signing.mts [--json]",
	json: "native",
	intents: ["check binary signing invariants", "audit binary signing hygiene"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckBinarySigningCli, meta$28);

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
			fixCommand: "node packages/check/codify/checks/cross-file-parity.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/checks/cross-file-parity.mts",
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
const meta$27 = {
	describe: "Enforce 7 cross-file/cross-repo parity invariants (soak window, Node version, registry, allowlist, lockfile, MCP template refs, external-tools)",
	help: "Usage: node check-cross-file-parity.mts [--json]",
	json: "native",
	intents: ["check cross file parity", "check parity invariants"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckCrossFileParityCli, meta$27);

const FROM_RE = /^FROM\s+(?:--platform=\S+\s+)?(\S+)/iu;
const CURL_PIPE_RE$2 = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/iu;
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
		if (CURL_PIPE_RE$2.test(trimmed)) violations.push({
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
const meta$26 = {
	describe: "Validate Dockerfiles pin base images, avoid curl|sh and hardcoded secrets, and set a non-root USER",
	help: "Usage: node check-docker-hygiene.mts [--json]",
	json: "native",
	intents: ["check docker hygiene"],
	mutates: false,
	replaces: ["hadolint"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckDockerHygieneCli, meta$26);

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
			fixCommand: "node packages/check/codify/checks/dockerignore.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/checks/dockerignore.mts",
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
const meta$25 = {
	describe: "Enforce .dockerignore hygiene (exclude .git/.env, no duplicates, backslashes, or CRLF)",
	help: "Usage: node check-dockerignore.mts [--json]",
	json: "native",
	intents: ["check dockerignore", "enforce .dockerignore hygiene"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckDockerignoreCli, meta$25);

const LIFECYCLE_BOOL_RE = /\blet\s+([a-zA-Z0-9_]*(?:Started|Completed|Finished|Opened|Closed|Settled|Answered|Failed|Entered))\s*(?::\s*boolean\s*)?=\s*(?:false|true)\b/gu;
function checkExplicitStateMachineSource(relPath, text) {
	const violations = [];
	const norm = toPosix(relPath);
	if (norm === ".pulk/scripts/browser/browse/task.mts" && (!text.includes("createStateMachine") || !text.includes("awaiting-handoff") || !text.includes("activeHandoffTab"))) violations.push({
		rule: "unguarded-duplicate-handoff",
		file: norm,
		message: "browse/task.mts must track BrowseTaskState via createStateMachine and guard against duplicate concurrent handoffs."
	});
	if (norm === ".pulk/scripts/registry/npm/npm-browse-identity.mts" && text.includes("task.handoff(") && (!text.includes("handoffCount") || !text.includes("handoff-completed"))) violations.push({
		rule: "unguarded-duplicate-handoff",
		file: norm,
		message: "npm-browse-identity.mts must check task.handoffCount() / task.state() before calling task.handoff()."
	});
	if (!text.includes("createStateMachine")) {
		const names = /* @__PURE__ */ new Set();
		for (const match of text.matchAll(LIFECYCLE_BOOL_RE)) if (match[1]) names.add(match[1]);
		if (names.size >= 2) violations.push({
			rule: "implicit-lifecycle-booleans",
			file: norm,
			message: `Found ${names.size} paired mutable lifecycle booleans (${[...names].join(", ")}) without createStateMachine.`
		});
	}
	return violations;
}
function isExplicitStateMachineTarget(relPath) {
	const norm = toPosix(relPath);
	if (!(norm.endsWith(".mts") || norm.endsWith(".mjs")) || norm.includes("/test/") || norm.startsWith("test/") || norm.includes(".test.") || norm.includes(".generated.") || norm.includes(".validator.")) return false;
	return norm.startsWith("src/") || norm.startsWith(".pulk/scripts/browser/") || norm.startsWith(".pulk/scripts/npm/") || norm.startsWith(".pulk/scripts/registry/npm/") || norm.startsWith(".pulk/scripts/registry/azure/") || norm.startsWith(".pulk/scripts/registry/apple/") || norm.startsWith(".pulk/scripts/windows/") || norm.startsWith(".pulk/scripts/apple/") || norm.startsWith("scripts/publish/");
}
function collectExplicitStateMachineTargets(rootDir, index) {
	const files = [];
	if (index) {
		const candidateBuckets = [
			index.byTopDir.get("src"),
			index.bySubDir.get(".pulk/scripts"),
			index.bySubDir.get("scripts/publish")
		];
		for (const bucket of candidateBuckets) for (const entry of bucket ?? []) if (isExplicitStateMachineTarget(entry.rel)) files.push(entry.rel);
		return files;
	}
	for (const relRoot of [
		"src",
		".pulk/scripts",
		"scripts/publish"
	]) {
		const absRoot = path.resolve(rootDir, relRoot);
		if (!existsSync(absRoot)) continue;
		const collected = [];
		collectFiles(rootDir, absRoot, (name) => name.endsWith(".mts") || name.endsWith(".mjs"), collected);
		files.push(...collected.filter(isExplicitStateMachineTarget));
	}
	return files;
}
function checkExplicitStateMachines(rootDir = REPO_ROOT) {
	const index = getActiveRepoFileIndex(rootDir);
	const files = collectExplicitStateMachineTargets(rootDir, index);
	const cleanScope = openCleanBlobScope(rootDir, index, "explicit-state-machines");
	const violations = [];
	for (let i = 0, { length } = files; i < length; i += 1) {
		const rel = files[i];
		if (cleanScope?.isClean(rel)) continue;
		const fileViolations = checkExplicitStateMachineSource(rel, readTextCached(rootDir, rel));
		if (fileViolations.length === 0) cleanScope?.markClean(rel);
		else violations.push(...fileViolations);
	}
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		checkedFiles: files.length,
		violations
	};
}
function runCheckExplicitStateMachinesCli(args, rootDir = REPO_ROOT) {
	const summary = checkExplicitStateMachines(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Explicit state machines check passed (${summary.checkedFiles} file(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$24 = {
	describe: "Enforce explicit state machines and prevent duplicate Browse handoffs",
	help: "Usage: node check-explicit-state-machines.mts [--json]",
	json: "native",
	intents: ["check explicit state machines", "audit state machines"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckExplicitStateMachinesCli, meta$24);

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
			fixCommand: "node packages/check/codify/checks/file-size.mts --json",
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
const meta$23 = {
	describe: "Enforce 500-line soft cap and 1000-line hard cap on codify TypeScript modules",
	help: "Usage: node check-file-size.mts [--json]",
	json: "native",
	intents: ["check file size"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckFileSizeCli, meta$23);

const CURL_PIPE_RE$1 = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u;
const CONFLICT_RE = /^(?:<<<<<<< |>>>>>>> )/u;
const HTTP_REMOTE_RE = /\bhttp:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu;
const FULL_SHA_RE = /^[a-f0-9]{40}$/u;
const USES_RE = /^\s*(?:-\s*)?uses\s*:\s*['"]?([^'"#\s]+)['"]?/u;
const BARE_HERE_RE = /\[(?:click\s+here|here)\]\(/iu;
const JS_TS_EXT_RE = /\.[cm]?[jt]s$/u;

const SECRET_UNIGNORE_RE = /^!\/?(?:\.env(?:\.(?!example\b|sample\b|template\b)[^\s]*)?|\*\.pem|\*\.key|\*\.p12|\*\.pfx|id_rsa|id_ed25519)$/iu;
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
			fixCommand: "node packages/check/codify/checks/gitignore.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/checks/gitignore.mts",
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
const meta$22 = {
	describe: "Validate .gitignore never un-ignores secrets and covers node_modules/.env when not deny-by-default",
	help: "Usage: node check-gitignore.mts [--json]",
	json: "native",
	intents: ["check gitignore"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckGitignoreCli, meta$22);

const GHCR_SETTINGS_SUFFIX_RE = /https?:\/\/github\.com\/(?:(?:orgs|users)\/[^/\s'")`]+\/packages\/container\/package\/[^/\s'")`]+\/settings|[^/\s'")`]+\/[^/\s'")`]+\/pkgs\/container\/[^/\s'")`]+\/settings)\b/u;
const GHCR_UNESCAPED_NESTED_RE = /https?:\/\/github\.com\/(?:orgs|users)\/[^/\s'")`]+\/packages\/container\/package\/(?!settings\b)[^/\s'")`]+\/(?!settings\b)[^/\s'")`]+/u;
const SCANNED_EXT_RE = /\.(?:mts|ts|mjs|js|md|yml|yaml)$/u;
const WORKFLOW_FILE_RE = /^\.github\/workflows\/.+\.ya?ml$/u;
const ORAS_PUSH_RE = /(?:\boras\b.*\bpush\b|"\$(?:ORAS_BIN|RUNNER_TEMP\/oras)"\s+push\b)/u;
function isGhcrScannedFile(relPath) {
	return SCANNED_EXT_RE.test(relPath) && !relPath.endsWith(".test.mts") && !relPath.includes(".generated.") && relPath !== "packages/check/codify/checks/ghcr.mts";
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
const SCRIPT_META$2 = {
	describe: "checks that GHCR container package URLs and oras push annotations follow Pulk rules",
	help: "Usage: node packages/check/codify/checks/ghcr.mts [--json]",
	intents: ["check ghcr"],
	json: "result",
	mutates: false
};
/* c8 ignore start */
if (isMainModule(import.meta.url)) runMain(() => {
	process.exitCode = runGhcrCli(process.argv.slice(2), REPO_ROOT);
}, SCRIPT_META$2);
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
const meta$21 = {
	describe: "Validate strict JSON syntax and absence of UTF-8 BOMs across root, .config/, data/, and workspace package.json files",
	help: "Usage: node check-json-integrity.mts [--json]",
	json: "native",
	intents: ["check json integrity"],
	mutates: false,
	replaces: ["jq empty"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckJsonIntegrityCli, meta$21);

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
			fixCommand: "node packages/check/codify/checks/linter-config.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/checks/linter-config.mts",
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
const meta$20 = {
	describe: "Enforce oxlint + oxfmt only (no ESLint/Prettier/Biome) and valid .oxlintrc.json/.oxfmtrc.json",
	help: "Usage: node check-linter-config.mts [--json]",
	json: "native",
	intents: ["check linter config", "enforce oxlint + oxfmt only"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckLinterConfigCli, meta$20);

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

const INJECTED_SPANS = [
	"system-reminder",
	"SYSTEM_MESSAGE",
	"agent-message"
].map((name) => ({
	closed: new RegExp(`<${name}(?:\\s[^>]*)?>[\\s\\S]*?</${name}>`, "gu"),
	tail: new RegExp(`<${name}(?:\\s[^>]*)?>[\\s\\S]*$`, "u")
}));

const PR_LINK_ALLOW_FILE_RE = /<!--\s*pr-ref-link:\s*allow-file\s*-->/u;
const PR_LINK_ALLOW_LINE_RE = /<!--\s*pr-ref-link:\s*allow\s*-->/u;
const CHANGELOG_DOC_PATH_RE = /(?:^|\/)CHANGELOG[^/]*\.md$/iu;
const LABELED_TRACKER_HASH_START_RE = /(?:\b(PRs?|pulls?|pull\s+requests?|issues?|stacks?)\s+|\u0001\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+|[&/]\s*))(#\d{1,5})(?![\w#])/giu;
const HASH_LIST_NEXT_RE = /^\s*(?:(?:,\s*|\s+)[\u0001 ]*(?:,\s*)?(?:(?:and|or)\s+)?|(?:and|or|to)\s+|[&/\u2013\u2014-]\s*|\.\.\s*)(#\d{1,5})(?![\w#])/iu;
const BARE_PR_NUM_RE = /(?<![\w/-])((prs?|pull\s+requests?)\s+(\d{1,5}))(?![\w#-]|\.\d)/giu;
const BARE_PR_LIST_NEXT_RE = /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)(\d{1,5})(?![\w#-]|\.\d)/iu;
const DOC_VERB_FRAMED_PR_RE = /\b(?:closes|fixes|resolves|reverts?|cherry[- ]?picked|follow[- ]?up\s+to|(?:added|fixed|introduced|landed|merged|resolved|shipped)\s+in)\s+(#\d{1,5})(?![\w#])/giu;
const CROSS_REPO_PR_RE = /(?<![`\w[/.-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,5})(?![\w#])/gu;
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

const MD_JS_LINK_RE = /\]\(\s*javascript\s*:/iu;
const MD_DATA_HTML_RE = /\]\(\s*data:text\/html\b/iu;
const GFM_ALERT_RE = /^\s*>\s*\[!([A-Za-z]+)\]/u;
const VALID_GFM_ALERTS = /* @__PURE__ */ new Set([
	"NOTE",
	"TIP",
	"IMPORTANT",
	"WARNING",
	"CAUTION"
]);
const MALFORMED_TASK_RE = /^\s*[-*]\s+\[(?:X|\s{2,}|)\]\s/u;
const FENCE_OPEN_RE$1 = /^\s*(`{3,}|~{3,})/u;
function checkUnfencedMarkdownLine(relPath, line, lineNum, violations) {
	if (BARE_HERE_RE.test(line)) violations.push({
		file: relPath,
		line: lineNum,
		rule: "bare-here-link",
		message: "Avoid bare `[here]` or `[click here]` link text; write descriptive link text."
	});
	if (MD_JS_LINK_RE.test(line)) violations.push({
		file: relPath,
		line: lineNum,
		rule: "markdown-javascript-link",
		message: "Markdown `javascript:` link URI is forbidden."
	});
	if (MD_DATA_HTML_RE.test(line)) violations.push({
		file: relPath,
		line: lineNum,
		rule: "markdown-data-html-uri",
		message: "Markdown `data:text/html` link URI is forbidden."
	});
	const alertMatch = GFM_ALERT_RE.exec(line);
	if (alertMatch?.[1] && !VALID_GFM_ALERTS.has(alertMatch[1])) violations.push({
		file: relPath,
		line: lineNum,
		rule: "invalid-gfm-alert",
		message: `Invalid GFM alert "[!${alertMatch[1]}]"; use NOTE, TIP, IMPORTANT, WARNING, or CAUTION.`
	});
	if (MALFORMED_TASK_RE.test(line)) violations.push({
		file: relPath,
		line: lineNum,
		rule: "malformed-task-list",
		message: "Use `- [ ]` or `- [x]` (lowercase x, single space) for Markdown task lists."
	});
}
function checkMarkdownHygieneText(relPath, text) {
	const violations = [];
	const lines = text.split("\n");
	let activeFenceChar = "";
	let activeFenceLen = 0;
	let activeFenceLine = 0;
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const line = lines[index];
		const fenceMatch = FENCE_OPEN_RE$1.exec(line);
		if (fenceMatch?.[1]) {
			const marker = fenceMatch[1];
			const char = marker[0];
			if (!activeFenceChar) {
				activeFenceChar = char;
				activeFenceLen = marker.length;
				activeFenceLine = index + 1;
			} else if (char === activeFenceChar && marker.length >= activeFenceLen && line.trim().length === marker.length) {
				activeFenceChar = "";
				activeFenceLen = 0;
				activeFenceLine = 0;
			}
			continue;
		}
		if (!activeFenceChar) checkUnfencedMarkdownLine(relPath, line, index + 1, violations);
	}
	if (activeFenceChar) violations.push({
		file: relPath,
		line: activeFenceLine,
		rule: "unclosed-code-fence",
		message: `Fenced code block opened at line ${activeFenceLine} is never closed.`
	});
	for (const hit of scanDocUnlinkedPrRefs(relPath, text)) violations.push({
		file: relPath,
		line: hit.line,
		rule: "unlinked-pr-ref",
		message: `Bare PR/issue reference "${hit.ref}" renders as dead text in Markdown docs; link it as ${hit.suggestion}.`
	});
	return violations;
}
function checkMarkdownHygiene(rootDir = REPO_ROOT, relRoots = ["docs", "agents"]) {
	const index = getActiveRepoFileIndex(rootDir);
	const files = [];
	for (const relRoot of relRoots) {
		const absRoot = path.resolve(rootDir, relRoot);
		if (!index && !existsSync(absRoot)) continue;
		collectFiles(rootDir, absRoot, (rel) => rel.endsWith(".md"), files, true);
	}
	const unique = [...new Set(files.map(toPosix))].toSorted();
	const cleanScope = openCleanBlobScope(rootDir, index, "markdown-hygiene");
	const violations = [];
	for (const relFile of unique) {
		if (cleanScope?.isClean(relFile)) continue;
		const hits = checkMarkdownHygieneText(relFile, readTextCached(rootDir, relFile));
		if (hits.length === 0) cleanScope?.markClean(relFile);
		else violations.push(...hits);
	}
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		scannedFiles: unique.length,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/checks/markdown-hygiene.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/checks/markdown-hygiene.mts",
					"--json"
				],
				safe: false
			},
			...v
		}))
	};
}
function runCheckMarkdownHygieneCli(args, rootDir = REPO_ROOT) {
	const summary = checkMarkdownHygiene(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Markdown hygiene check passed (${summary.scannedFiles} file(s) scanned).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$19 = {
	describe: "Scan docs/ and agents/ markdown for unclosed code fences and bare [here] links",
	help: "Usage: node check-markdown-hygiene.mts [--json]",
	json: "native",
	intents: ["check markdown hygiene"],
	mutates: false,
	replaces: ["markdownlint"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckMarkdownHygieneCli, meta$19);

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
const meta$18 = {
	describe: "Enforce markdownlint config hygiene (defaults, MD033 HTML allowlist, MD041, customRules paths)",
	help: "Usage: node check-markdownlint-config.mts [--json]",
	json: "native",
	intents: ["check markdownlint config", "enforce markdownlint config hygiene"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckMarkdownlintConfigCli, meta$18);

const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/u;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]s$/u;
const PACKAGE_ROOT_ENTRY_RE = /^packages\/(?:pasta\/packages\/.+|[^/]+\/(?:src\/)?index\.[cm]?[jt]s)$/u;
const PASTA_FACADE_PREFIXES = ["packages/pasta/src/", "packages/pasta/codemods/source/"];
const ALLOWED_FACADE_PATHS = /* @__PURE__ */ new Set([
	".pulk/scripts/publish-shared.mts",
	".pulk/scripts/cover/v8.mts",
	"packages/ai/catalog/hooks/pulk/shared/excluded-entry.mts",
	"packages/ai/catalog/hooks/pulk/shared/normalize-path.mts"
]);
const REEXPORT_STMT_RE = /^export\s+(?:type\s+)?(?:\*(?:\s+as\s+[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*)?|\{[^}]*\})\s+from\s+(?:'[^'\n]+'|"[^"\n]+")\s*;?\s*/u;
function consumeQuotedLiteral(source, start, quote) {
	let out = quote;
	let index = start + 1;
	const len = source.length;
	while (index < len) {
		const cur = source[index];
		out += cur;
		index += 1;
		if (cur === "\\" && index < len) {
			out += source[index];
			index += 1;
			continue;
		}
		if (cur === quote) break;
	}
	return {
		text: out,
		nextIndex: index
	};
}
function skipBlockComment(source, start) {
	let index = start + 2;
	const len = source.length;
	while (index < len && !(source[index] === "*" && source[index + 1] === "/")) index += 1;
	return index + 2;
}
function stripComments(source) {
	let out = "";
	let index = 0;
	const len = source.length;
	while (index < len) {
		const ch = source[index];
		const next = source[index + 1];
		if (ch === "'" || ch === "\"" || ch === "`") {
			const lit = consumeQuotedLiteral(source, index, ch);
			out += lit.text;
			index = lit.nextIndex;
			continue;
		}
		if (ch === "/" && next === "/") {
			const nl = source.indexOf("\n", index + 2);
			index = nl === -1 ? len : nl;
			continue;
		}
		if (ch === "/" && next === "*") {
			index = skipBlockComment(source, index);
			out += " ";
			continue;
		}
		out += ch;
		index += 1;
	}
	return out;
}
function skipLeadingWhitespaceAndComments(source, start) {
	let index = start;
	const len = source.length;
	while (index < len) {
		const ch = source[index];
		if (ch === " " || ch === "	" || ch === "\n" || ch === "\r" || ch === "\v" || ch === "\f" || ch === "\uFEFF") {
			index += 1;
			continue;
		}
		if (ch === "/" && source[index + 1] === "/") {
			const nl = source.indexOf("\n", index + 2);
			index = nl === -1 ? len : nl + 1;
			continue;
		}
		if (ch === "/" && source[index + 1] === "*") {
			index = skipBlockComment(source, index);
			continue;
		}
		break;
	}
	return index;
}
function skipLeadingDirectives(source, start) {
	let pos = skipLeadingWhitespaceAndComments(source, start);
	while (pos < source.length && (source[pos] === "'" || source[pos] === "\"")) {
		const quote = source[pos];
		const end = source.indexOf(quote, pos + 1);
		const nl = source.indexOf("\n", pos + 1);
		if (end === -1 || nl !== -1 && nl < end) break;
		pos = skipLeadingWhitespaceAndComments(source, end + 1);
		if (source[pos] === ";") pos = skipLeadingWhitespaceAndComments(source, pos + 1);
	}
	return pos;
}
function isPureBarrelSource(source) {
	if (!source.includes("export") || !source.includes("from")) return false;
	let pos = 0;
	if (source.startsWith("#!")) {
		const nl = source.indexOf("\n");
		pos = nl === -1 ? source.length : nl + 1;
	}
	pos = skipLeadingDirectives(source, pos);
	if (!source.startsWith("export", pos)) return false;
	let afterExport = skipLeadingWhitespaceAndComments(source, pos + 6);
	if (afterExport === pos + 6) return false;
	if (source.startsWith("type", afterExport)) {
		const afterType = skipLeadingWhitespaceAndComments(source, afterExport + 4);
		if (afterType > afterExport + 4) afterExport = afterType;
	}
	const nextChar = source[afterExport];
	if (nextChar !== "*" && nextChar !== "{") return false;
	let rest = stripComments(source.slice(pos)).trimStart();
	let reexportCount = 0;
	while (rest.length > 0) {
		const match = REEXPORT_STMT_RE.exec(rest);
		if (!match) return false;
		reexportCount += 1;
		rest = rest.slice(match[0].length).trimStart();
	}
	return reexportCount > 0;
}
function firstExportLine(source) {
	const lines = source.split("\n");
	for (let i = 0, { length } = lines; i < length; i += 1) if (/^\s*export\b/u.test(lines[i])) return i + 1;
	return 1;
}
function collectManifestTargets(relDir, value, out) {
	if (typeof value === "string") {
		const joined = toPosix(path.posix.normalize(path.posix.join(relDir, value)));
		out.add(joined);
		if (joined.includes("/dist/")) for (const candidate of [joined.replace("/dist/", "/"), joined.replace("/dist/", "/src/")]) {
			out.add(candidate);
			out.add(candidate.replace(/\.[cm]?js$/u, ".mts"));
			out.add(candidate.replace(/\.[cm]?js$/u, ".ts"));
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectManifestTargets(relDir, item, out);
		return;
	}
	if (value && typeof value === "object") for (const nested of Object.values(value)) collectManifestTargets(relDir, nested, out);
}
function collectPackageEntrypoints(rootDir, manifestRelPaths) {
	const entrypoints = /* @__PURE__ */ new Set();
	for (const relManifest of manifestRelPaths) try {
		const parsed = JSON.parse(readTextCached(rootDir, relManifest));
		const relDir = path.posix.dirname(relManifest);
		for (const key of [
			"main",
			"module",
			"types",
			"bin",
			"exports"
		]) collectManifestTargets(relDir, parsed[key], entrypoints);
	} catch {}
	return entrypoints;
}
function isAllowedBarrelRelPath(relPath, packageEntrypoints) {
	const normalized = toPosix(relPath);
	if (DECLARATION_FILE_RE.test(normalized)) return true;
	if (PACKAGE_ROOT_ENTRY_RE.test(normalized)) return true;
	if (ALLOWED_FACADE_PATHS.has(normalized)) return true;
	for (const prefix of PASTA_FACADE_PREFIXES) if (normalized.startsWith(prefix)) return true;
	return packageEntrypoints.has(normalized);
}
function checkBarrelFileText(relPath, text, packageEntrypoints = /* @__PURE__ */ new Set()) {
	if (isAllowedBarrelRelPath(relPath, packageEntrypoints)) return [];
	if (!isPureBarrelSource(text)) return [];
	return [{
		file: toPosix(relPath),
		line: firstExportLine(text),
		rule: "no-barrel-file",
		message: "Avoid internal barrel files that only re-export from other modules; import leaf modules directly (or name CLI entrypoints `run.mts`)."
	}];
}
function isCandidateSourceFile(rel) {
	if (!JS_TS_EXT_RE.test(rel)) return false;
	if (DECLARATION_FILE_RE.test(rel) || TEST_FILE_RE.test(rel)) return false;
	if (rel.includes("/dist/") || rel.includes("/build/") || rel.includes("/node_modules/")) return false;
	return true;
}
function collectBarrelScanInputs(rootDir, relRoots, hasIndex) {
	const sourceFiles = [];
	const manifests = [];
	if (existsSync(path.join(rootDir, "package.json"))) manifests.push("package.json");
	for (const relRoot of relRoots) {
		const absRoot = path.resolve(rootDir, relRoot);
		if (!hasIndex && !existsSync(absRoot)) continue;
		collectFiles(rootDir, absRoot, isCandidateSourceFile, sourceFiles, true);
		collectFiles(rootDir, absRoot, (rel) => path.posix.basename(rel) === "package.json" && !rel.includes("/node_modules/"), manifests, true);
	}
	return {
		sourceFiles: [...new Set(hasIndex ? sourceFiles : sourceFiles.map(toPosix))].toSorted(),
		manifests: [...new Set(hasIndex ? manifests : manifests.map(toPosix))].toSorted()
	};
}
function checkNoBarrelFiles(rootDir = REPO_ROOT, relRoots = [
	"src",
	"scripts",
	"packages",
	".pulk/scripts"
]) {
	const index = getActiveRepoFileIndex(rootDir);
	const { sourceFiles, manifests } = collectBarrelScanInputs(rootDir, relRoots, Boolean(index));
	let packageEntrypoints;
	const cleanScope = openCleanBlobScope(rootDir, index, "no-barrel-files");
	const violations = [];
	for (const relFile of sourceFiles) {
		if (cleanScope?.isClean(relFile)) continue;
		packageEntrypoints ??= collectPackageEntrypoints(rootDir, manifests);
		if (isAllowedBarrelRelPath(relFile, packageEntrypoints)) continue;
		const hits = checkBarrelFileText(relFile, readTextCached(rootDir, relFile), packageEntrypoints);
		if (hits.length === 0) cleanScope?.markClean(relFile);
		else violations.push(...hits);
	}
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		scannedFiles: sourceFiles.length,
		violations
	};
}
function runCheckNoBarrelFilesCli(args, rootDir = REPO_ROOT) {
	const summary = checkNoBarrelFiles(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`No internal barrel files found (${summary.scannedFiles} source files checked).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const SCRIPT_META$1 = {
	describe: "Forbid internal barrel files that only re-export from other modules across src/, scripts/, packages/, and .pulk/scripts/",
	help: "Usage: node check-no-barrel-files.mts [--json]",
	json: "native",
	intents: ["check no barrel files"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(() => runCheckNoBarrelFilesCli(process.argv.slice(2)), SCRIPT_META$1);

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
const meta$17 = {
	describe: "Verify package.json node script paths exist on disk and bin targets have node shebangs",
	help: "Usage: node check-package-scripts.mts [--json]",
	json: "native",
	intents: ["check package scripts"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckPackageScriptsCli, meta$17);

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
const meta$16 = {
	describe: "Audit package.json manifests for suspicious install hooks, plaintext metadata URLs, and bundledDependencies",
	help: "Usage: node check-package-security.mts [--json]",
	json: "native",
	intents: ["check package security"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckPackageSecurityCli, meta$16);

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
			fixCommand: "node packages/check/codify/checks/prettier-ignore.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/checks/prettier-ignore.mts",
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
const meta$15 = {
	describe: "Enforce .prettierignore hygiene (no catch-all globs, duplicates, backslashes, CRLF, or unanchored .config/ globs)",
	help: "Usage: node check-prettier-ignore.mts [--json]",
	json: "native",
	intents: ["check prettier ignore", "enforce .prettierignore hygiene"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckPrettierIgnoreCli, meta$15);

const DEFAULT_MAX_SHELL_LINES = 6;
const DEFAULT_SKILL_MAX_SHELL_LINES = 3;
const SHELL_LANGS = /* @__PURE__ */ new Set([
	"bash",
	"sh",
	"shell",
	"zsh"
]);
const ALLOW_DIRECTIVE = /<!--\s*codify:\s*(?:allow-shell|illustrative)\s*-->/u;
const SKILL_MD_PATH_RE = /(?:^|\/)skills\/|(?:^|\/)SKILL\.md$/u;
function isSkillMarkdownPath(file) {
	return SKILL_MD_PATH_RE.test(file.replaceAll("\\", "/"));
}
const LOOP_PATTERN = /\b(?:for|while)\s+[^\n]+(?:\n\s*|;\s*)do\b/u;
const EVAL_PATTERN = /\b(?:node|python3?|perl|ruby|bash|sh|zsh)\s+(?:-e|--eval|-c)\s+/u;
const HEREDOC_PATTERN = /\b(?:node|python3?|bash|sh|zsh|ruby|perl)\b[^\n]*<<-?\s*['"]?[A-Za-z0-9_]+['"]?/u;
const FORBIDDEN_PROSE_RUNNER_PATTERN = /(?:^|[;&|(]\s*)(?:(?:npx|tsx|ts-node|corepack)\b|pnpm\s+dlx\b|rg\b[^\n;&|]*\s-[a-zA-Z]*r[a-zA-Z]+)|\bnode\b[^\n;&|]*--experimental-strip-types\b/mu;
const RAW_PROSE_SHELL_RECIPE_PATTERN = /(?:\bCARGO_(?:TARGET_DIR|PROFILE_[A-Z0-9_]+)=\S+[^\n]*\bcargo\b|\bcargo\s+rustc\b[^\n]*-C(?:link-arg|profile-use|target-cpu)=|-Clink-arg=-Wl,)/u;
function evaluateShellBlock(file, startLine, bodyLines, maxLines) {
	const commandLines = bodyLines.filter((line) => {
		const trimmed = line.trim();
		return trimmed.length > 0 && !trimmed.startsWith("#");
	});
	const joined = commandLines.join("\n");
	if (EVAL_PATTERN.test(joined)) return {
		file,
		line: startLine,
		rule: "inline-eval-recipe",
		commandLines: commandLines.length,
		message: "Markdown shell block embeds an inline eval command; move it to a committed .mts script."
	};
	if (HEREDOC_PATTERN.test(joined)) return {
		file,
		line: startLine,
		rule: "inline-heredoc-recipe",
		commandLines: commandLines.length,
		message: "Markdown shell block embeds an inline heredoc script; move it to a committed .mts script."
	};
	if (LOOP_PATTERN.test(joined)) return {
		file,
		line: startLine,
		rule: "inline-shell-loop",
		commandLines: commandLines.length,
		message: "Markdown shell block embeds a shell loop; move imperative logic into a committed .mts script."
	};
	if (FORBIDDEN_PROSE_RUNNER_PATTERN.test(joined)) return {
		file,
		line: startLine,
		rule: "forbidden-prose-runner",
		commandLines: commandLines.length,
		message: "Markdown shell block uses a forbidden runner (npx/pnpm dlx/tsx/ts-node/corepack/--experimental-strip-types/rg -r...); use pnpm scripts or native node .mts."
	};
	if (RAW_PROSE_SHELL_RECIPE_PATTERN.test(joined)) return {
		file,
		line: startLine,
		rule: "raw-shell-prose-recipe",
		commandLines: commandLines.length,
		message: "Markdown shell block embeds a raw multi-flag build/linker recipe; wrap it in a committed .mts script."
	};
	if (commandLines.length > maxLines) return {
		file,
		line: startLine,
		rule: "long-shell-recipe",
		commandLines: commandLines.length,
		message: `Markdown shell block has ${commandLines.length} command lines (limit ${maxLines}); move it into a committed .mts script.`
	};
}
function checkInlineProseLine(file, line, prevLine, lineNumber) {
	if (ALLOW_DIRECTIVE.test(line) || ALLOW_DIRECTIVE.test(prevLine) || !RAW_PROSE_SHELL_RECIPE_PATTERN.test(line)) return;
	return {
		file,
		line: lineNumber,
		rule: "raw-shell-prose-recipe",
		commandLines: 1,
		message: "Prose line embeds a raw multi-flag shell recipe; wrap it in a committed .mts script and invoke that script instead."
	};
}
function matchFenceClose(trimmed, fenceChar, fenceLen) {
	if (trimmed.charCodeAt(0) !== (fenceChar === "`" ? 96 : 126)) return false;
	const closeMatch = fenceChar === "`" ? /^(`{3,})\s*$/u.exec(trimmed) : /^(~{3,})\s*$/u.exec(trimmed);
	return Boolean(closeMatch && closeMatch[1].length >= fenceLen);
}
const SHELL_FENCE_PREFILTER_RE = /(?:`{3,}|~{3,})(?:bash|sh|shell|zsh)\s*(?:\r?\n|$)/iu;
function scanMarkdownText(file, text, maxLines) {
	const effectiveMaxLines = maxLines ?? (isSkillMarkdownPath(file) ? 3 : 6);
	if (!SHELL_FENCE_PREFILTER_RE.test(text) && !RAW_PROSE_SHELL_RECIPE_PATTERN.test(text)) return [];
	const lines = text.split("\n");
	const violations = [];
	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	let fenceLang = "";
	let fenceStartLine = 0;
	let fenceAllowed = false;
	let buffer = [];
	for (let index = 0, { length } = lines; index < length; index += 1) {
		const line = lines[index];
		const trimmed = line.trim();
		if (!inFence) {
			const prevLine = index > 0 ? lines[index - 1].trim() : "";
			const prevNonEmpty = prevLine || (index > 1 ? lines[index - 2].trim() : "");
			const open = trimmed.startsWith("`") || trimmed.startsWith("~") ? /^(`{3,}|~{3,})([a-zA-Z0-9_-]*)\s*$/u.exec(trimmed) : null;
			if (open) {
				inFence = true;
				fenceChar = open[1][0];
				fenceLen = open[1].length;
				fenceLang = open[2].toLowerCase();
				fenceStartLine = index + 1;
				fenceAllowed = ALLOW_DIRECTIVE.test(prevNonEmpty);
				buffer = [];
			} else {
				const inlineHit = checkInlineProseLine(file, line, prevLine, index + 1);
				if (inlineHit) violations.push(inlineHit);
			}
			continue;
		}
		if (matchFenceClose(trimmed, fenceChar, fenceLen)) {
			if (SHELL_LANGS.has(fenceLang) && !fenceAllowed) {
				const hit = evaluateShellBlock(file, fenceStartLine, buffer, effectiveMaxLines);
				if (hit) violations.push(hit);
			}
			inFence = false;
			fenceLang = "";
			buffer = [];
			continue;
		}
		buffer.push(line);
	}
	return violations;
}
const DEFAULT_PROSE_RECIPE_ROOTS = [
	"skills",
	"agents",
	".agents",
	"packages/ai/catalog/skills",
	"template/base/universal/docs"
];
function collectProseMarkdownFiles(rootDir, roots) {
	const index = getActiveRepoFileIndex(rootDir);
	const files = [];
	for (const rel of roots) {
		const abs = path.resolve(rootDir, rel);
		const isDir = existsSync(abs) && statSync(abs).isDirectory();
		if (rel.endsWith(".md") && !isDir) {
			if (index ? index.fileSet.has(rel) : existsSync(abs)) files.push(toPosix(path.relative(rootDir, abs)));
			continue;
		}
		if (!index && !existsSync(abs)) continue;
		collectFiles(rootDir, abs, (name) => name.endsWith(".md"), files);
	}
	return files.toSorted();
}
function scanProseRecipes(rootDir = REPO_ROOT, options = {}) {
	const maxLines = options.maxLines;
	const roots = options.paths ?? DEFAULT_PROSE_RECIPE_ROOTS;
	const index = getActiveRepoFileIndex(rootDir);
	const sortedFiles = collectProseMarkdownFiles(rootDir, roots);
	const cleanScope = maxLines === void 0 ? openCleanBlobScope(rootDir, index, "prose-recipes:8") : void 0;
	const violations = [];
	for (const relFile of sortedFiles) {
		if (cleanScope?.isClean(relFile)) continue;
		const hits = scanMarkdownText(relFile, readTextCached(rootDir, relFile), maxLines);
		if (hits.length === 0) cleanScope?.markClean(relFile);
		else violations.push(...hits);
	}
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		scannedFiles: sortedFiles.length,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/checks/prose-recipes.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/checks/prose-recipes.mts",
					"--json"
				],
				safe: false
			},
			...v
		}))
	};
}
function runCheckProseRecipesCli(args, rootDir = REPO_ROOT) {
	const maxLinesRaw = readFlagValue(args, "--max-lines");
	const maxLines = maxLinesRaw ? Number.parseInt(maxLinesRaw, 10) : void 0;
	const pathsRaw = readFlagValue(args, "--paths");
	const defaultPaths = args.includes("--include-docs") ? [...DEFAULT_PROSE_RECIPE_ROOTS, "docs"] : [...DEFAULT_PROSE_RECIPE_ROOTS];
	const summary = scanProseRecipes(rootDir, {
		maxLines,
		paths: pathsRaw ? pathsRaw.split(",").map((entry) => entry.trim()).filter(Boolean) : defaultPaths
	});
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Prose-vs-code check passed (${summary.scannedFiles} markdown file(s) scanned).`);
	else for (const violation of summary.violations) console.error(`${violation.file}:${violation.line} [${violation.rule}] ${violation.message}`);
	return summary.ok ? 0 : 1;
}
const meta$14 = {
	describe: "Flag long imperative shell recipes in agent/skill markdown files",
	help: "Usage: node packages/check/codify/checks/prose-recipes.mts [--paths a,b] [--include-docs] [--max-lines 6] [--json]",
	json: "native",
	intents: ["check prose recipes", "flag long imperative shell recipes in agent/skill markdown files"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckProseRecipesCli, meta$14);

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
const meta$13 = {
	describe: "Enforce Rolldown/Rollup bundler config and plugin filter regex hygiene (rolldown#12240)",
	help: "Usage: node check-rolldown-config.mts [--json]",
	json: "native",
	intents: ["check rolldown config"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckRolldownConfigCli, meta$13);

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

const DEFAULT_CATALOG_PATH = "data/codify/catalog.generated.json";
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
	for (const relRoot of roots) collectFiles(rootDir, path.join(rootDir, relRoot), (name) => name.endsWith(".mts") && !name.endsWith(".test.mts"), files, true, skipDirsForCatalogRoot$1(relRoot));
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
const meta$12 = {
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
if (isMainModule(import.meta.url)) runMain(runCatalogCli, meta$12);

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
			fixCommand: "node packages/check/codify/checks/script-imports.mts --json",
			fix: {
				command: [
					"node",
					"packages/check/codify/checks/script-imports.mts",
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
const meta$11 = {
	describe: "Verify all static relative imports in cataloged .mts scripts resolve to existing files on disk",
	help: "Usage: node packages/check/codify/checks/script-imports.mts [--json]",
	json: "native",
	mutates: false,
	intents: ["check broken script imports", "verify relative imports across catalog scripts"],
	replaces: ["find broken imports"]
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckScriptImportsCli, meta$11);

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
const meta$10 = {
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
if (isMainModule(import.meta.url)) runMain(runCheckSecretsCli, meta$10);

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
const meta$9 = {
	describe: "Verify SKILL.md frontmatter, mcp-expose/internal consistency, symlink absence, and relative links",
	help: "Usage: node check-skills.mts [--roots a,b] [--json]",
	json: "native",
	intents: ["check skills"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckSkillsCli, meta$9);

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
const meta$8 = {
	describe: "Enforce taze config hygiene (no root auto-discovered config, non-interactive, positive maturityPeriod/timeout)",
	help: "Usage: node check-taze-config.mts [--json]",
	json: "native",
	intents: ["check taze config", "enforce taze config hygiene"],
	mutates: false
};
if (isMainModule(import.meta.url)) runMain(runCheckTazeConfigCli, meta$8);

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
			fixCommand: "node packages/check/codify/checks/timeless-docs.mts --fix",
			fix: {
				command: [
					"node",
					"packages/check/codify/checks/timeless-docs.mts",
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
const meta$7 = {
	describe: "Block dated entries, implementation-stage phase/wave/tier labels, rollout vN tags, and shipped phrasing in docs (supports --fix)",
	help: "Usage: node check-timeless-docs.mts [--paths a,b] [--fix] [--dry-run] [--json]",
	json: "native",
	intents: ["check timeless docs"],
	mutates: false
};
/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) runMain(runCheckTimelessDocsCli, meta$7);

const DEFAULT_UPSTREAM_CONFIG_REL = ".config/upstream.json";
const DEFAULT_UPSTREAM_BACKLOG_REL = "data/upstream/backlog.json";
const DEFAULT_UPSTREAM_BUDGET_REL = "data/upstream/budget.json";
const UPSTREAM_STATUS_SET = /* @__PURE__ */ new Set([
	"untried",
	"adopted",
	"adapted",
	"beaten",
	"rejected",
	"not-applicable"
]);
const UPSTREAM_LENS_SET = /* @__PURE__ */ new Set([
	"perf",
	"features",
	"issues",
	"parity"
]);
const UPSTREAM_TIER_SET = /* @__PURE__ */ new Set([
	"P0",
	"P1",
	"P2",
	"P3"
]);
function isObj(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function tierForScore(score) {
	if (score >= 82) return "P0";
	if (score >= 68) return "P1";
	if (score >= 50) return "P2";
	return "P3";
}
function validateConfigSources(relPath, sources, violations) {
	if (!Array.isArray(sources)) {
		violations.push({
			file: relPath,
			rule: "invalid-upstream-config",
			message: `Config "${relPath}" must define a "sources" array.`
		});
		return;
	}
	for (const src of sources) if (!isObj(src) || typeof src["key"] !== "string" || !src["key"].trim() || typeof src["repo"] !== "string" || !/^[^/\s]+\/[^/\s]+$/u.test(src["repo"])) violations.push({
		file: relPath,
		rule: "invalid-upstream-config",
		message: `Config "${relPath}" has an invalid source entry (expected key and owner/repo).`
	});
}
function validateConfigRouting(relPath, routing, violations) {
	if (!Array.isArray(routing)) return;
	for (const rule of routing) {
		if (!isObj(rule) || typeof rule["pattern"] !== "string") {
			violations.push({
				file: relPath,
				rule: "invalid-upstream-config",
				message: `Config "${relPath}" routing rule must include a string pattern.`
			});
			continue;
		}
		try {
			if (!rule["pattern"].trim()) {
				violations.push({
					file: relPath,
					rule: "invalid-upstream-config",
					message: `Config "${relPath}" routing pattern must be non-empty.`
				});
				continue;
			}
			RegExp(rule["pattern"], "iu");
		} catch (error) {
			violations.push({
				file: relPath,
				rule: "invalid-upstream-config",
				message: `Config "${relPath}" has invalid routing regex "${rule["pattern"]}": ${String(error)}`
			});
		}
	}
}
function validateUpstreamConfigText(relPath, rawText) {
	const violations = [];
	let parsed;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		violations.push({
			file: relPath,
			rule: "invalid-upstream-config",
			message: `Invalid JSON in "${relPath}": ${String(error)}`
		});
		return {
			violations,
			backlogPath: DEFAULT_UPSTREAM_BACKLOG_REL,
			budgetPath: DEFAULT_UPSTREAM_BUDGET_REL
		};
	}
	if (!isObj(parsed) || parsed["schemaVersion"] !== 1) {
		violations.push({
			file: relPath,
			rule: "invalid-upstream-config",
			message: `Config "${relPath}" must be an object with schemaVersion: 1.`
		});
		return {
			violations,
			backlogPath: DEFAULT_UPSTREAM_BACKLOG_REL,
			budgetPath: DEFAULT_UPSTREAM_BUDGET_REL
		};
	}
	if (parsed["cadence"] !== void 0 && parsed["cadence"] !== "weekly") violations.push({
		file: relPath,
		rule: "invalid-upstream-config",
		message: `Config "${relPath}" cadence must be "weekly".`
	});
	if (parsed["defaultWindowDays"] !== void 0 && (typeof parsed["defaultWindowDays"] !== "number" || !Number.isInteger(parsed["defaultWindowDays"]) || parsed["defaultWindowDays"] <= 0)) violations.push({
		file: relPath,
		rule: "invalid-upstream-config",
		message: `Config "${relPath}" defaultWindowDays must be a positive integer.`
	});
	validateConfigSources(relPath, parsed["sources"], violations);
	validateConfigRouting(relPath, parsed["routing"], violations);
	return {
		violations,
		backlogPath: typeof parsed["backlogPath"] === "string" && parsed["backlogPath"].trim() ? toPosix(parsed["backlogPath"]) : DEFAULT_UPSTREAM_BACKLOG_REL,
		budgetPath: typeof parsed["budgetPath"] === "string" && parsed["budgetPath"].trim() ? toPosix(parsed["budgetPath"]) : DEFAULT_UPSTREAM_BUDGET_REL
	};
}
function tallyUntriedPerf(status, tier, lenses, untriedPerf) {
	if (status !== "untried" || !lenses.includes("perf")) return;
	untriedPerf.total += 1;
	if (tier === "P0") untriedPerf.p0 += 1;
	else if (tier === "P1") untriedPerf.p1 += 1;
	else if (tier === "P2") untriedPerf.p2 += 1;
}
function validateBacklogStatusAndLenses(relPath, id, status, lenses, violations) {
	if (!UPSTREAM_STATUS_SET.has(status) || lenses.length === 0 || lenses.some((l) => !UPSTREAM_LENS_SET.has(String(l)))) violations.push({
		file: relPath,
		rule: "invalid-upstream-backlog",
		message: `Backlog "${relPath}" item "${id}" has invalid status or lenses.`
	});
}
function validateBacklogEntry(relPath, rawItem, seenIds, prevScore, violations, untriedPerf) {
	const id = String(rawItem["id"] ?? "");
	if (id !== `${String(rawItem["repo"] ?? "")}#${Number(rawItem["number"])}` || seenIds.has(id)) violations.push({
		file: relPath,
		rule: "invalid-upstream-backlog",
		message: `Backlog "${relPath}" has invalid or duplicate item id "${id}".`
	});
	seenIds.add(id);
	const score = Number(rawItem["rankScore"]);
	const tier = String(rawItem["tier"] ?? "");
	const status = String(rawItem["status"] ?? "");
	const lenses = Array.isArray(rawItem["lenses"]) ? rawItem["lenses"] : [];
	if (!Number.isFinite(score) || score < 0 || score > 100 || !UPSTREAM_TIER_SET.has(tier) || tier !== tierForScore(score)) violations.push({
		file: relPath,
		rule: "invalid-upstream-backlog",
		message: `Backlog "${relPath}" item "${id}" has invalid rankScore/tier (${String(score)}/${tier}).`
	});
	if (score > prevScore) violations.push({
		file: relPath,
		rule: "invalid-upstream-backlog",
		message: `Backlog "${relPath}" is not sorted by rankScore descending at "${id}".`
	});
	validateBacklogStatusAndLenses(relPath, id, status, lenses, violations);
	tallyUntriedPerf(status, tier, lenses, untriedPerf);
	return score;
}
function validateUpstreamBacklogText(relPath, rawText) {
	const violations = [];
	const untriedPerf = {
		p0: 0,
		p1: 0,
		p2: 0,
		total: 0
	};
	let parsed;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		violations.push({
			file: relPath,
			rule: "invalid-upstream-backlog",
			message: `Invalid JSON in "${relPath}": ${String(error)}`
		});
		return {
			violations,
			untriedPerf
		};
	}
	if (!isObj(parsed) || parsed["schemaVersion"] !== 1 || !Array.isArray(parsed["items"])) {
		violations.push({
			file: relPath,
			rule: "invalid-upstream-backlog",
			message: `Backlog "${relPath}" must be an object with schemaVersion: 1 and an "items" array.`
		});
		return {
			violations,
			untriedPerf
		};
	}
	const seenIds = /* @__PURE__ */ new Set();
	let prevScore = Number.POSITIVE_INFINITY;
	for (const rawItem of parsed["items"]) {
		if (!isObj(rawItem)) {
			violations.push({
				file: relPath,
				rule: "invalid-upstream-backlog",
				message: `Backlog "${relPath}" contains a non-object item.`
			});
			continue;
		}
		prevScore = validateBacklogEntry(relPath, rawItem, seenIds, prevScore, violations, untriedPerf);
	}
	return {
		violations,
		untriedPerf
	};
}
function validateUpstreamBudgetText(relPath, rawText, untriedPerf) {
	const violations = [];
	let parsed;
	try {
		parsed = JSON.parse(rawText);
	} catch (error) {
		violations.push({
			file: relPath,
			rule: "invalid-upstream-budget",
			message: `Invalid JSON in "${relPath}": ${String(error)}`
		});
		return violations;
	}
	if (!isObj(parsed) || parsed["schemaVersion"] !== 1) {
		violations.push({
			file: relPath,
			rule: "invalid-upstream-budget",
			message: `Budget "${relPath}" must be an object with schemaVersion: 1.`
		});
		return violations;
	}
	const fields = [
		[
			"maxUntriedPerfP0",
			untriedPerf?.p0,
			"Untried P0 perf"
		],
		[
			"maxUntriedPerfP1",
			untriedPerf?.p1,
			"Untried P1 perf"
		],
		[
			"maxUntriedPerfP2",
			untriedPerf?.p2,
			"Untried P2 perf"
		],
		[
			"maxUntriedPerfTotal",
			untriedPerf?.total,
			"Untried perf total"
		]
	];
	for (const [key, actual, label] of fields) {
		const val = parsed[key];
		if (typeof val !== "number" || !Number.isInteger(val) || val < 0) violations.push({
			file: relPath,
			rule: "invalid-upstream-budget",
			message: `Budget "${relPath}" field "${key}" must be a non-negative integer.`
		});
		else if (actual !== void 0 && actual > val) violations.push({
			file: relPath,
			rule: "upstream-budget-exceeded",
			message: `${label} (${actual}) exceeds "${relPath}" ceiling (${val}).`
		});
	}
	return violations;
}
function checkUpstream(rootDir = REPO_ROOT) {
	const violations = [];
	let checkedFiles = 0;
	const tracked = getGitTrackedFiles(rootDir) ?? [];
	for (const rel of tracked) {
		const posix = toPosix(rel);
		if (posix.startsWith(".config/upstream/") && (posix.endsWith("/backlog.json") || posix.endsWith("/budget.json"))) violations.push({
			file: posix,
			rule: "misplaced-upstream-data",
			message: `Move upstream data "${posix}" out of .config/ into data/upstream/.`
		});
	}
	let backlogRel = DEFAULT_UPSTREAM_BACKLOG_REL;
	let budgetRel = DEFAULT_UPSTREAM_BUDGET_REL;
	const cfgAbs = path.resolve(rootDir, DEFAULT_UPSTREAM_CONFIG_REL);
	if (existsSync(cfgAbs)) {
		checkedFiles += 1;
		const cfgRes = validateUpstreamConfigText(DEFAULT_UPSTREAM_CONFIG_REL, readFileSync(cfgAbs, "utf8"));
		violations.push(...cfgRes.violations);
		backlogRel = cfgRes.backlogPath;
		budgetRel = cfgRes.budgetPath;
	}
	let untriedPerf;
	const backlogAbs = path.resolve(rootDir, backlogRel);
	if (existsSync(backlogAbs)) {
		checkedFiles += 1;
		const backlogRes = validateUpstreamBacklogText(backlogRel, readFileSync(backlogAbs, "utf8"));
		violations.push(...backlogRes.violations);
		untriedPerf = backlogRes.untriedPerf;
	}
	const budgetAbs = path.resolve(rootDir, budgetRel);
	if (existsSync(budgetAbs)) {
		checkedFiles += 1;
		violations.push(...validateUpstreamBudgetText(budgetRel, readFileSync(budgetAbs, "utf8"), untriedPerf));
	}
	return {
		ok: violations.length === 0,
		checkedFiles,
		violations: violations.map((v) => ({
			fixCommand: "node packages/check/codify/checks/upstream.mts --json",
			...v
		}))
	};
}
function runCheckUpstreamCli(args, rootDir = REPO_ROOT) {
	const summary = checkUpstream(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Upstream codify check passed (${summary.checkedFiles} file(s) verified).`);
	else for (const v of summary.violations) console.error(`FAIL [${v.rule}] ${v.file}: ${v.message}`);
	return summary.ok ? 0 : 1;
}
const meta$6 = {
	describe: "Validate .config/upstream.json, data/upstream/backlog.json, and data/upstream/budget.json placement, schema, and floor ceilings",
	help: "Usage: node check-upstream.mts [--json]",
	json: "native",
	intents: ["check upstream watch codify", "validate upstream backlog and floor budget"],
	mutates: false
};
function maybeRunMain(moduleUrl = import.meta.url, runner = runMain) {
	if (!isMainModule(moduleUrl)) return false;
	runner(runCheckUpstreamCli, meta$6);
	return true;
}
maybeRunMain();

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
const ALLOW_RUN_RE = /#\s*codify:\s*allow-run\b/u;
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
			fixCommand: "node packages/check/codify/checks/workflows.mts --json",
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
	help: "Usage: node packages/check/codify/checks/workflows.mts [--ship-and-template-runs] [--json]",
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
			fixCommand: "node packages/check/codify/checks/workspace-soak.mts --prune",
			fix: {
				command: [
					"node",
					"packages/check/codify/checks/workspace-soak.mts",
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

const CURL_PIPE_RE = /\b(?:curl|wget)\b[^|\n]*\|\s*(?:ba|z|da)?sh\b/iu;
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
				re: CURL_PIPE_RE,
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
				re: CURL_PIPE_RE,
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
				re: HTTP_REMOTE_RE,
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
				re: HTTP_REMOTE_RE,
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
				re: HTTP_REMOTE_RE,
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
				re: HTTP_REMOTE_RE,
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
				re: HTTP_REMOTE_RE,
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
				re: CURL_PIPE_RE$1,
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

const BIN_NAME = process.platform === "win32" ? "pulk-scan.exe" : "pulk-scan";
const MIN_FILES_FOR_NATIVE_SCAN = 16;
function resolvePulkScanBin(rootDir) {
	const envBin = process.env["PULK_SCAN_BIN"]?.trim();
	if (envBin && existsSync(envBin)) return envBin;
	const candidates = [path.join(rootDir, "packages", "check", "native", "target", "release", BIN_NAME), path.join(rootDir, ".cache", "pulk", BIN_NAME)];
	for (let i = 0, { length } = candidates; i < length; i += 1) {
		const candidate = candidates[i];
		if (existsSync(candidate)) return candidate;
	}
}
function runPulkScanPrefilter(rootDir, rules, relFiles) {
	if (relFiles.length < MIN_FILES_FOR_NATIVE_SCAN || rules.length === 0) return;
	const bin = resolvePulkScanBin(rootDir);
	if (!bin) return;
	const lines = [];
	for (let i = 0, { length } = rules; i < length; i += 1) {
		const rule = rules[i];
		if (rule.needles.length === 0) continue;
		const ci = rule.caseInsensitive ? "1" : "0";
		lines.push(`RULE\t${rule.id}\t${ci}\t${rule.needles.join("	")}`);
	}
	if (lines.length === 0) return;
	for (let i = 0, { length } = relFiles; i < length; i += 1) lines.push(`FILE\t${relFiles[i]}`);
	const res = spawnSync(bin, [rootDir], {
		input: `${lines.join("\n")}\n`,
		encoding: "utf8",
		maxBuffer: 16777216,
		timeout: 1e4,
		windowsHide: true
	});
	if (res.error || res.status !== 0 || typeof res.stdout !== "string") return;
	const hits = /* @__PURE__ */ new Map();
	const outLines = res.stdout.split("\n");
	for (let i = 0, { length } = outLines; i < length; i += 1) {
		const line = outLines[i];
		if (!line) continue;
		const tab = line.indexOf("	");
		if (tab <= 0) continue;
		const ruleId = line.slice(0, tab);
		const relPath = line.slice(tab + 1);
		let set = hits.get(ruleId);
		if (!set) {
			set = /* @__PURE__ */ new Set();
			hits.set(ruleId, set);
		}
		set.add(relPath);
	}
	return hits;
}

function findBalancedClose(codeText, openIdx, openCh, closeCh) {
	let depth = 0;
	const len = codeText.length;
	for (let i = openIdx; i < len; i += 1) {
		const ch = codeText[i];
		if (ch === openCh) depth += 1;
		else if (ch === closeCh) {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}
function hasTopLevelComma(codeSlice) {
	let depth = 0;
	const len = codeSlice.length;
	for (let i = 0; i < len; i += 1) {
		const ch = codeSlice[i];
		if (ch === "(" || ch === "[" || ch === "{") depth += 1;
		else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
		else if (ch === "," && depth === 0) return true;
	}
	return false;
}
function skipWsBackward(text, fromIdx) {
	let i = fromIdx;
	while (i >= 0) {
		const code = text.charCodeAt(i);
		if (code === 32 || code === 9 || code === 10 || code === 13) i -= 1;
		else break;
	}
	return i;
}
const EXPR_PREFIX_CHARS = /* @__PURE__ */ new Set([
	"=",
	"(",
	"[",
	",",
	":",
	"?",
	"&",
	"|",
	"+",
	"!"
]);
const EXPR_PREFIX_WORDS = /* @__PURE__ */ new Set([
	"return",
	"await",
	"yield",
	"throw",
	"export",
	"default"
]);
const UNARY_PREFIX_WORDS = /* @__PURE__ */ new Set([
	"return",
	"throw",
	"case",
	"await",
	"yield",
	"typeof"
]);
const HIGHER_PRECEDENCE_UNARY_WORDS = /* @__PURE__ */ new Set([
	"await",
	"typeof",
	"void",
	"delete",
	"new",
	"yield"
]);
const METHOD_MODIFIER_WORDS = /* @__PURE__ */ new Set([
	"function",
	"async",
	"static",
	"get",
	"set",
	"public",
	"private",
	"protected",
	"override",
	"abstract"
]);
const TERNARY_BOUNDARY_WORDS = /* @__PURE__ */ new Set([
	"return",
	"throw",
	"yield",
	"export",
	"default",
	"case"
]);
function readWordBackward(text, endIdx) {
	let wStart = endIdx;
	while (wStart > 0 && /[A-Za-z0-9_$]/u.test(text[wStart - 1])) wStart -= 1;
	return text.slice(wStart, endIdx + 1);
}
function skipBalancedGroupBackward(codeText, closeIdx) {
	const ch = codeText[closeIdx];
	const openCh = ch === ")" ? "(" : "[";
	let depth = 1;
	let i = closeIdx - 1;
	while (i >= 0 && depth > 0) {
		const cur = codeText[i];
		if (cur === ch) depth += 1;
		else if (cur === openCh) depth -= 1;
		i -= 1;
	}
	return depth === 0 ? i : -2;
}
function stepBackwardPastGroup(codeText, closeIdx) {
	const before = skipBalancedGroupBackward(codeText, closeIdx);
	if (before === -2) return null;
	const start = before + 1;
	const prev = skipWsBackward(codeText, before);
	if (prev >= 0 && codeText[prev] === "." && prev > 0 && codeText[prev - 1] === "?") return {
		start,
		nextIdx: skipWsBackward(codeText, prev - 2)
	};
	if (prev >= 0 && /[A-Za-z0-9_$)\]]/u.test(codeText[prev])) return {
		start,
		nextIdx: prev
	};
	return {
		start,
		nextIdx: -1
	};
}
function findPrimaryExprStartBackward(codeText, endExclusive) {
	let i = skipWsBackward(codeText, endExclusive - 1);
	if (i < 0) return -1;
	let start = -1;
	while (i >= 0) {
		const ch = codeText[i];
		if (ch === ")" || ch === "]") {
			const stepped = stepBackwardPastGroup(codeText, i);
			if (!stepped) return -1;
			start = stepped.start;
			if (stepped.nextIdx >= 0) {
				i = stepped.nextIdx;
				continue;
			}
			break;
		}
		if (!/[A-Za-z0-9_$]/u.test(ch)) break;
		while (i >= 0 && /[A-Za-z0-9_$]/u.test(codeText[i])) i -= 1;
		start = i + 1;
		const beforeIdent = skipWsBackward(codeText, i);
		if (beforeIdent >= 0 && codeText[beforeIdent] === ".") {
			i = skipWsBackward(codeText, beforeIdent - (beforeIdent > 0 && codeText[beforeIdent - 1] === "?" ? 2 : 1));
			continue;
		}
		break;
	}
	return start;
}
function isUnaryPrefixPosition(codeText, pos) {
	const prev = skipWsBackward(codeText, pos - 1);
	if (prev < 0) return true;
	const ch = codeText[prev];
	if (/[A-Za-z0-9_$]/u.test(ch)) return UNARY_PREFIX_WORDS.has(readWordBackward(codeText, prev));
	if (ch === "+" && prev > 0 && codeText[prev - 1] === "+" || ch === "-" && prev > 0 && codeText[prev - 1] === "-") return false;
	return ch !== ")" && ch !== "]" && ch !== "'" && ch !== "\"" && ch !== "`";
}
function isPrecededByHigherPrecedenceUnary(codeText, exprStart) {
	const prev = skipWsBackward(codeText, exprStart - 1);
	if (prev < 0) return false;
	const ch = codeText[prev];
	if (ch === "!" || ch === "~" || ch === "+" || ch === "-") return true;
	if (/[A-Za-z0-9_$]/u.test(ch)) return HIGHER_PRECEDENCE_UNARY_WORDS.has(readWordBackward(codeText, prev));
	return false;
}
function isMethodOrFunctionDeclaration(codeText, fnStart, openParen) {
	const prev = skipWsBackward(codeText, fnStart - 1);
	if (prev >= 0) {
		const ch = codeText[prev];
		if (ch === "*") return true;
		if (/[A-Za-z0-9_$]/u.test(ch) && METHOD_MODIFIER_WORDS.has(readWordBackward(codeText, prev))) return true;
	}
	const closeParen = findBalancedClose(codeText, openParen, "(", ")");
	if (closeParen === -1) return false;
	const after = codeText.slice(closeParen + 1);
	return /^[ \t]*(?::[^;{}\n]+)?[ \t]*\{/u.test(after);
}
const SIMPLE_TERNARY_BOUNDARY_CHARS = /* @__PURE__ */ new Set([
	";",
	",",
	"(",
	"[",
	"{",
	":"
]);
const NON_ASSIGN_EQ_PREV = /* @__PURE__ */ new Set([
	"=",
	"!",
	"<",
	">"
]);
const OPEN_GROUP_CHARS = /* @__PURE__ */ new Set([
	"(",
	"[",
	"{"
]);
const CLOSE_GROUP_CHARS = /* @__PURE__ */ new Set([
	")",
	"]",
	"}"
]);
function isTernaryBoundaryChar(codeText, i) {
	const ch = codeText[i];
	if (SIMPLE_TERNARY_BOUNDARY_CHARS.has(ch)) return true;
	if (ch === ">" && i > 0 && codeText[i - 1] === "=") return true;
	if (ch === "=") {
		const next = codeText[i + 1];
		const prev = codeText[i - 1];
		return next !== "=" && next !== ">" && !NON_ASSIGN_EQ_PREV.has(prev ?? "");
	}
	return false;
}
function findTernaryConditionStart(codeText, qPos) {
	const lineStart = codeText.lastIndexOf("\n", qPos) + 1;
	let depth = 0;
	let i = qPos - 1;
	while (i >= lineStart) {
		const ch = codeText[i];
		if (CLOSE_GROUP_CHARS.has(ch)) {
			depth += 1;
			i -= 1;
			continue;
		}
		if (OPEN_GROUP_CHARS.has(ch)) {
			if (depth === 0) return i + 1;
			depth -= 1;
			i -= 1;
			continue;
		}
		if (depth === 0) {
			if (ch === "?") return -1;
			if (isTernaryBoundaryChar(codeText, i)) return i + 1;
			if (/[A-Za-z0-9_$]/u.test(ch)) {
				const word = readWordBackward(codeText, i);
				if (TERNARY_BOUNDARY_WORDS.has(word)) return i + 1;
				i -= word.length;
				continue;
			}
		}
		i -= 1;
	}
	return depth === 0 ? lineStart : -1;
}
function isPureTopLevelComparison(codeSlice) {
	let depth = 0;
	let hasComparison = false;
	for (let i = 0, { length } = codeSlice; i < length; i += 1) {
		const ch = codeSlice[i];
		if (OPEN_GROUP_CHARS.has(ch)) depth += 1;
		else if (CLOSE_GROUP_CHARS.has(ch)) depth -= 1;
		else if (depth === 0) {
			const pair = codeSlice.slice(i, i + 2);
			if (pair === "&&" || pair === "||" || pair === "??") return false;
			if (pair === "==" || pair === "!=" || ch === "<" || ch === ">") hasComparison = true;
		}
	}
	return hasComparison;
}
function isExpressionContextBefore(codeText, exprStart) {
	const prev = skipWsBackward(codeText, exprStart - 1);
	if (prev < 0) return false;
	const ch = codeText[prev];
	if (EXPR_PREFIX_CHARS.has(ch)) return true;
	if (ch === "." && codeText.slice(Math.max(0, prev - 2), prev + 1) === "...") return true;
	if (ch === ">" && prev > 0 && codeText[prev - 1] === "=") return true;
	return /[A-Za-z0-9_$]/u.test(ch) ? EXPR_PREFIX_WORDS.has(readWordBackward(codeText, prev)) : false;
}
function applyNonOverlappingEdits(source, lineStarts, edits) {
	const sorted = [...edits].toSorted((a, b) => a.start - b.start || a.end - b.end);
	const accepted = [];
	let lastEnd = -1;
	for (let i = 0, { length } = sorted; i < length; i += 1) {
		const edit = sorted[i];
		if (edit.start >= lastEnd) {
			accepted.push(edit);
			lastEnd = edit.end;
		}
	}
	const applied = [];
	let output = source;
	for (let i = accepted.length - 1; i >= 0; i -= 1) {
		const edit = accepted[i];
		const before = source.slice(edit.start, edit.end);
		output = `${output.slice(0, edit.start)}${edit.replacement}${output.slice(edit.end)}`;
		applied.push({
			rule: edit.rule,
			line: offsetToLine(lineStarts, edit.start),
			before,
			after: edit.replacement
		});
	}
	return {
		output,
		applied: applied.toReversed()
	};
}
function buildUnifiedPatch(filePath, before, after) {
	if (before === after) return "";
	const aLines = before.split("\n");
	const bLines = after.split("\n");
	const maxLen = Math.max(aLines.length, bLines.length);
	let firstDiff = 0;
	while (firstDiff < maxLen && aLines[firstDiff] === bLines[firstDiff]) firstDiff += 1;
	let aEnd = aLines.length - 1;
	let bEnd = bLines.length - 1;
	while (aEnd >= firstDiff && bEnd >= firstDiff && aLines[aEnd] === bLines[bEnd]) {
		aEnd -= 1;
		bEnd -= 1;
	}
	const ctxStart = Math.max(0, firstDiff - 2);
	const aCtxEnd = Math.min(aLines.length - 1, aEnd + 2);
	const bCtxEnd = Math.min(bLines.length - 1, bEnd + 2);
	const aCount = aCtxEnd - ctxStart + 1;
	const bCount = bCtxEnd - ctxStart + 1;
	const lines = [
		`--- a/${filePath}`,
		`+++ b/${filePath}`,
		`@@ -${ctxStart + 1},${aCount} +${ctxStart + 1},${bCount} @@`
	];
	for (let i = ctxStart; i < firstDiff; i += 1) lines.push(` ${aLines[i]}`);
	for (let i = firstDiff; i <= aEnd; i += 1) lines.push(`-${aLines[i]}`);
	for (let i = firstDiff; i <= bEnd; i += 1) lines.push(`+${bLines[i]}`);
	for (let i = aEnd + 1; i <= aCtxEnd; i += 1) lines.push(` ${aLines[i]}`);
	return `${lines.join("\n")}\n`;
}

const BUF_EMPTY_EQUALS_RE = /\bBuffer\.alloc\s*\(\s*0\s*\)\.equals\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\)/gu;
const BUF_EMPTY_COMPARE_RE = /\bBuffer\.compare\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*,\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\)/gu;
const BUF_CONCAT_SINGLE_EMPTY_RE = /\bBuffer\.concat\s*\(\s*\[\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\]\s*\)/gu;
const ARR_FROM_EMPTY_USP_RE = /\bArray\.from\s*\(\s*new\s+URLSearchParams\s*\(\s*\)\s*\)/gu;
const ARR_FROM_EMPTY_HEADERS_RE = /\bArray\.from\s*\(\s*new\s+Headers\s*\(\s*\)\s*\)/gu;
const U8_EMPTY_SLICE_RE = /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.slice\s*\(\s*\)/gu;
const U8_EMPTY_JOIN_RE = /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.join\s*\(\s*\)/gu;
const U8_EMPTY_TOSTR_RE = /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.toString\s*\(\s*\)/gu;
const U8_EMPTY_LEN_RE = /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.length\b/gu;
const U8_EMPTY_OFFSET_RE = /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.byteOffset\b/gu;
const U8_EMPTY_REORDER_RE = /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.(?:toReversed|toSorted)\s*\(\s*\)/gu;
const STR_EMPTY_LOCALE_CMP_RE = /['"]['"]\.localeCompare\s*\(\s*['"]['"]\s*\)/gu;
const STR_EMPTY_ISWELL_RE = /['"]['"]\.isWellFormed\s*\(\s*\)/gu;
const STR_EMPTY_TOWELL_RE = /['"]['"]\.toWellFormed\s*\(\s*\)/gu;
const MAP_FROM_EMPTY_SET_RE = /\bnew\s+Map\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/gu;
const ARR_FROM_EMPTY_U8_RE = /\bArray\.from\s*\(\s*new\s+Uint8Array\s*\(\s*0\s*\)\s*\)/gu;
const SET_FROM_EMPTY_MAP_RE = /\bnew\s+Set\s*\(\s*new\s+Map\s*\(\s*\)\s*\)/gu;
const SET_FROM_EMPTY_U8_RE = /\bnew\s+Set\s*\(\s*new\s+Uint8Array\s*\(\s*0\s*\)\s*\)/gu;
const NUM_ISINT_INF_RE = /\bNumber\.(?:isInteger|isSafeInteger)\s*\(\s*Number\.(?:POSITIVE|NEGATIVE)_INFINITY\s*\)/gu;
const TS_THIS_PARAM_PRIM_RE = /\bThisParameterType<\s*(?:string|number|boolean|symbol|bigint)\s*>/gu;
const TS_OMIT_THIS_PARAM_PRIM_RE = /\bOmitThisParameter<\s*(string|number|boolean|symbol|bigint)\s*>/gu;
const TS_EXCLUDE_BIGINT_SYM_RE = /\bExclude<\s*(bigint\s*,\s*(?:string|number|boolean|symbol)|symbol\s*,\s*(?:string|number|boolean|bigint))\s*>/gu;
const TS_EXTRACT_BIGINT_SYM_RE = /\bExtract<\s*(?:bigint\s*,\s*(?:string|number|boolean|symbol)|symbol\s*,\s*(?:string|number|boolean|bigint))\s*>/gu;
const TS_EMPTY_TUPLE_ID_RE = /\b(NonNullable|Awaited|Required|Partial|NoInfer)<\s*\[\s*\]\s*>/gu;
const TS_READONLY_EMPTY_TUPLE_RE = /\bReadonly<\s*\[\s*\]\s*>/gu;
const EMPTY_TUPLE_ID_MAP = {
	NonNullable: "no-ts-nonnullable-empty-tuple",
	Awaited: "no-ts-awaited-empty-tuple",
	Required: "no-ts-required-empty-tuple",
	Partial: "no-ts-partial-empty-tuple",
	NoInfer: "no-ts-noinfer-empty-tuple"
};
function collectEdit$9(lexed, edits, re, rule, useStrings, buildReplacement, checkDotOffset = false) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		const checkAt = checkDotOffset ? start + match[0].indexOf(".") : start;
		if (isOffsetInNonCode(lexed.nonCodeSpans, checkAt)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule,
			...checkDotOffset ? { allowStringStart: true } : {}
		});
	}
}
function collectPass59Edits(lexed, edits) {
	collectEdit$9(lexed, edits, U8_EMPTY_SLICE_RE, "no-uint8array-empty-slice", false, () => "new Uint8Array(0)");
	collectEdit$9(lexed, edits, U8_EMPTY_JOIN_RE, "no-uint8array-empty-join", false, () => "''");
	collectEdit$9(lexed, edits, U8_EMPTY_TOSTR_RE, "no-uint8array-empty-tostring", false, () => "''");
	collectEdit$9(lexed, edits, U8_EMPTY_LEN_RE, "no-uint8array-empty-length", false, () => "0");
	collectEdit$9(lexed, edits, U8_EMPTY_OFFSET_RE, "no-uint8array-empty-byteoffset", false, () => "0");
	collectEdit$9(lexed, edits, U8_EMPTY_REORDER_RE, "no-uint8array-empty-reorder", false, () => "new Uint8Array(0)");
	collectEdit$9(lexed, edits, STR_EMPTY_LOCALE_CMP_RE, "no-string-empty-localecompare-self", true, () => "0", true);
	collectEdit$9(lexed, edits, STR_EMPTY_ISWELL_RE, "no-string-empty-iswellformed", true, () => "true", true);
	collectEdit$9(lexed, edits, STR_EMPTY_TOWELL_RE, "no-string-empty-towellformed", true, () => "''", true);
	collectEdit$9(lexed, edits, MAP_FROM_EMPTY_SET_RE, "no-new-map-from-empty-set", false, () => "new Map()");
	collectEdit$9(lexed, edits, ARR_FROM_EMPTY_U8_RE, "no-array-from-empty-u8", false, () => "[]");
	collectEdit$9(lexed, edits, SET_FROM_EMPTY_MAP_RE, "no-new-set-from-empty-map", false, () => "new Set()");
	collectEdit$9(lexed, edits, SET_FROM_EMPTY_U8_RE, "no-new-set-from-empty-u8", false, () => "new Set()");
	collectEdit$9(lexed, edits, NUM_ISINT_INF_RE, "no-number-isinteger-number-infinity", false, () => "false");
}
function collectPass60Edits(lexed, edits) {
	collectEdit$9(lexed, edits, TS_THIS_PARAM_PRIM_RE, "no-ts-this-parameter-type-prim", false, () => "unknown");
	collectEdit$9(lexed, edits, TS_OMIT_THIS_PARAM_PRIM_RE, "no-ts-omit-this-parameter-prim", false, (m) => m[1]);
	collectEdit$9(lexed, edits, TS_EXCLUDE_BIGINT_SYM_RE, "no-ts-exclude-bigint-symbol-disjoint", false, (m) => m[1].split(",")[0].trim());
	collectEdit$9(lexed, edits, TS_EXTRACT_BIGINT_SYM_RE, "no-ts-extract-bigint-symbol-disjoint", false, () => "never");
	TS_EMPTY_TUPLE_ID_RE.lastIndex = 0;
	let m;
	while ((m = TS_EMPTY_TUPLE_ID_RE.exec(lexed.codeText)) !== null) {
		if (isOffsetInNonCode(lexed.nonCodeSpans, m.index)) continue;
		const rule = EMPTY_TUPLE_ID_MAP[m[1]];
		if (!rule) continue;
		edits.push({
			start: m.index,
			end: m.index + m[0].length,
			replacement: "[]",
			rule
		});
	}
	collectEdit$9(lexed, edits, TS_READONLY_EMPTY_TUPLE_RE, "no-ts-readonly-empty-tuple", false, () => "readonly []");
}
function collectPass57To61Edits(lexed, edits) {
	collectEdit$9(lexed, edits, BUF_EMPTY_EQUALS_RE, "no-buffer-alloc-zero-equals-empty", false, () => "true");
	collectEdit$9(lexed, edits, BUF_EMPTY_COMPARE_RE, "no-buffer-compare-empty-empty", false, () => "0");
	collectEdit$9(lexed, edits, BUF_CONCAT_SINGLE_EMPTY_RE, "no-buffer-concat-single-empty-alloc", false, () => "Buffer.alloc(0)");
	collectEdit$9(lexed, edits, ARR_FROM_EMPTY_USP_RE, "no-array-from-empty-urlsearchparams", false, () => "[]");
	collectEdit$9(lexed, edits, ARR_FROM_EMPTY_HEADERS_RE, "no-array-from-empty-headers", false, () => "[]");
	collectPass59Edits(lexed, edits);
	collectPass60Edits(lexed, edits);
}

const BUF_FROM_EMPTY_ALLOC_RE = /\bBuffer\.from\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\)/gu;
const USP_EMPTY_TOSTRING_RE = /\bnew\s+URLSearchParams\s*\(\s*\)\.toString\s*\(\s*\)/gu;
const PATH_REL_EMPTY_EMPTY_RE = /\bpath\.(?:posix\.|win32\.)?relative\s*\(\s*['"]['"]\s*,\s*['"]['"]\s*\)/gu;
const CRC32_EMPTY_BUF_RE = /\bcrc32\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\)/gu;
const F16_OF_EMPTY_RE = /\bFloat16Array\.of\s*\(\s*\)/gu;
const F16_FROM_EMPTY_RE = /\bFloat16Array\.from\s*\(\s*\[\s*\]\s*\)/gu;
const MATH_F16ROUND_01_RE = /\bMath\.f16round\s*\(\s*(0|1)\s*\)/gu;
const U8_FROM_B64_EMPTY_RE = /\bUint8Array\.fromBase64\s*\(\s*['"]['"]\s*\)/gu;
const U8_FROM_HEX_EMPTY_RE = /\bUint8Array\.fromHex\s*\(\s*['"]['"]\s*\)/gu;
const U8_EMPTY_TO_B64_RE = /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.toBase64\s*\(\s*\)/gu;
const U8_EMPTY_TO_HEX_RE = /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.toHex\s*\(\s*\)/gu;
const USP_EMPTY_SIZE_RE = /\bnew\s+URLSearchParams\s*\(\s*\)\.size\b/gu;
const AB_ZERO_BYTELEN_RE = /\bnew\s+ArrayBuffer\s*\(\s*0\s*\)\.byteLength\b/gu;
const U8_ZERO_BYTELEN_RE = /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.byteLength\b/gu;
const DV_EMPTY_BYTELEN_RE = /\bnew\s+DataView\s*\(\s*new\s+ArrayBuffer\s*\(\s*0\s*\)\s*\)\.byteLength\b/gu;
const U8_FROM_EMPTY_SET_RE = /\bUint8Array\.from\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/gu;
const NEW_SET_EMPTY_STR_RE = /\bnew\s+Set\s*\(\s*['"]['"]\s*\)/gu;
const ATOMICS_LOCKFREE_ZERO_RE = /\bAtomics\.isLockFree\s*\(\s*0\s*\)/gu;
const TS_NOINFER_UNKNOWN_RE = /\bNoInfer<\s*unknown\s*>/gu;
const TS_THIS_PARAM_UNIT_RE = /\bThisParameterType<\s*(?:void|null|undefined)\s*>/gu;
const TS_OMIT_THIS_PARAM_UNIT_RE = /\bOmitThisParameter<\s*(void|null|undefined)\s*>/gu;
const TS_AWAITED_PROMISE_UNKNOWN_RE = /\bAwaited<\s*Promise<\s*unknown\s*>\s*>/gu;
const TS_AWAITED_PROMISE_EMPTY_OBJ_RE = /\bAwaited<\s*Promise<\s*\{\s*\}\s*>\s*>/gu;
const TS_EXCLUDE_DISJOINT_UNITS_RE = /\bExclude<\s*(null\s*,\s*undefined|undefined\s*,\s*null|void\s*,\s*null)\s*>/gu;
const TS_EXTRACT_DISJOINT_UNITS_RE = /\bExtract<\s*(?:null\s*,\s*undefined|undefined\s*,\s*null|void\s*,\s*null)\s*>/gu;
function collectEdit$8(lexed, edits, re, rule, useStrings, buildReplacement) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectPass54Edits(lexed, edits) {
	collectEdit$8(lexed, edits, F16_OF_EMPTY_RE, "no-float16-array-of-empty", false, () => "new Float16Array(0)");
	collectEdit$8(lexed, edits, F16_FROM_EMPTY_RE, "no-float16-array-from-empty", false, () => "new Float16Array(0)");
	collectEdit$8(lexed, edits, MATH_F16ROUND_01_RE, "no-math-f16round-zero-or-one", false, (m) => m[1]);
	collectEdit$8(lexed, edits, U8_FROM_B64_EMPTY_RE, "no-uint8array-from-base64-empty", true, () => "new Uint8Array(0)");
	collectEdit$8(lexed, edits, U8_FROM_HEX_EMPTY_RE, "no-uint8array-from-hex-empty", true, () => "new Uint8Array(0)");
	collectEdit$8(lexed, edits, U8_EMPTY_TO_B64_RE, "no-uint8array-empty-tobase64", false, () => "''");
	collectEdit$8(lexed, edits, U8_EMPTY_TO_HEX_RE, "no-uint8array-empty-tohex", false, () => "''");
	collectEdit$8(lexed, edits, USP_EMPTY_SIZE_RE, "no-new-urlsearchparams-empty-size", false, () => "0");
	collectEdit$8(lexed, edits, AB_ZERO_BYTELEN_RE, "no-new-arraybuffer-zero-bytelength", false, () => "0");
	collectEdit$8(lexed, edits, U8_ZERO_BYTELEN_RE, "no-new-uint8array-zero-bytelength", false, () => "0");
	collectEdit$8(lexed, edits, DV_EMPTY_BYTELEN_RE, "no-new-dataview-empty-bytelength", false, () => "0");
	collectEdit$8(lexed, edits, U8_FROM_EMPTY_SET_RE, "no-uint8array-from-empty-set", false, () => "new Uint8Array(0)");
	collectEdit$8(lexed, edits, NEW_SET_EMPTY_STR_RE, "no-new-set-empty-string", true, () => "new Set()");
	collectEdit$8(lexed, edits, ATOMICS_LOCKFREE_ZERO_RE, "no-atomics-islockfree-zero", false, () => "false");
}
function collectPass55Edits(lexed, edits) {
	collectEdit$8(lexed, edits, TS_NOINFER_UNKNOWN_RE, "no-ts-noinfer-unknown", false, () => "unknown");
	collectEdit$8(lexed, edits, TS_THIS_PARAM_UNIT_RE, "no-ts-this-parameter-type-unit", false, () => "unknown");
	collectEdit$8(lexed, edits, TS_OMIT_THIS_PARAM_UNIT_RE, "no-ts-omit-this-parameter-unit", false, (m) => m[1]);
	collectEdit$8(lexed, edits, TS_AWAITED_PROMISE_UNKNOWN_RE, "no-ts-awaited-promise-unknown", false, () => "unknown");
	collectEdit$8(lexed, edits, TS_AWAITED_PROMISE_EMPTY_OBJ_RE, "no-ts-awaited-promise-empty-object", false, () => "{}");
	collectEdit$8(lexed, edits, TS_EXCLUDE_DISJOINT_UNITS_RE, "no-ts-exclude-disjoint-units", false, (m) => m[1].split(",")[0].trim());
	collectEdit$8(lexed, edits, TS_EXTRACT_DISJOINT_UNITS_RE, "no-ts-extract-disjoint-units", false, () => "never");
}
function collectPass52To56Edits(lexed, edits) {
	collectEdit$8(lexed, edits, BUF_FROM_EMPTY_ALLOC_RE, "no-buffer-from-empty-buffer-alloc", false, () => "Buffer.alloc(0)");
	collectEdit$8(lexed, edits, USP_EMPTY_TOSTRING_RE, "no-url-searchparams-empty-tostring", false, () => "''");
	collectEdit$8(lexed, edits, PATH_REL_EMPTY_EMPTY_RE, "no-path-relative-empty-empty", true, () => "''");
	collectEdit$8(lexed, edits, CRC32_EMPTY_BUF_RE, "no-zlib-crc32-empty-buffer", false, () => "0");
	collectPass54Edits(lexed, edits);
	collectPass55Edits(lexed, edits);
	collectPass57To61Edits(lexed, edits);
}

const BUF_FROM_EMPTY_U8_RE = /\bBuffer\.from\s*\(\s*new\s+Uint8Array\s*\(\s*0\s*\)\s*\)/gu;
const BUF_FROM_EMPTY_AB_RE = /\bBuffer\.from\s*\(\s*new\s+ArrayBuffer\s*\(\s*0\s*\)\s*\)/gu;
const UTIL_FORMAT_EMPTY_RE = /\butil\.format\s*\(\s*\)/gu;
const PATH_NAMESPACED_EMPTY_RE = /\bpath\.(?:posix\.|win32\.)?toNamespacedPath\s*\(\s*['"]['"]\s*\)/gu;
const PATH_NORMALIZE_EMPTY_RE = /\bpath\.(?:posix\.|win32\.)?normalize\s*\(\s*['"]['"]\s*\)/gu;
const ARR_FROM_EMPTY_SET_RE = /\bArray\.from\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/gu;
const ARR_FROM_EMPTY_MAP_RE = /\bArray\.from\s*\(\s*new\s+Map\s*\(\s*\)\s*\)/gu;
const SPREAD_EMPTY_ARR_RE = /\[\s*\.\.\.\s*\[\s*\]\s*\]/gu;
const SPREAD_EMPTY_OBJ_RE = /\{\s*\.\.\.\s*\{\s*\}\s*\}/gu;
const OBJ_FROM_EMPTY_MAP_RE = /\bObject\.fromEntries\s*\(\s*new\s+Map\s*\(\s*\)\s*\)/gu;
const SET_FROM_EMPTY_SET_RE = /\bnew\s+Set\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/gu;
const MAP_FROM_EMPTY_MAP_RE = /\bnew\s+Map\s*\(\s*new\s+Map\s*\(\s*\)\s*\)/gu;
const MATH_ABS_POS_LIT_RE = /\bMath\.abs\s*\(\s*([1-9]\d*(?:\.\d+)?)\s*\)/gu;
const MATH_LOG_E_RE = /\bMath\.log\s*\(\s*Math\.E\s*\)/gu;
const MATH_HYPOT_ZERO_ZERO_RE = /\bMath\.hypot\s*\(\s*0\s*,\s*0\s*\)/gu;
const MATH_ATAN2_ZERO_ZERO_RE = /\bMath\.atan2\s*\(\s*0\s*,\s*0\s*\)/gu;
const NUM_ISINT_NUM_NAN_RE = /\bNumber\.(?:isInteger|isSafeInteger)\s*\(\s*Number\.NaN\s*\)/gu;
const NUM_ISFINITE_NUM_INF_RE = /\bNumber\.isFinite\s*\(\s*Number\.(?:POSITIVE|NEGATIVE)_INFINITY\s*\)/gu;
const STRING_RAW_EMPTY_RE = /\bString\.raw\s*\(\s*\{\s*raw\s*:\s*\[\s*\]\s*\}\s*\)/gu;
const TS_EMPTY_OBJ_PASS50_RE = /\b(NonNullable|Awaited)<\s*\{\s*\}\s*>/gu;
const TS_UNKNOWN_PASS50_RE = /\b(ThisParameterType|OmitThisParameter|Awaited)<\s*unknown\s*>/gu;
const EMPTY_OBJ_PASS50_MAP = {
	NonNullable: "no-ts-nonnullable-empty-object",
	Awaited: "no-ts-awaited-empty-object"
};
const UNKNOWN_PASS50_MAP = {
	ThisParameterType: "no-ts-this-parameter-type-unknown",
	OmitThisParameter: "no-ts-omit-this-parameter-unknown",
	Awaited: "no-ts-awaited-unknown"
};
function collectEdit$7(lexed, edits, re, rule, useStrings, buildReplacement) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectMappedUtilityEdits$1(lexed, edits, re, ruleMap, replacement) {
	re.lastIndex = 0;
	let m;
	while ((m = re.exec(lexed.codeText)) !== null) {
		if (isOffsetInNonCode(lexed.nonCodeSpans, m.index)) continue;
		const rule = ruleMap[m[1]];
		if (!rule) continue;
		edits.push({
			start: m.index,
			end: m.index + m[0].length,
			replacement,
			rule
		});
	}
}
function collectPass49Edits(lexed, edits) {
	collectEdit$7(lexed, edits, ARR_FROM_EMPTY_SET_RE, "no-array-from-empty-set", false, () => "[]");
	collectEdit$7(lexed, edits, ARR_FROM_EMPTY_MAP_RE, "no-array-from-empty-map", false, () => "[]");
	collectEdit$7(lexed, edits, SPREAD_EMPTY_ARR_RE, "no-spread-empty-array-literal", false, () => "[]");
	collectEdit$7(lexed, edits, SPREAD_EMPTY_OBJ_RE, "no-spread-empty-object-literal", false, () => "{}");
	collectEdit$7(lexed, edits, OBJ_FROM_EMPTY_MAP_RE, "no-object-fromentries-empty-map", false, () => "{}");
	collectEdit$7(lexed, edits, SET_FROM_EMPTY_SET_RE, "no-new-set-from-empty-set", false, () => "new Set()");
	collectEdit$7(lexed, edits, MAP_FROM_EMPTY_MAP_RE, "no-new-map-from-empty-map", false, () => "new Map()");
	collectEdit$7(lexed, edits, MATH_ABS_POS_LIT_RE, "no-math-abs-positive-literal", false, (m) => m[1]);
	collectEdit$7(lexed, edits, MATH_LOG_E_RE, "no-math-log-e-literal", false, () => "1");
	collectEdit$7(lexed, edits, MATH_HYPOT_ZERO_ZERO_RE, "no-math-hypot-zero-zero", false, () => "0");
	collectEdit$7(lexed, edits, MATH_ATAN2_ZERO_ZERO_RE, "no-math-atan2-zero-zero", false, () => "0");
	collectEdit$7(lexed, edits, NUM_ISINT_NUM_NAN_RE, "no-number-isinteger-number-nan", false, () => "false");
	collectEdit$7(lexed, edits, NUM_ISFINITE_NUM_INF_RE, "no-number-isfinite-number-infinity", false, () => "false");
	collectEdit$7(lexed, edits, STRING_RAW_EMPTY_RE, "no-string-raw-empty-raw-array", false, () => "''");
}
function collectPass47To51Edits(lexed, edits) {
	collectEdit$7(lexed, edits, BUF_FROM_EMPTY_U8_RE, "no-buffer-from-empty-u8", false, () => "Buffer.alloc(0)");
	collectEdit$7(lexed, edits, BUF_FROM_EMPTY_AB_RE, "no-buffer-from-empty-arraybuffer", false, () => "Buffer.alloc(0)");
	collectEdit$7(lexed, edits, UTIL_FORMAT_EMPTY_RE, "no-util-format-empty-call", false, () => "''");
	collectEdit$7(lexed, edits, PATH_NAMESPACED_EMPTY_RE, "no-path-tonamespacedpath-empty", true, () => "''");
	collectEdit$7(lexed, edits, PATH_NORMALIZE_EMPTY_RE, "no-path-normalize-empty-string", true, () => "'.'");
	collectPass49Edits(lexed, edits);
	collectMappedUtilityEdits$1(lexed, edits, TS_EMPTY_OBJ_PASS50_RE, EMPTY_OBJ_PASS50_MAP, "{}");
	collectMappedUtilityEdits$1(lexed, edits, TS_UNKNOWN_PASS50_RE, UNKNOWN_PASS50_MAP, "unknown");
	collectPass52To56Edits(lexed, edits);
}

const URL_PARSE_EMPTY_RE = /\bURL\.parse\s*\(\s*['"]['"]\s*\)/gu;
const CRC32_EMPTY_RE = /\bcrc32\s*\(\s*['"]['"]\s*\)/gu;
const ATOB_BTOA_EMPTY_RE = /\b(?:atob|btoa)\s*\(\s*['"]['"]\s*\)/gu;
const URI_EMPTY_RE = /\b(?:encode|decode)URI(?:Component)?\s*\(\s*['"]['"]\s*\)/gu;
const EXTRA_TA_OF_EMPTY_RE = /\b(Float32|Int8|Int16|Uint16|Uint32|BigInt64|BigUint64)Array\.of\s*\(\s*\)/gu;
const EXTRA_TA_FROM_EMPTY_RE = /\b(Float32|Int8|Int16|Uint16|Uint32|BigInt64|BigUint64)Array\.from\s*\(\s*\[\s*\]\s*\)/gu;
const MATH_HYPOT_EMPTY_RE = /\bMath\.hypot\s*\(\s*\)/gu;
const ARR_TOSPLICED_EMPTY_RE = /\[\s*\]\.toSpliced\s*\(\s*\)/gu;
const MATH_FROUND_ZERO_ONE_RE = /\bMath\.fround\s*\(\s*(0|1)\s*\)/gu;
const MATH_ABS_ZERO_RE = /\bMath\.abs\s*\(\s*-?0\s*\)/gu;
const MATH_ABS_NEG_LIT_RE = /\bMath\.abs\s*\(\s*-([1-9]\d*(?:\.\d+)?)\s*\)/gu;
const ARR_TOSTRING_EMPTY_RE = /\[\s*\]\.toString\s*\(\s*\)/gu;
const ARR_TOLOCALESTRING_EMPTY_RE = /\[\s*\]\.toLocaleString\s*\(\s*\)/gu;
const NUM_ISFINITE_NUM_NAN_RE = /\bNumber\.isFinite\s*\(\s*Number\.NaN\s*\)/gu;
const NUM_ISNAN_NUM_NAN_RE = /\bNumber\.isNaN\s*\(\s*Number\.NaN\s*\)/gu;
const OBJ_KEYS_NULL_PROTO_RE = /\bObject\.(?:keys|values|entries)\s*\(\s*\{\s*__proto__\s*:\s*null\s*\}\s*\)/gu;
const TS_AWAITED_PROMISE_NEVER_RE = /\bAwaited<\s*Promise<\s*never\s*>\s*>/gu;
const TS_NONNULLABLE_NULL_UNDEF_RE = /\bNonNullable<\s*(?:null\s*\|\s*undefined|undefined\s*\|\s*null)\s*>/gu;
const TS_EXCLUDE_DISJOINT_RE = /\bExclude<\s*(string\s*,\s*(?:number|boolean)|number\s*,\s*(?:string|boolean)|boolean\s*,\s*(?:string|number))\s*>/gu;
const TS_EXTRACT_DISJOINT_RE = /\bExtract<\s*(?:string\s*,\s*(?:number|boolean)|number\s*,\s*(?:string|boolean)|boolean\s*,\s*(?:string|number))\s*>/gu;
const TS_KEYOF_UNIT_RE = /\bkeyof\s+(?:null|undefined|void)\b/gu;
const TS_AWAITED_PROMISE_PRIM_RE = /\bAwaited<\s*Promise<\s*(string|number|boolean|null|undefined|void|symbol|bigint)\s*>\s*>/gu;
const TS_EMPTY_OBJ_UTIL_RE = /\b(Partial|Required|Readonly)<\s*\{\s*\}\s*>/gu;
const JSON_STR_NONFINITE_RE = /\bJSON\.stringify\s*\(\s*(?:NaN|-?Infinity)\s*\)/gu;
const EMPTY_OBJ_UTIL_RULE_MAP = {
	Partial: "no-ts-partial-empty-object",
	Required: "no-ts-required-empty-object",
	Readonly: "no-ts-readonly-empty-object"
};
function collectEdit$6(lexed, edits, re, rule, useStrings, buildReplacement) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectPass44Edits(lexed, edits) {
	collectEdit$6(lexed, edits, EXTRA_TA_OF_EMPTY_RE, "no-extra-typed-array-of-empty", false, (m) => `new ${m[1]}Array(0)`);
	collectEdit$6(lexed, edits, EXTRA_TA_FROM_EMPTY_RE, "no-extra-typed-array-from-empty", false, (m) => `new ${m[1]}Array(0)`);
	collectEdit$6(lexed, edits, MATH_HYPOT_EMPTY_RE, "no-math-hypot-empty-call", false, () => "0");
	collectEdit$6(lexed, edits, ARR_TOSPLICED_EMPTY_RE, "no-array-tospliced-empty-call", false, () => "[]");
	collectEdit$6(lexed, edits, MATH_FROUND_ZERO_ONE_RE, "no-math-fround-zero-or-one", false, (m) => m[1]);
	collectEdit$6(lexed, edits, MATH_ABS_ZERO_RE, "no-math-abs-zero-literal", false, () => "0");
	collectEdit$6(lexed, edits, MATH_ABS_NEG_LIT_RE, "no-math-abs-negative-literal", false, (m) => m[1]);
	collectEdit$6(lexed, edits, ARR_TOSTRING_EMPTY_RE, "no-array-tostring-empty-literal", false, () => "''");
	collectEdit$6(lexed, edits, ARR_TOLOCALESTRING_EMPTY_RE, "no-array-tolocalestring-empty-literal", false, () => "''");
	collectEdit$6(lexed, edits, NUM_ISFINITE_NUM_NAN_RE, "no-number-isfinite-number-nan", false, () => "false");
	collectEdit$6(lexed, edits, NUM_ISNAN_NUM_NAN_RE, "no-number-isnan-number-nan", false, () => "true");
	collectEdit$6(lexed, edits, OBJ_KEYS_NULL_PROTO_RE, "no-object-keys-null-proto-empty", false, () => "[]");
}
function collectPass45And46Edits(lexed, edits) {
	collectEdit$6(lexed, edits, TS_AWAITED_PROMISE_NEVER_RE, "no-ts-awaited-promise-never", false, () => "never");
	collectEdit$6(lexed, edits, TS_NONNULLABLE_NULL_UNDEF_RE, "no-ts-nonnullable-null-undefined-union", false, () => "never");
	collectEdit$6(lexed, edits, TS_EXCLUDE_DISJOINT_RE, "no-ts-exclude-disjoint-primitives", false, (m) => m[1].split(",")[0].trim());
	collectEdit$6(lexed, edits, TS_EXTRACT_DISJOINT_RE, "no-ts-extract-disjoint-primitives", false, () => "never");
	collectEdit$6(lexed, edits, TS_KEYOF_UNIT_RE, "no-ts-keyof-unit-primitive", false, () => "never");
	collectEdit$6(lexed, edits, TS_AWAITED_PROMISE_PRIM_RE, "no-ts-awaited-promise-primitive", false, (m) => m[1]);
	TS_EMPTY_OBJ_UTIL_RE.lastIndex = 0;
	let m;
	while ((m = TS_EMPTY_OBJ_UTIL_RE.exec(lexed.codeText)) !== null) {
		if (isOffsetInNonCode(lexed.nonCodeSpans, m.index)) continue;
		const rule = EMPTY_OBJ_UTIL_RULE_MAP[m[1]];
		if (!rule) continue;
		edits.push({
			start: m.index,
			end: m.index + m[0].length,
			replacement: "{}",
			rule
		});
	}
	collectEdit$6(lexed, edits, JSON_STR_NONFINITE_RE, "no-json-stringify-nonfinite-literal", false, () => "'null'");
}
function collectPass42To46Edits(lexed, edits) {
	collectEdit$6(lexed, edits, URL_PARSE_EMPTY_RE, "no-url-parse-static-empty", true, () => "null");
	collectEdit$6(lexed, edits, CRC32_EMPTY_RE, "no-zlib-crc32-empty-string", true, () => "0");
	collectEdit$6(lexed, edits, ATOB_BTOA_EMPTY_RE, "no-atob-btoa-empty-string", true, () => "''");
	collectEdit$6(lexed, edits, URI_EMPTY_RE, "no-encode-decode-uri-empty-string", true, () => "''");
	collectPass44Edits(lexed, edits);
	collectPass45And46Edits(lexed, edits);
	collectPass47To51Edits(lexed, edits);
}

const STRIPVT_EMPTY_RE = /\bstripVTControlCharacters\s*\(\s*['"]['"]\s*\)/gu;
const BUFFER_FROM_EMPTY_ENC_RE = /\bBuffer\.from\s*\(\s*['"]['"]\s*,\s*['"][a-z0-9-]+['"]\s*\)/gu;
const INTL_LOCALES_EMPTY_RE = /\bIntl\.[A-Za-z]+\.supportedLocalesOf\s*\(\s*\[\s*\]\s*\)/gu;
const NEW_HEADERS_EMPTY_ARR_RE = /\bnew\s+Headers\s*\(\s*\[\s*\]\s*\)/gu;
const REFLECT_OWNKEYS_EMPTY_RE = /\bReflect\.ownKeys\s*\(\s*\{\s*\}\s*\)/gu;
const MATH_CLZ32_ONE_NEG_RE = /\bMath\.clz32\s*\(\s*(1|-1)\s*\)/gu;
const MATH_LOG2_TWO_RE = /\bMath\.log2\s*\(\s*2\s*\)/gu;
const MATH_LOG10_TEN_RE = /\bMath\.log10\s*\(\s*10\s*\)/gu;
const MATH_SIGN_LIT_RE = /\bMath\.sign\s*\(\s*(0|1|-1)\s*\)/gu;
const MATH_CBRT_NEG_ONE_RE = /\bMath\.cbrt\s*\(\s*-1\s*\)/gu;
const OBJ_OWN_DESC_EMPTY_RE = /\bObject\.getOwnPropertyDescriptors\s*\(\s*\{\s*\}\s*\)/gu;
const TYPED_ARR_FROM_EMPTY_STR_RE = /\b(Uint8|Int32|Float64)Array\.from\s*\(\s*['"]['"]\s*\)/gu;
const NEW_SEARCHPARAMS_EMPTY_ARR_RE = /\bnew\s+URLSearchParams\s*\(\s*\[\s*\]\s*\)/gu;
const DOUBLE_COERCE_RE = /\b(Boolean|String|Number)\s*\(\s*\1\s*\(\s*([^()\n]+?)\s*\)\s*\)/gu;
const TS_CASE_EMPTY_RE = /\b(Uppercase|Lowercase|Capitalize|Uncapitalize)<\s*['"]['"]\s*>/gu;
const TS_PICK_KEYOF_SELF_RE = /\bPick<\s*([A-Za-z_$][\w$]*)\s*,\s*keyof\s+\1\s*>/gu;
const TS_NONNULLABLE_PRIM_RE = /\bNonNullable<\s*(string|number|boolean|symbol|bigint)\s*>/gu;
const DOUBLE_BANG_BOOL_RE = /!!\s*(Boolean\s*\()/gu;
const JSON_STR_NULL_RE = /\bJSON\.stringify\s*\(\s*null\s*\)/gu;
const JSON_STR_BOOL_RE = /\bJSON\.stringify\s*\(\s*(true|false)\s*\)/gu;
const JSON_STR_EMPTY_OBJ_RE = /\bJSON\.stringify\s*\(\s*\{\s*\}\s*\)/gu;
const JSON_STR_EMPTY_ARR_RE = /\bJSON\.stringify\s*\(\s*\[\s*\]\s*\)/gu;
const JSON_STR_EMPTY_STR_RE = /\bJSON\.stringify\s*\(\s*['"]['"]\s*\)/gu;
const CASE_EMPTY_RULE_MAP = {
	Uppercase: "no-ts-uppercase-empty-literal",
	Lowercase: "no-ts-lowercase-empty-literal",
	Capitalize: "no-ts-capitalize-empty-literal",
	Uncapitalize: "no-ts-uncapitalize-empty-literal"
};
function collectEdit$5(lexed, edits, re, rule, useStrings, buildReplacement) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectPass39MathEdits(lexed, edits) {
	collectEdit$5(lexed, edits, MATH_CLZ32_ONE_NEG_RE, "no-math-clz32-one-or-neg-one", false, (m) => m[1] === "1" ? "31" : "0");
	collectEdit$5(lexed, edits, MATH_LOG2_TWO_RE, "no-math-log2-two-literal", false, () => "1");
	collectEdit$5(lexed, edits, MATH_LOG10_TEN_RE, "no-math-log10-ten-literal", false, () => "1");
	collectEdit$5(lexed, edits, MATH_SIGN_LIT_RE, "no-math-sign-literal", false, (m) => m[1]);
	collectEdit$5(lexed, edits, MATH_CBRT_NEG_ONE_RE, "no-math-cbrt-neg-one", false, () => "-1");
}
function collectPass40And41Edits(lexed, edits) {
	TS_CASE_EMPTY_RE.lastIndex = 0;
	let m;
	while ((m = TS_CASE_EMPTY_RE.exec(lexed.codeWithStrings)) !== null) {
		if (isOffsetInNonCode(lexed.nonCodeSpans, m.index)) continue;
		const rule = CASE_EMPTY_RULE_MAP[m[1]];
		if (!rule) continue;
		edits.push({
			start: m.index,
			end: m.index + m[0].length,
			replacement: "''",
			rule
		});
	}
	collectEdit$5(lexed, edits, TS_PICK_KEYOF_SELF_RE, "no-ts-pick-keyof-same-ident", false, (match) => match[1]);
	collectEdit$5(lexed, edits, TS_NONNULLABLE_PRIM_RE, "no-ts-nonnullable-primitive", false, (match) => match[1]);
	collectEdit$5(lexed, edits, DOUBLE_BANG_BOOL_RE, "no-double-bang-boolean-call", false, (match) => match[1]);
	collectEdit$5(lexed, edits, JSON_STR_NULL_RE, "no-json-stringify-null-literal", false, () => "'null'");
	collectEdit$5(lexed, edits, JSON_STR_BOOL_RE, "no-json-stringify-boolean-literal", false, (match) => `'${match[1]}'`);
	collectEdit$5(lexed, edits, JSON_STR_EMPTY_OBJ_RE, "no-json-stringify-empty-object", false, () => "'{}'");
	collectEdit$5(lexed, edits, JSON_STR_EMPTY_ARR_RE, "no-json-stringify-empty-array", false, () => "'[]'");
	collectEdit$5(lexed, edits, JSON_STR_EMPTY_STR_RE, "no-json-stringify-empty-string", true, () => `'""'`);
}
function collectPass37To41Edits(lexed, edits) {
	collectEdit$5(lexed, edits, STRIPVT_EMPTY_RE, "no-util-stripvt-empty-string", true, () => "''");
	collectEdit$5(lexed, edits, BUFFER_FROM_EMPTY_ENC_RE, "no-buffer-from-empty-encoded-string", true, () => "Buffer.alloc(0)");
	collectEdit$5(lexed, edits, INTL_LOCALES_EMPTY_RE, "no-intl-supported-locales-empty", false, () => "[]");
	collectEdit$5(lexed, edits, NEW_HEADERS_EMPTY_ARR_RE, "no-new-headers-empty-array", false, () => "new Headers()");
	collectEdit$5(lexed, edits, REFLECT_OWNKEYS_EMPTY_RE, "no-reflect-ownkeys-empty-object", false, () => "[]");
	collectEdit$5(lexed, edits, OBJ_OWN_DESC_EMPTY_RE, "no-object-getownpropertydescriptors-empty", false, () => "{}");
	collectEdit$5(lexed, edits, TYPED_ARR_FROM_EMPTY_STR_RE, "no-typed-array-from-empty-string", true, (m) => `new ${m[1]}Array(0)`);
	collectEdit$5(lexed, edits, NEW_SEARCHPARAMS_EMPTY_ARR_RE, "no-new-urlsearchparams-empty-array", false, () => "new URLSearchParams()");
	collectEdit$5(lexed, edits, DOUBLE_COERCE_RE, "no-double-primitive-coercion-call", false, (m) => `${m[1]}(${m[2]})`);
	collectPass39MathEdits(lexed, edits);
	collectPass40And41Edits(lexed, edits);
	collectPass42To46Edits(lexed, edits);
}

const URL_CANPARSE_EMPTY_RE = /\bURL\.canParse\s*\(\s*['"]['"]\s*\)/gu;
const BUFFER_FROM_EMPTY_ARR_RE = /\bBuffer\.from\s*\(\s*\[\s*\]\s*\)/gu;
const BUFFER_BYTELENGTH_EMPTY_RE = /\bBuffer\.byteLength\s*\(\s*['"]['"]\s*(?:,[^)\n]*)?\)/gu;
const BUFFER_ISENCODING_EMPTY_RE = /\bBuffer\.isEncoding\s*\(\s*['"]['"]\s*\)/gu;
const ARRAY_OF_EMPTY_RE = /\bArray\.of\s*\(\s*\)/gu;
const ARRAY_FROM_EMPTY_STR_RE = /\bArray\.from\s*\(\s*['"]['"]\s*\)/gu;
const TYPED_ARRAY_OF_EMPTY_RE = /\b(Uint8|Int32|Float64)Array\.of\s*\(\s*\)/gu;
const NEW_SET_SIZE_EMPTY_RE = /\bnew\s+Set\s*\(\s*\)\.size\b/gu;
const NEW_MAP_SIZE_EMPTY_RE = /\bnew\s+Map\s*\(\s*\)\.size\b/gu;
const MATH_ACOS_ONE_RE = /\bMath\.acos\s*\(\s*1\s*\)/gu;
const MATH_ACOSH_ONE_RE = /\bMath\.acosh\s*\(\s*1\s*\)/gu;
const MATH_ATAN2_ZERO_ONE_RE = /\bMath\.atan2\s*\(\s*0\s*,\s*1\s*\)/gu;
const MATH_LOG_ONE_RE = /\bMath\.log\s*\(\s*1\s*\)/gu;
const MATH_ASINH_ZERO_RE = /\bMath\.asinh\s*\(\s*0\s*\)/gu;
const MATH_ATANH_ZERO_RE = /\bMath\.atanh\s*\(\s*0\s*\)/gu;
const BIGINT_OF_BIGINT_RE = /\bBigInt\s*\(\s*(\d+n)\s*\)/gu;
const REGEXP_ESCAPE_EMPTY_RE = /\bRegExp\.escape\s*\(\s*['"]['"]\s*\)/gu;
const TS_NEVER_UTIL_RE = /\b(Readonly|Uppercase|Lowercase|Capitalize|Uncapitalize|Awaited)<\s*never\s*>/gu;
const TS_UNKNOWN_UTIL_RE = /\b(Partial|Required|Readonly)<\s*unknown\s*>/gu;
const NEVER_UTIL_RULE_MAP = {
	Readonly: "no-ts-readonly-never",
	Uppercase: "no-ts-uppercase-never",
	Lowercase: "no-ts-lowercase-never",
	Capitalize: "no-ts-capitalize-never",
	Uncapitalize: "no-ts-uncapitalize-never",
	Awaited: "no-ts-awaited-never"
};
const UNKNOWN_UTIL_RULE_MAP = {
	Partial: "no-ts-partial-unknown",
	Required: "no-ts-required-unknown",
	Readonly: "no-ts-readonly-unknown"
};
function collectEdit$4(lexed, edits, re, rule, useStrings, buildReplacement) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectMappedUtilityEdits(lexed, edits, re, ruleMap, replacement) {
	re.lastIndex = 0;
	let m;
	while ((m = re.exec(lexed.codeText)) !== null) {
		if (isOffsetInNonCode(lexed.nonCodeSpans, m.index)) continue;
		const rule = ruleMap[m[1]];
		if (!rule) continue;
		edits.push({
			start: m.index,
			end: m.index + m[0].length,
			replacement,
			rule
		});
	}
}
function collectPass34MathEdits(lexed, edits) {
	collectEdit$4(lexed, edits, MATH_ACOS_ONE_RE, "no-math-acos-one-literal", false, () => "0");
	collectEdit$4(lexed, edits, MATH_ACOSH_ONE_RE, "no-math-acosh-one-literal", false, () => "0");
	collectEdit$4(lexed, edits, MATH_ATAN2_ZERO_ONE_RE, "no-math-atan2-zero-one", false, () => "0");
	collectEdit$4(lexed, edits, MATH_LOG_ONE_RE, "no-math-log-one-literal", false, () => "0");
	collectEdit$4(lexed, edits, MATH_ASINH_ZERO_RE, "no-math-asinh-zero-literal", false, () => "0");
	collectEdit$4(lexed, edits, MATH_ATANH_ZERO_RE, "no-math-atanh-zero-literal", false, () => "0");
}
function collectPass32To36Edits(lexed, edits) {
	collectEdit$4(lexed, edits, URL_CANPARSE_EMPTY_RE, "no-url-canparse-empty-string", true, () => "false");
	collectEdit$4(lexed, edits, BUFFER_FROM_EMPTY_ARR_RE, "no-buffer-from-empty-array", false, () => "Buffer.alloc(0)");
	collectEdit$4(lexed, edits, BUFFER_BYTELENGTH_EMPTY_RE, "no-buffer-bytelength-empty-string", true, () => "0");
	collectEdit$4(lexed, edits, BUFFER_ISENCODING_EMPTY_RE, "no-buffer-isencoding-empty-string", true, () => "false");
	collectEdit$4(lexed, edits, ARRAY_OF_EMPTY_RE, "no-array-of-empty-call", false, () => "[]");
	collectEdit$4(lexed, edits, ARRAY_FROM_EMPTY_STR_RE, "no-array-from-empty-string", true, () => "[]");
	collectEdit$4(lexed, edits, TYPED_ARRAY_OF_EMPTY_RE, "no-typed-array-of-empty", false, (m) => `new ${m[1]}Array(0)`);
	collectEdit$4(lexed, edits, NEW_SET_SIZE_EMPTY_RE, "no-new-set-size-empty", false, () => "0");
	collectEdit$4(lexed, edits, NEW_MAP_SIZE_EMPTY_RE, "no-new-map-size-empty", false, () => "0");
	collectPass34MathEdits(lexed, edits);
	collectEdit$4(lexed, edits, BIGINT_OF_BIGINT_RE, "no-bigint-of-bigint-literal", false, (m) => m[1]);
	collectEdit$4(lexed, edits, REGEXP_ESCAPE_EMPTY_RE, "no-regexp-escape-empty-string", true, () => "''");
	collectMappedUtilityEdits(lexed, edits, TS_NEVER_UTIL_RE, NEVER_UTIL_RULE_MAP, "never");
	collectMappedUtilityEdits(lexed, edits, TS_UNKNOWN_UTIL_RE, UNKNOWN_UTIL_RULE_MAP, "unknown");
	collectPass37To41Edits(lexed, edits);
}

const NEW_HEADERS_EMPTY_RE = /\bnew\s+Headers\s*\(\s*\{\s*\}\s*\)/gu;
const NEW_TRANSFORM_EMPTY_RE = /\bnew\s+TransformStream\s*\(\s*\{\s*\}\s*\)/gu;
const NEW_SEARCHPARAMS_EMPTY_OBJ_RE = /\bnew\s+URLSearchParams\s*\(\s*\{\s*\}\s*\)/gu;
const NEW_SEARCHPARAMS_EMPTY_STR_RE = /\bnew\s+URLSearchParams\s*\(\s*['"]['"]\s*\)/gu;
const ABORT_UNDEFINED_RE = /\.abort\s*\(\s*undefined\s*\)/gu;
const PATH_ISABSOLUTE_EMPTY_RE = /\bpath\.(?:posix\.|win32\.)?isAbsolute\s*\(\s*['"]['"]\s*\)/gu;
const PATH_FORMAT_EMPTY_RE = /\bpath\.(?:posix\.|win32\.)?format\s*\(\s*\{\s*\}\s*\)/gu;
const EMPTY_ARR_LASTINDEXOF_RE = /\[\s*\]\.lastIndexOf\s*\([^)\n]*\)/gu;
const EMPTY_ARR_TOSPLICED_RE = /\[\s*\]\.toSpliced\s*\(\s*\d+\s*,\s*\d+\s*\)/gu;
const OBJECT_DOUBLE_LOCK_RE = /\bObject\.(freeze|seal|preventExtensions)\s*\(\s*Object\.\1\s*\(\s*([^()\n]+?)\s*\)\s*\)/gu;
const MATH_COS_ZERO_RE = /\bMath\.cos\s*\(\s*0\s*\)/gu;
const MATH_COSH_ZERO_RE = /\bMath\.cosh\s*\(\s*0\s*\)/gu;
const MATH_LOG1P_ZERO_RE = /\bMath\.log1p\s*\(\s*0\s*\)/gu;
const MATH_EXPM1_ZERO_RE = /\bMath\.expm1\s*\(\s*0\s*\)/gu;
const MATH_CBRT_ZERO_ONE_RE = /\bMath\.cbrt\s*\(\s*(0|1)\s*\)/gu;
const MATH_SQRT_ZERO_ONE_RE = /\bMath\.sqrt\s*\(\s*(0|1)\s*\)/gu;
const MATH_LOG2_10_ONE_RE = /\bMath\.(?:log2|log10)\s*\(\s*1\s*\)/gu;
const TS_NESTED_CAP_NOINFER_RE = /\b(Capitalize|Uncapitalize|NoInfer)<\s*\1<\s*((?:[^<>\n]|<[^<>\n]+>)+?)\s*>\s*>/gu;
const TS_UTILITY_NEVER_RE = /\b(Required|Partial|NonNullable)<\s*never\s*>/gu;
const TS_AWAITED_PRIMITIVE_RE = /\bAwaited<\s*(string|number|boolean|null|undefined|void|symbol|bigint)\s*>/gu;
function collectEdit$3(lexed, edits, re, rule, useStrings, buildReplacement) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectObjectDoubleLockEdits(lexed, edits) {
	OBJECT_DOUBLE_LOCK_RE.lastIndex = 0;
	let m;
	while ((m = OBJECT_DOUBLE_LOCK_RE.exec(lexed.codeText)) !== null) {
		if (isOffsetInNonCode(lexed.nonCodeSpans, m.index)) continue;
		const fn = m[1];
		const rule = fn === "freeze" ? "no-object-freeze-double-call" : fn === "seal" ? "no-object-seal-double-call" : "no-object-preventextensions-double-call";
		edits.push({
			start: m.index,
			end: m.index + m[0].length,
			replacement: `Object.${fn}(${m[2]})`,
			rule
		});
	}
}
function collectPass30TsEdits(lexed, edits) {
	TS_NESTED_CAP_NOINFER_RE.lastIndex = 0;
	let m;
	while ((m = TS_NESTED_CAP_NOINFER_RE.exec(lexed.codeText)) !== null) {
		if (isOffsetInNonCode(lexed.nonCodeSpans, m.index)) continue;
		const kind = m[1];
		const rule = kind === "Capitalize" ? "no-ts-capitalize-of-capitalize" : kind === "Uncapitalize" ? "no-ts-uncapitalize-of-uncapitalize" : "no-ts-noinfer-of-noinfer";
		edits.push({
			start: m.index,
			end: m.index + m[0].length,
			replacement: `${kind}<${m[2]}>`,
			rule
		});
	}
	TS_UTILITY_NEVER_RE.lastIndex = 0;
	while ((m = TS_UTILITY_NEVER_RE.exec(lexed.codeText)) !== null) {
		if (isOffsetInNonCode(lexed.nonCodeSpans, m.index)) continue;
		const kind = m[1];
		const rule = kind === "Required" ? "no-ts-required-never" : kind === "Partial" ? "no-ts-partial-never" : "no-ts-nonnullable-never";
		edits.push({
			start: m.index,
			end: m.index + m[0].length,
			replacement: "never",
			rule
		});
	}
	collectEdit$3(lexed, edits, TS_AWAITED_PRIMITIVE_RE, "no-ts-awaited-primitive", false, (match) => match[1]);
}
function collectPass29MathEdits(lexed, edits) {
	collectEdit$3(lexed, edits, MATH_COS_ZERO_RE, "no-math-cos-zero-literal", false, () => "1");
	collectEdit$3(lexed, edits, MATH_COSH_ZERO_RE, "no-math-cosh-zero-literal", false, () => "1");
	collectEdit$3(lexed, edits, MATH_LOG1P_ZERO_RE, "no-math-log1p-zero-literal", false, () => "0");
	collectEdit$3(lexed, edits, MATH_EXPM1_ZERO_RE, "no-math-expm1-zero-literal", false, () => "0");
	collectEdit$3(lexed, edits, MATH_CBRT_ZERO_ONE_RE, "no-math-cbrt-zero-or-one", false, (m) => m[1]);
	collectEdit$3(lexed, edits, MATH_SQRT_ZERO_ONE_RE, "no-math-sqrt-zero-or-one", false, (m) => m[1]);
	collectEdit$3(lexed, edits, MATH_LOG2_10_ONE_RE, "no-math-log2-log10-one-literal", false, () => "0");
}
function collectPass27To31Edits(lexed, edits) {
	collectEdit$3(lexed, edits, NEW_HEADERS_EMPTY_RE, "no-new-headers-empty-object", false, () => "new Headers()");
	collectEdit$3(lexed, edits, NEW_TRANSFORM_EMPTY_RE, "no-transform-stream-empty-arg", false, () => "new TransformStream()");
	collectEdit$3(lexed, edits, NEW_SEARCHPARAMS_EMPTY_OBJ_RE, "no-url-searchparams-empty-object", false, () => "new URLSearchParams()");
	collectEdit$3(lexed, edits, NEW_SEARCHPARAMS_EMPTY_STR_RE, "no-url-searchparams-empty-string", true, () => "new URLSearchParams()");
	collectEdit$3(lexed, edits, ABORT_UNDEFINED_RE, "no-abort-controller-abort-undefined", false, () => ".abort()");
	collectEdit$3(lexed, edits, PATH_ISABSOLUTE_EMPTY_RE, "no-path-isabsolute-empty-string", true, () => "false");
	collectEdit$3(lexed, edits, PATH_FORMAT_EMPTY_RE, "no-path-format-empty-object", false, () => "''");
	collectEdit$3(lexed, edits, EMPTY_ARR_LASTINDEXOF_RE, "no-array-lastindexof-empty-literal", false, () => "-1");
	collectEdit$3(lexed, edits, EMPTY_ARR_TOSPLICED_RE, "no-array-tospliced-empty-no-insert", false, () => "[]");
	collectObjectDoubleLockEdits(lexed, edits);
	collectPass29MathEdits(lexed, edits);
	collectPass30TsEdits(lexed, edits);
	collectPass32To36Edits(lexed, edits);
}

const URL_PROTOCOL_NO_COLON_RE = /(\.protocol\s*[!=]==\s*)(['"])(http|https|file|ws|wss)\2/gu;
const BLOB_EMPTY_ARRAY_RE = /\bnew\s+Blob\s*\(\s*\[\s*\]\s*\)/gu;
const EMPTY_ARR_JOIN_RE = /\[\s*\]\.join\s*\([^)\n]*\)/gu;
const EMPTY_ARR_INCLUDES_RE = /\[\s*\]\.includes\s*\([^)\n]*\)/gu;
const EMPTY_ARR_INDEXOF_RE = /\[\s*\]\.indexOf\s*\([^)\n]*\)/gu;
const EMPTY_ARR_AT_RE = /\[\s*\]\.at\s*\([^)\n]*\)/gu;
const MATH_CLZ32_ZERO_RE = /\bMath\.clz32\s*\(\s*0\s*\)/gu;
const MATH_FROUND_DOUBLE_RE = /\bMath\.fround\s*\(\s*Math\.fround\s*\(\s*([^()\n]+?)\s*\)\s*\)/gu;
const TS_NESTED_CASE_AWAITED_RE = /\b(Awaited|Uppercase|Lowercase)<\s*\1<\s*((?:[^<>\n]|<[^<>\n]+>)+?)\s*>\s*>/gu;
const TS_PRIMITIVE_WRAPPER_RE = /\b(Readonly|Partial|Required)<\s*(string|number|boolean|null|undefined|void|symbol|bigint)\s*>/gu;
const TS_NONNULLABLE_NULL_RE = /\bNonNullable<\s*(?:null|undefined)\s*>/gu;
const TS_NEVER_UNION_RE = /\bnever\s*\|\s*(string|number|boolean)\b|\b(string|number|boolean)\s*\|\s*never\b/gu;
function collectEdit$2(lexed, edits, re, rule, useStrings, buildReplacement) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectNestedCaseAwaitedEdits(lexed, edits) {
	TS_NESTED_CASE_AWAITED_RE.lastIndex = 0;
	let m;
	while ((m = TS_NESTED_CASE_AWAITED_RE.exec(lexed.codeText)) !== null) {
		if (isOffsetInNonCode(lexed.nonCodeSpans, m.index)) continue;
		const kind = m[1];
		const rule = kind === "Awaited" ? "no-ts-awaited-of-awaited" : kind === "Uppercase" ? "no-ts-uppercase-of-uppercase" : "no-ts-lowercase-of-lowercase";
		edits.push({
			start: m.index,
			end: m.index + m[0].length,
			replacement: `${kind}<${m[2]}>`,
			rule
		});
	}
}
function collectPrimitiveWrapperEdits(lexed, edits) {
	TS_PRIMITIVE_WRAPPER_RE.lastIndex = 0;
	let m;
	while ((m = TS_PRIMITIVE_WRAPPER_RE.exec(lexed.codeText)) !== null) {
		if (isOffsetInNonCode(lexed.nonCodeSpans, m.index)) continue;
		const kind = m[1];
		const rule = kind === "Readonly" ? "no-ts-readonly-primitive-alias" : kind === "Partial" ? "no-ts-partial-primitive-alias" : "no-ts-required-primitive-alias";
		edits.push({
			start: m.index,
			end: m.index + m[0].length,
			replacement: m[2],
			rule
		});
	}
}
function collectPass22To26Edits(lexed, edits) {
	collectEdit$2(lexed, edits, URL_PROTOCOL_NO_COLON_RE, "no-url-protocol-missing-colon", true, (m) => `${m[1]}${m[2]}${m[3]}:${m[2]}`);
	collectEdit$2(lexed, edits, BLOB_EMPTY_ARRAY_RE, "no-blob-empty-array-only", false, () => "new Blob()");
	collectEdit$2(lexed, edits, EMPTY_ARR_JOIN_RE, "no-array-join-empty-literal", false, () => "''");
	collectEdit$2(lexed, edits, EMPTY_ARR_INCLUDES_RE, "no-array-includes-empty-literal", false, () => "false");
	collectEdit$2(lexed, edits, EMPTY_ARR_INDEXOF_RE, "no-array-indexof-empty-literal", false, () => "-1");
	collectEdit$2(lexed, edits, EMPTY_ARR_AT_RE, "no-array-at-empty-literal", false, () => "undefined");
	collectEdit$2(lexed, edits, MATH_CLZ32_ZERO_RE, "no-math-clz32-zero-literal", false, () => "32");
	collectEdit$2(lexed, edits, MATH_FROUND_DOUBLE_RE, "no-math-fround-double-call", false, (m) => `Math.fround(${m[1]})`);
	collectNestedCaseAwaitedEdits(lexed, edits);
	collectPrimitiveWrapperEdits(lexed, edits);
	collectEdit$2(lexed, edits, TS_NONNULLABLE_NULL_RE, "no-ts-nonnullable-null-only", false, () => "never");
	collectEdit$2(lexed, edits, TS_NEVER_UNION_RE, "no-ts-never-union-redundant", false, (m) => m[1] ?? m[2]);
	collectPass27To31Edits(lexed, edits);
}

const URL_SEARCHPARAMS_QMARK_RE = /(\bnew\s+URLSearchParams\s*\(\s*['"])\?/gu;
const STRUCTURED_CLONE_LIT_RE = /\bstructuredClone\s*\(\s*(['"][^'"\n]*['"]|\d+|true|false|null|undefined)\s*\)/gu;
const FS_CHMOD_STR_OCTAL_RE = /(\bchmod(?:Sync)?\s*\([^,\n]+,\s*)['"](0?[0-7]{3,4})['"](\s*\))/gu;
const FS_MKDIR_STR_OCTAL_RE = /(\bmkdir(?:Sync)?\s*\([^,\n]+,\s*)['"](0?[0-7]{3,4})['"](\s*\))/gu;
const TYPED_ARRAY_FROM_EMPTY_RE = /\b(Uint8|Int32|Float64)Array\.from\s*\(\s*\[\s*\]\s*\)/gu;
const STRING_FROM_CHARCODE_EMPTY_RE = /\bString\.from(?:CharCode|CodePoint)\s*\(\s*\)/gu;
const MATH_SIGN_DOUBLE_RE = /\bMath\.sign\s*\(\s*Math\.sign\s*\(\s*([^()\n]+?)\s*\)\s*\)/gu;
const ARRAY_WITH_NEG_ZERO_RE = /\.with\s*\(\s*-0\s*,/gu;
const TS_NESTED_UTILITY_RE = /\b(Partial|Required|Readonly|NonNullable|Promise)<\s*\1<\s*([^<>\n]+?)\s*>\s*>/gu;
const NEGATED_BOOL_LIT_RE = /(?<!!)!\s*(true|false)\b/gu;
const IMPORT_ASSERT_ATTR_RE = /\bassert(\s*\{\s*type\s*:)/gu;
function normalizeOctalDigits(raw) {
	return raw.length === 4 && raw.startsWith("0") ? raw.slice(1) : raw;
}
function collectEdit$1(lexed, edits, re, rule, useStrings, buildReplacement) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectPass17To21Edits(lexed, edits) {
	collectEdit$1(lexed, edits, URL_SEARCHPARAMS_QMARK_RE, "no-url-searchparams-leading-qmark-literal", true, (m) => m[1]);
	collectEdit$1(lexed, edits, STRUCTURED_CLONE_LIT_RE, "no-structured-clone-primitive-literal", true, (m) => m[1]);
	collectEdit$1(lexed, edits, FS_CHMOD_STR_OCTAL_RE, "no-fs-chmod-string-octal-arg", true, (m) => `${m[1]}0o${normalizeOctalDigits(m[2])}${m[3]}`);
	collectEdit$1(lexed, edits, FS_MKDIR_STR_OCTAL_RE, "no-fs-mkdir-string-octal-arg", true, (m) => `${m[1]}0o${normalizeOctalDigits(m[2])}${m[3]}`);
	collectEdit$1(lexed, edits, TYPED_ARRAY_FROM_EMPTY_RE, "no-typed-array-from-empty", false, (m) => `new ${m[1]}Array(0)`);
	collectEdit$1(lexed, edits, STRING_FROM_CHARCODE_EMPTY_RE, "no-string-from-charcode-empty", false, () => "''");
	collectEdit$1(lexed, edits, MATH_SIGN_DOUBLE_RE, "no-math-sign-double-call", false, (m) => `Math.sign(${m[1]})`);
	collectEdit$1(lexed, edits, ARRAY_WITH_NEG_ZERO_RE, "no-array-with-negative-zero", false, () => ".with(0,");
	TS_NESTED_UTILITY_RE.lastIndex = 0;
	let utilMatch;
	while ((utilMatch = TS_NESTED_UTILITY_RE.exec(lexed.codeText)) !== null) {
		const start = utilMatch.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		const kind = utilMatch[1];
		const rule = kind === "Partial" ? "no-ts-partial-of-partial" : kind === "Required" ? "no-ts-required-of-required" : kind === "Readonly" ? "no-ts-readonly-of-readonly" : kind === "Promise" ? "no-ts-promise-of-promise" : "no-ts-nonnullable-of-nonnullable";
		edits.push({
			start,
			end: start + utilMatch[0].length,
			replacement: `${kind}<${utilMatch[2]}>`,
			rule
		});
	}
	collectEdit$1(lexed, edits, NEGATED_BOOL_LIT_RE, "no-negated-boolean-literal", false, (m) => m[1] === "true" ? "false" : "true");
	collectEdit$1(lexed, edits, IMPORT_ASSERT_ATTR_RE, "no-import-attributes-assert-keyword", false, (m) => `with${m[1]}`);
	collectPass22To26Edits(lexed, edits);
}

const BUFFER_FROM_EMPTY_RE = /\bBuffer\.from\s*\(\s*['"]['"]\s*\)/gu;
const PATH_JOIN_EMPTY_RE = /\bpath\.(?:posix\.|win32\.)?join\s*\(\s*\)/gu;
const PATH_RESOLVE_EMPTY_RE = /\bpath\.(?:posix\.|win32\.)?resolve\s*\(\s*\)/gu;
const PATH_JOIN_EMPTY_STR_RE = /\bpath\.(?:posix\.|win32\.)?join\s*\(\s*['"]['"]\s*\)/gu;
const KILL_MAGIC_SIGKILL_RE = /\.kill\s*\(\s*9\s*\)/gu;
const STRING_TRIM_TWICE_RE = /\.trim\s*\(\s*\)\.trim(?:Start|End)?\s*\(\s*\)/gu;
const OBJECT_ASSIGN_EMPTY_EMPTY_RE = /\bObject\.assign\s*\(\s*\{\s*\}\s*,\s*\{\s*\}\s*\)/gu;
const NEW_SET_SPREAD_RE = /\bnew\s+Set\s*\(\s*\[\s*\.\.\.\s*([A-Za-z_$][\w$]*)\s*\]\s*\)/gu;
const MATH_ABS_DOUBLE_RE = /\bMath\.abs\s*\(\s*Math\.abs\s*\(\s*([^()\n]+?)\s*\)\s*\)/gu;
const TS_UNNECESSARY_CONSTRAINT_RE = /<([A-Za-z_$][\w$]*)\s+extends\s+(?:any|unknown)\s*>/gu;
const TS_AS_SAME_PRIMITIVE_RE = /(?<=["'])\s+as\s+string\b|\b(\d+)\s+as\s+number\b|\b(true|false)\s+as\s+boolean\b/gu;
const TS_REDUNDANT_UNION_DUP_RE = /\b(string|number|boolean|null|undefined|unknown|void)\s*\|\s*\1\b/gu;
const TS_DUP_READONLY_RE = /\breadonly\s+readonly\b/gu;
const DOUBLE_AWAIT_RE = /\bawait\s+await\b/gu;
const AWAIT_PRIMITIVE_LITERAL_RE = /\bawait\s+(['"][^'"\n]*['"]|\d+|true|false|null|undefined)\b/gu;
function collectEdit(lexed, edits, re, rule, useStrings, allowStringStart, buildReplacement) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		if (!allowStringStart && isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectPass12To16Edits(lexed, edits) {
	collectEdit(lexed, edits, BUFFER_FROM_EMPTY_RE, "no-buffer-from-empty-string", true, false, () => "Buffer.alloc(0)");
	collectEdit(lexed, edits, PATH_JOIN_EMPTY_RE, "no-path-join-empty-only", false, false, () => "'.'");
	collectEdit(lexed, edits, PATH_RESOLVE_EMPTY_RE, "no-path-resolve-empty-only", false, false, () => "process.cwd()");
	collectEdit(lexed, edits, PATH_JOIN_EMPTY_STR_RE, "no-path-join-empty-string-only", true, false, () => "'.'");
	collectEdit(lexed, edits, KILL_MAGIC_SIGKILL_RE, "no-process-kill-magic-sigkill", false, false, () => ".kill('SIGKILL')");
	collectEdit(lexed, edits, STRING_TRIM_TWICE_RE, "no-string-trim-twice", false, false, () => ".trim()");
	collectEdit(lexed, edits, OBJECT_ASSIGN_EMPTY_EMPTY_RE, "no-object-assign-empty-empty", false, false, () => "{}");
	collectEdit(lexed, edits, NEW_SET_SPREAD_RE, "no-new-set-redundant-spread", false, false, (m) => `new Set(${m[1]})`);
	collectEdit(lexed, edits, MATH_ABS_DOUBLE_RE, "no-math-abs-double-call", false, false, (m) => `Math.abs(${m[1]})`);
	collectEdit(lexed, edits, TS_UNNECESSARY_CONSTRAINT_RE, "no-ts-unnecessary-type-constraint", false, false, (m) => `<${m[1]}>`);
	collectEdit(lexed, edits, TS_AS_SAME_PRIMITIVE_RE, "no-ts-as-same-primitive", true, false, (m) => m[1] ?? m[2] ?? "");
	collectEdit(lexed, edits, TS_REDUNDANT_UNION_DUP_RE, "no-ts-redundant-type-union-dup", false, false, (m) => m[1]);
	collectEdit(lexed, edits, TS_DUP_READONLY_RE, "no-ts-duplicate-readonly-modifier", false, false, () => "readonly");
	collectEdit(lexed, edits, DOUBLE_AWAIT_RE, "no-double-await", false, false, () => "await");
	collectEdit(lexed, edits, AWAIT_PRIMITIVE_LITERAL_RE, "no-await-non-async-literal", true, false, (m) => m[1]);
	collectPass17To21Edits(lexed, edits);
}

const ARRAY_TYPE_UNION_RE = /\(([^()\n|]+\|[^()\n]+)\)\[\]/gu;
const PARSEINT_MISSING_RADIX_RE = /\bNumber\.parseInt\s*\(\s*([^(),\n]+?)\s*\)/gu;
const DOUBLE_SEMICOLON_RE = /;;([ \t]*)$/gmu;
const ARRAY_TYPE_OBJECT_RE = /(\{[^{}\n]+\})\[\]/gu;
const OBJECT_IS_NAN_RE = /\bObject\.is\s*\(\s*([^,\n]+?)\s*,\s*NaN\s*\)/gu;
const DOUBLE_NOT_BOOL_LIT_RE = /!!\s*(true|false)\b/gu;
const ARRAY_FROM_EMPTY_RE = /\bArray\.from\s*\(\s*\[\s*\]\s*\)/gu;
const TS_BOXED_WRAPPER_RE = /((?:\b(?:const|let|type|interface)\s+[A-Za-z_$][\w$]*|[(,]\s*[A-Za-z_$][\w$]*\??|\))\s*:\s*)(String|Number|Boolean|Symbol|Object)\b(?!\s*[.(<])/gu;
const UTF8_HYPHEN_NODE_RE = /((?:\bBuffer\.from|\b(?:read|write|append)File(?:Sync)?|\.toString)\s*\([^)\n]*)(['"])utf-8\2/gu;
const ZLIB_STRATEGY_CONSTANT_RE = /\bzlib\.(Z_FIXED|Z_RLE|Z_HUFFMAN_ONLY|Z_FILTERED|Z_DEFAULT_STRATEGY)\b/gu;
const BOOLEAN_CTOR_LITERAL_RE = /\bBoolean\s*\(\s*(true|false|null|undefined|0|1)\s*\)/gu;
function collectCodeEdit(lexed, edits, re, rule, useStrings, buildReplacement) {
	const haystack = useStrings ? lexed.codeWithStrings : lexed.codeText;
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(haystack)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectPass9Edits(lexed, edits) {
	collectCodeEdit(lexed, edits, ARRAY_TYPE_UNION_RE, "no-array-type-union-brackets", true, (m) => `Array<${m[1].trim()}>`);
	collectCodeEdit(lexed, edits, PARSEINT_MISSING_RADIX_RE, "no-parseint-missing-radix", true, (m) => `Number.parseInt(${m[1]}, 10)`);
	collectCodeEdit(lexed, edits, DOUBLE_SEMICOLON_RE, "no-double-semicolon", false, (m) => `;${m[1]}`);
	collectCodeEdit(lexed, edits, ARRAY_TYPE_OBJECT_RE, "no-array-type-object-brackets", true, (m) => `Array<${m[1]}>`);
	collectCodeEdit(lexed, edits, OBJECT_IS_NAN_RE, "no-object-is-nan", false, (m) => `Number.isNaN(${m[1]})`);
	collectCodeEdit(lexed, edits, DOUBLE_NOT_BOOL_LIT_RE, "no-redundant-double-not-boolean-literal", false, (m) => m[1]);
	collectCodeEdit(lexed, edits, ARRAY_FROM_EMPTY_RE, "no-array-from-empty-literal", false, () => "[]");
	collectCodeEdit(lexed, edits, TS_BOXED_WRAPPER_RE, "no-ts-boxed-wrapper-type", false, (m) => `${m[1]}${m[2].toLowerCase()}`);
	collectCodeEdit(lexed, edits, UTF8_HYPHEN_NODE_RE, "no-utf8-hyphen-node-encoding", true, (m) => `${m[1]}${m[2]}utf8${m[2]}`);
	collectCodeEdit(lexed, edits, ZLIB_STRATEGY_CONSTANT_RE, "no-deprecated-zlib-strategy-constants", false, (m) => `zlib.constants.${m[1]}`);
	collectCodeEdit(lexed, edits, BOOLEAN_CTOR_LITERAL_RE, "no-boolean-constructor-literal", false, (m) => m[1] === "true" || m[1] === "1" ? "true" : "false");
	collectPass12To16Edits(lexed, edits);
}

const UNCACHED_FOR_RE = /\bfor\s*\(\s*let\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);\s*\1\s*<\s*([A-Za-z_$][\w$.[\]'"]*)\.length\s*;/gu;
const FOR_STEP_INCDEC_RE = /\bfor\s*\([^;]+;[^;]+;\s*([A-Za-z_$][\w$]*)(\+\+|--)\s*\)/gu;
const OBJECT_CREATE_NULL_RE = /\bObject\.create\s*\(\s*null\s*\)/gu;
const VOID_ZERO_RE = /\bvoid\s+0\b/gu;
const LEGACY_GLOBAL_RE = /(?:^|[^\w.$])(global)\.(?=[A-Za-z_$])/gu;
const OS_PLATFORM_ARCH_RE = /\bos\.(platform|arch)\s*\(\s*\)/gu;
const TRIM_ALIAS_RE = /\.trim(Left|Right)\s*\(\s*\)/gu;
const COMPARE_NAN_RE = /([A-Za-z_$][\w$.[\]]*)\s*([!=]==)\s*NaN\b/gu;
const STRING_OCTAL_MODE_RE = /(\bmode\s*:\s*)['"](0?[0-7]{3,4})['"]/gu;
const THROW_ERROR_WITHOUT_NEW_RE = /\bthrow\s+((?:Type|Range|Syntax|Reference|URI|Eval|Aggregate)?Error)\s*\(/gu;
const DEBUGGER_STATEMENT_LINE_RE = /^[ \t]*debugger\s*;?[ \t]*\r?\n?/gmu;
const UNPREFIXED_NODE_BUILTIN_RE = /(\bfrom\s+)(['"])((?:fs|path|os|crypto|child_process|url|util|stream|http|https|net|tls|dns|zlib|events|buffer|timers|worker_threads|perf_hooks|readline|module|v8|vm|tty|inspector|async_hooks)(?:\/[a-z]+)?|assert\/strict)\2/gu;
const NON_STRICT_ASSERT_IMPORT_RE = /(\bfrom\s+)(['"])(?:node:)?assert\2/gu;
const READFILE_TOSTRING_UTF8_RE = /\breadFileSync\s*\(\s*([^,)\n]+?)\s*\)\.toString\s*\(\s*(?:['"]utf-?8['"])?\s*\)/gu;
const BUFFER_FROM_BYTE_LENGTH_RE = /\bBuffer\.from\s*\(\s*([^,)\n]+?)\s*\)\.(?:length|byteLength)\b/gu;
const NEW_DATE_NOW_REDUNDANT_RE = /\bnew\s+Date\s*\(\s*Date\.now\s*\(\s*\)\s*\)/gu;
const GENERIC_NEW_ARRAY_SINGLE_RE = /\bnew\s+Array\s*<([^>\n]+)>\s*\(\s*([^,)\n]+?)\s*\)/gu;
const ZLIB_LEGACY_CONSTANT_RE = /\bzlib\.(Z_(?:NO_FLUSH|SYNC_FLUSH|FULL_FLUSH|FINISH|OK|BEST_SPEED|BEST_COMPRESSION|DEFAULT_COMPRESSION))\b/gu;
const OS_GET_NETWORK_INTERFACES_RE = /\bos\.getNetworkInterfaces\s*\(/gu;
const ARRAY_TYPE_NON_SIMPLE_RE = /\b((?:Promise|Record|Readonly|Partial|Required|Omit|Pick|Map|Set)<[^>\n]+>)\[\]/gu;
const INSTANCEOF_BUFFER_RE = /([A-Za-z_$][\w$.[\]]*)\s+instanceof\s+Buffer\b/gu;
const DEPRECATED_UCS2_ENCODING_RE = /(\.(?:toString|write|from)\s*\([^)\n]*)(['"])ucs-?2\2/gu;
const LENGTH_ALIAS_CANDIDATES = [
	"length",
	"len",
	"end",
	"count"
];
function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
function pickLengthBindingName(initCode, bodyCode) {
	for (let i = 0, { length } = LENGTH_ALIAS_CANDIDATES; i < length; i += 1) {
		const candidate = LENGTH_ALIAS_CANDIDATES[i];
		const re = new RegExp(`(?<![.\\w$])${candidate}(?![\\w$])`, "u");
		if (!re.test(initCode) && !re.test(bodyCode)) return candidate;
	}
	return "loopLen";
}
function mutatesCollection(expr, bodyCode) {
	const escaped = escapeRegExp(expr);
	return new RegExp(`(?:^|[^\\w$.])${escaped}\\s*(?:\\.\\s*(?:push|pop|shift|unshift|splice)\\s*\\(|\\.\\s*length\\s*=(?!=))`, "u").test(bodyCode);
}
function extractForLoopBody(codeText, forStart) {
	const openParen = codeText.indexOf("(", forStart);
	if (openParen === -1) return "";
	const closeParen = findBalancedClose(codeText, openParen, "(", ")");
	if (closeParen === -1) return "";
	let pos = closeParen + 1;
	const { length } = codeText;
	while (pos < length && /\s/u.test(codeText[pos])) pos += 1;
	if (codeText[pos] === "{") {
		const closeBrace = findBalancedClose(codeText, pos, "{", "}");
		if (closeBrace !== -1) return codeText.slice(pos, closeBrace + 1);
	}
	const semi = codeText.indexOf("\n", pos);
	return semi === -1 ? codeText.slice(pos) : codeText.slice(pos, semi);
}
function collectUncachedForLengthEdits(lexed, edits) {
	UNCACHED_FOR_RE.lastIndex = 0;
	let match;
	while ((match = UNCACHED_FOR_RE.exec(lexed.codeText)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		const idxName = match[1];
		const initTrimmed = lexed.source.slice(start + match[0].indexOf("=") + 1, start + match[0].indexOf(";")).trim();
		const exprStartOffset = match[0].lastIndexOf("<") + 1;
		const rawExpr = lexed.source.slice(start + exprStartOffset, start + match[0].lastIndexOf(".length")).trim();
		if (!rawExpr || rawExpr.includes("(")) continue;
		const bodyCode = extractForLoopBody(lexed.codeText, start);
		if (mutatesCollection(rawExpr, bodyCode)) continue;
		const lenVar = pickLengthBindingName(match[2], bodyCode);
		const destructure = lenVar === "length" ? `{ length } = ${rawExpr}` : `{ length: ${lenVar} } = ${rawExpr}`;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: `for (let ${idxName} = ${initTrimmed}, ${destructure}; ${idxName} < ${lenVar};`,
			rule: "no-uncached-for-length"
		});
	}
}
function collectIncrementDecrementEdits(lexed, edits) {
	FOR_STEP_INCDEC_RE.lastIndex = 0;
	let match;
	while ((match = FOR_STEP_INCDEC_RE.exec(lexed.codeText)) !== null) {
		const varName = match[1];
		const op = match[2];
		const opIdx = match.index + match[0].lastIndexOf(op);
		if (isOffsetInNonCode(lexed.nonCodeSpans, opIdx)) continue;
		const stepStart = opIdx - varName.length;
		edits.push({
			start: stepStart,
			end: opIdx + 2,
			replacement: `${varName} ${op === "++" ? "+= 1" : "-= 1"}`,
			rule: "no-increment-decrement-operator"
		});
	}
}
function collectPatternReplace(lexed, edits, re, rule, buildReplacement) {
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(lexed.codeText)) !== null) {
		const spec = buildReplacement(match);
		const start = match.index + spec.startOffset;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + spec.length,
			replacement: spec.replacement,
			rule
		});
	}
}
function collectCompareNanEdits(lexed, edits) {
	COMPARE_NAN_RE.lastIndex = 0;
	let match;
	while ((match = COMPARE_NAN_RE.exec(lexed.codeText)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		let prev = start - 1;
		while (prev >= 0 && /\s/u.test(lexed.codeText[prev])) prev -= 1;
		const prevCh = prev >= 0 ? lexed.codeText[prev] : "";
		if (prevCh === "." || prevCh === "+" || prevCh === "-" || prevCh === "*" || prevCh === "/" || prevCh === "%" || prevCh === ")" || prevCh === "]") continue;
		const expr = lexed.source.slice(start, start + match[1].length).trim();
		const replacement = match[2] === "===" ? `Number.isNaN(${expr})` : `!Number.isNaN(${expr})`;
		edits.push({
			start,
			end: start + match[0].length,
			replacement,
			rule: "no-compare-nan"
		});
	}
}
function collectStringOctalModeEdits(lexed, edits) {
	STRING_OCTAL_MODE_RE.lastIndex = 0;
	let match;
	while ((match = STRING_OCTAL_MODE_RE.exec(lexed.codeWithStrings)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		const prefix = lexed.source.slice(start, start + match[1].length);
		const rawDigits = match[2];
		const normalizedDigits = rawDigits.length === 4 && rawDigits.startsWith("0") ? rawDigits.slice(1) : rawDigits;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: `${prefix}0o${normalizedDigits}`,
			rule: "no-string-octal-fs-mode"
		});
	}
}
function collectCodeWithStringsReplace(lexed, edits, re, rule, buildReplacement) {
	re.lastIndex = 0;
	let match;
	while ((match = re.exec(lexed.codeWithStrings)) !== null) {
		const start = match.index;
		if (isOffsetInNonCode(lexed.nonCodeSpans, start)) continue;
		edits.push({
			start,
			end: start + match[0].length,
			replacement: buildReplacement(match),
			rule
		});
	}
}
function collectPass3Edits(lexed, edits) {
	collectUncachedForLengthEdits(lexed, edits);
	collectIncrementDecrementEdits(lexed, edits);
	collectCompareNanEdits(lexed, edits);
	collectStringOctalModeEdits(lexed, edits);
	collectPatternReplace(lexed, edits, THROW_ERROR_WITHOUT_NEW_RE, "no-throw-error-without-new", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: `throw new ${m[1]}(`
	}));
	collectPatternReplace(lexed, edits, DEBUGGER_STATEMENT_LINE_RE, "no-debugger-statement", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: ""
	}));
	collectCodeWithStringsReplace(lexed, edits, UNPREFIXED_NODE_BUILTIN_RE, "no-unprefixed-node-builtin", (m) => `${m[1]}${m[2]}node:${m[3]}${m[2]}`);
	collectCodeWithStringsReplace(lexed, edits, NON_STRICT_ASSERT_IMPORT_RE, "no-non-strict-assert-import", (m) => `${m[1]}${m[2]}node:assert/strict${m[2]}`);
	collectCodeWithStringsReplace(lexed, edits, READFILE_TOSTRING_UTF8_RE, "no-fs-readfile-tostring-utf8", (m) => `readFileSync(${m[1]}, 'utf8')`);
	collectCodeWithStringsReplace(lexed, edits, BUFFER_FROM_BYTE_LENGTH_RE, "no-buffer-from-byte-length", (m) => `Buffer.byteLength(${m[1]})`);
	collectPatternReplace(lexed, edits, NEW_DATE_NOW_REDUNDANT_RE, "no-new-date-now-redundant", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: "new Date()"
	}));
	collectPatternReplace(lexed, edits, GENERIC_NEW_ARRAY_SINGLE_RE, "no-generic-new-array", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: `Array.from<${m[1].trim()}>({ length: ${m[2]} })`
	}));
	collectPatternReplace(lexed, edits, ZLIB_LEGACY_CONSTANT_RE, "no-deprecated-zlib-constants", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: `zlib.constants.${m[1]}`
	}));
	collectPatternReplace(lexed, edits, OS_GET_NETWORK_INTERFACES_RE, "no-deprecated-os-network-interfaces", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: "os.networkInterfaces("
	}));
	collectPatternReplace(lexed, edits, ARRAY_TYPE_NON_SIMPLE_RE, "no-array-type-non-simple-brackets", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: `Array<${m[1]}>`
	}));
	collectPatternReplace(lexed, edits, INSTANCEOF_BUFFER_RE, "no-instanceof-buffer", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: `Buffer.isBuffer(${m[1]})`
	}));
	collectCodeWithStringsReplace(lexed, edits, DEPRECATED_UCS2_ENCODING_RE, "no-deprecated-ucs2-encoding", (m) => `${m[1]}${m[2]}utf16le${m[2]}`);
	collectPass9Edits(lexed, edits);
	collectPatternReplace(lexed, edits, OBJECT_CREATE_NULL_RE, "no-slow-null-prototype", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: "{ __proto__: null }"
	}));
	collectPatternReplace(lexed, edits, VOID_ZERO_RE, "no-void-zero", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: "undefined"
	}));
	collectPatternReplace(lexed, edits, LEGACY_GLOBAL_RE, "no-legacy-global-identifier", (m) => ({
		startOffset: m[0].indexOf("global"),
		length: 6,
		replacement: "globalThis"
	}));
	collectPatternReplace(lexed, edits, OS_PLATFORM_ARCH_RE, "no-os-platform-arch-call", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: `process.${m[1]}`
	}));
	collectPatternReplace(lexed, edits, TRIM_ALIAS_RE, "no-deprecated-string-trim-aliases", (m) => ({
		startOffset: 0,
		length: m[0].length,
		replacement: m[1] === "Left" ? ".trimStart()" : ".trimEnd()"
	}));
}

const SIMPLE_RECEIVER_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/u;
const ITERATOR_NAME_RE = /(?:Set|Map|Iterator|Entries|Keys|Values)$/u;
const SIMPLE_IDENT_RE = /^[A-Za-z_$][\w$]*$/u;
const NON_ARRAY_DECL_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*(?:Readonly)?(?:Set|Map|Iterable|IterableIterator|AsyncIterable|Headers|URLSearchParams|FormData|NodeList)\b|=\s*new\s+(?:Set|Map|WeakSet|WeakMap|Headers|URLSearchParams|FormData)\s*[<(])/gu;
const NON_ARRAY_PARAM_RE = /\b([A-Za-z_$][\w$]*)\s*\??\s*:\s*(?:Readonly)?(?:Set|Map|Iterable|IterableIterator|AsyncIterable|Headers|URLSearchParams|FormData|NodeList)\b/gu;
const REPLACE_DOLLAR_LITERAL_RE = /^(?:['"`])[\s\S]*\$(?:[$&`']|\d|<)[\s\S]*(?:['"`])$/u;
function collectNonArrayIdentifiers(codeText) {
	const ids = /* @__PURE__ */ new Set();
	for (const m of codeText.matchAll(NON_ARRAY_DECL_RE)) ids.add(m[1]);
	for (const m of codeText.matchAll(NON_ARRAY_PARAM_RE)) ids.add(m[1]);
	return ids;
}
function collectDateAndGlobalEdits(lexed, edits) {
	const { codeText } = lexed;
	for (const match of codeText.matchAll(/\bnew\s+Date\s*\(\s*\)\.getTime\s*\(\s*\)|\+\s*new\s+Date\s*\(\s*\)/gu)) {
		const start = match.index;
		const raw = match[0];
		if (raw.startsWith("+") && !isUnaryPrefixPosition(codeText, start)) continue;
		edits.push({
			start,
			end: start + raw.length,
			replacement: "Date.now()",
			rule: "no-new-date-gettime"
		});
	}
	for (const match of codeText.matchAll(/(?<![\w.$])(parseInt|parseFloat|isNaN|isFinite)\s*\(/gu)) {
		const start = match.index;
		const fnName = match[1];
		const openParen = start + match[0].length - 1;
		if (isMethodOrFunctionDeclaration(codeText, start, openParen)) continue;
		const rule = fnName === "parseInt" || fnName === "parseFloat" ? "no-global-parseint-parsefloat" : "no-global-isnan-isfinite";
		edits.push({
			start,
			end: start + fnName.length,
			replacement: `Number.${fnName}`,
			rule
		});
	}
}
function collectSortReverseEdits(lexed, edits, skipped) {
	const { codeText, source, lineStarts } = lexed;
	for (const match of codeText.matchAll(/\.(sort|reverse)\s*\(/gu)) {
		const dotPos = match.index;
		const method = match[1];
		const rule = method === "sort" ? "no-inplace-sort" : "no-inplace-reverse";
		const recvEnd = dotPos > 0 && codeText[dotPos - 1] === "?" ? dotPos - 1 : dotPos;
		const recvStart = findPrimaryExprStartBackward(codeText, recvEnd);
		const receiverText = recvStart >= 0 ? source.slice(recvStart, recvEnd).trim() : "";
		const isFreshCopy = receiverText.startsWith("[") || /\.slice\s*\(\s*\)$/u.test(receiverText) || /Array\.from\s*\(/u.test(receiverText);
		if (recvStart >= 0 && (isFreshCopy || isExpressionContextBefore(codeText, recvStart))) {
			const replacement = method === "sort" ? ".toSorted" : ".toReversed";
			edits.push({
				start: dotPos,
				end: dotPos + 1 + method.length,
				replacement,
				rule
			});
		} else skipped.push({
			rule,
			line: offsetToLine(lineStarts, dotPos),
			reason: `Standalone mutating .${method}() discards return value; assign .${method === "sort" ? "toSorted" : "toReversed"}() explicitly.`
		});
	}
}
function collectSplitJoinEdits(lexed, edits, skipped) {
	const { codeText, source, lineStarts } = lexed;
	for (const match of codeText.matchAll(/\.split\s*\(/gu)) {
		const start = match.index;
		const openSplit = start + match[0].length - 1;
		const closeSplit = findBalancedClose(codeText, openSplit, "(", ")");
		if (closeSplit === -1) continue;
		const afterSplit = codeText.slice(closeSplit + 1);
		const joinMatch = /^\s*\.join\s*\(/u.exec(afterSplit);
		if (!joinMatch) continue;
		const openJoin = closeSplit + 1 + joinMatch[0].length - 1;
		const closeJoin = findBalancedClose(codeText, openJoin, "(", ")");
		if (closeJoin === -1) continue;
		const splitArgCode = codeText.slice(openSplit + 1, closeSplit);
		const joinArgCode = codeText.slice(openJoin + 1, closeJoin);
		const splitArgRaw = source.slice(openSplit + 1, closeSplit).trim();
		const joinArgRaw = source.slice(openJoin + 1, closeJoin).trim();
		if (!splitArgRaw || !joinArgRaw || hasTopLevelComma(splitArgCode) || hasTopLevelComma(joinArgCode) || splitArgCode.trim().startsWith("/") || splitArgRaw.startsWith("/") || /\bRegExp\s*\(/u.test(splitArgCode) || REPLACE_DOLLAR_LITERAL_RE.test(joinArgRaw)) {
			skipped.push({
				rule: "no-split-join-replace",
				line: offsetToLine(lineStarts, start),
				reason: "Skipped .split().join() autofix for regex, multi-argument split, or $-pattern replacement."
			});
			continue;
		}
		edits.push({
			start,
			end: closeJoin + 1,
			replacement: `.replaceAll(${splitArgRaw}, ${joinArgRaw})`,
			rule: "no-split-join-replace"
		});
	}
}
function collectInstanceofArrayEdits(lexed, edits, skipped) {
	const { codeText, source, lineStarts } = lexed;
	for (const match of codeText.matchAll(/\binstanceof\s+Array\b/gu)) {
		const kwStart = match.index;
		const kwEnd = kwStart + match[0].length;
		const lhsStart = findPrimaryExprStartBackward(codeText, kwStart);
		if (lhsStart < 0) {
			skipped.push({
				rule: "no-instanceof-array",
				line: offsetToLine(lineStarts, kwStart),
				reason: "Could not safely isolate LHS expression for instanceof Array."
			});
			continue;
		}
		if (isPrecededByHigherPrecedenceUnary(codeText, lhsStart)) {
			skipped.push({
				rule: "no-instanceof-array",
				line: offsetToLine(lineStarts, kwStart),
				reason: "Skipped instanceof Array with preceding unary/new/await operator; wrap explicitly."
			});
			continue;
		}
		const lhs = source.slice(lhsStart, kwStart).trim();
		edits.push({
			start: lhsStart,
			end: kwEnd,
			replacement: `Array.isArray(${lhs})`,
			rule: "no-instanceof-array"
		});
	}
}
function parseForEachCallback(callbackCode, callbackRaw) {
	if (hasTopLevelComma(callbackCode)) return null;
	const leadLen = callbackCode.length - callbackCode.trimStart().length;
	const trailLen = callbackCode.length - callbackCode.trimEnd().length;
	const endOffset = callbackCode.length - trailLen;
	if (leadLen >= endOffset || callbackRaw.slice(0, leadLen).trim().length > 0 || callbackRaw.slice(endOffset).trim().length > 0) return null;
	const trimmedCode = callbackCode.slice(leadLen, endOffset);
	const trimmedRaw = callbackRaw.slice(leadLen, endOffset);
	if (trimmedCode.startsWith("async")) return null;
	const arrowMatch = /^(?:\(\s*([A-Za-z_$][\w$]*)(?:\s*,\s*([A-Za-z_$][\w$]*))?\s*\)|([A-Za-z_$][\w$]*))\s*=>\s*/u.exec(trimmedCode);
	if (!arrowMatch) return null;
	const itemName = arrowMatch[1] ?? arrowMatch[3];
	const indexName = arrowMatch[2];
	if (!SIMPLE_IDENT_RE.test(itemName)) return null;
	const bodyCode = trimmedCode.slice(arrowMatch[0].length);
	const bodyRaw = trimmedRaw.slice(arrowMatch[0].length);
	if (/\breturn\b/u.test(bodyCode)) return null;
	if (bodyCode.startsWith("{") && bodyCode.endsWith("}")) {
		if (!bodyRaw.startsWith("{") || !bodyRaw.endsWith("}")) return null;
		return {
			itemName,
			indexName,
			bodyKind: "block",
			body: bodyRaw.slice(1, -1),
			bodyCode
		};
	}
	return {
		itemName,
		indexName,
		bodyKind: "expr",
		body: bodyRaw,
		bodyCode
	};
}
function pickLoopVars(receiver, itemName, indexName, bodyCode) {
	const receiverRoot = receiver.split(".")[0];
	const usesIdent = (name) => name === itemName || name === indexName || name === receiverRoot || new RegExp(`\\b${name}\\b`, "u").test(bodyCode);
	let lenVar = "length";
	let lenDecl = "{ length }";
	if (usesIdent("length")) {
		lenVar = usesIdent("len") ? "arrLen" : "len";
		lenDecl = `{ length: ${lenVar} }`;
	}
	let idxVar = indexName ?? "i";
	if (!indexName) {
		const candidates = [
			"i",
			"idx",
			"k",
			"index"
		];
		for (let c = 0, { length } = candidates; c < length; c += 1) {
			const cand = candidates[c];
			if (cand !== lenVar && !usesIdent(cand)) {
				idxVar = cand;
				break;
			}
		}
	}
	return {
		idxVar,
		lenDecl,
		lenVar
	};
}
function collectForEachEdits(lexed, edits, skipped) {
	const { codeText, source, lineStarts } = lexed;
	const nonArrayIds = collectNonArrayIdentifiers(codeText);
	for (const match of codeText.matchAll(/^[ \t]*([A-Za-z_$][\w$.]*)\.forEach\s*\(/gmu)) {
		const lineStart = match.index;
		const rawLinePrefix = source.slice(lineStart, lineStart + match[0].length);
		const indentMatch = /^([ \t]*)/u.exec(rawLinePrefix);
		const indent = indentMatch ? indentMatch[1] : "";
		const receiver = match[1];
		const receiverRoot = receiver.split(".")[0];
		const openParen = lineStart + match[0].length - 1;
		const closeParen = findBalancedClose(codeText, openParen, "(", ")");
		if (closeParen === -1) continue;
		const afterClose = codeText.slice(closeParen + 1);
		const trailMatch = /^[ \t]*;?[ \t]*(?=\r?\n|$)/u.exec(afterClose);
		if (!trailMatch || !SIMPLE_RECEIVER_RE.test(receiver) || ITERATOR_NAME_RE.test(receiver) || nonArrayIds.has(receiverRoot)) {
			skipped.push({
				rule: "no-foreach-loop",
				line: offsetToLine(lineStarts, lineStart),
				reason: "Skipped non-trivial or Set/Map .forEach(); convert manually to cached-length indexed for or for..of."
			});
			continue;
		}
		const parsed = parseForEachCallback(codeText.slice(openParen + 1, closeParen), source.slice(openParen + 1, closeParen));
		if (!parsed || parsed.itemName === receiverRoot || parsed.indexName === receiverRoot) {
			skipped.push({
				rule: "no-foreach-loop",
				line: offsetToLine(lineStarts, lineStart),
				reason: "Skipped complex .forEach() callback (async, return, thisArg, comments, shadowing, or destructuring)."
			});
			continue;
		}
		const { idxVar, lenDecl, lenVar } = pickLoopVars(receiver, parsed.itemName, parsed.indexName, parsed.bodyCode);
		const innerIndent = `${indent}  `;
		let bodyLines;
		if (parsed.bodyKind === "expr") bodyLines = `${innerIndent}const ${parsed.itemName} = ${receiver}[${idxVar}]\n${innerIndent}${parsed.body.trim()}`;
		else {
			const trimmedBody = parsed.body.replace(/^\r?\n|\r?\n[ \t]*$/gu, "");
			const content = trimmedBody.trim() ? trimmedBody.split("\n").map((l) => l.trim() ? `${innerIndent}${l.trimStart()}` : "").join("\n") : "";
			bodyLines = content ? `${innerIndent}const ${parsed.itemName} = ${receiver}[${idxVar}]\n${content}` : `${innerIndent}const ${parsed.itemName} = ${receiver}[${idxVar}]`;
		}
		const replacement = `${indent}for (let ${idxVar} = 0, ${lenDecl} = ${receiver}; ${idxVar} < ${lenVar}; ${idxVar} += 1) {\n${bodyLines}\n${indent}}`;
		edits.push({
			start: lineStart,
			end: closeParen + 1 + trailMatch[0].length,
			replacement,
			rule: "no-foreach-loop"
		});
	}
}
function collectBooleanTernaryEdits(lexed, edits) {
	const { codeText, source } = lexed;
	for (const match of codeText.matchAll(/\?\s*(true\s*:\s*false|false\s*:\s*true)\b/gu)) {
		const qPos = match.index;
		const qEnd = qPos + match[0].length;
		const isDirect = match[1].startsWith("true");
		const exprStart = findTernaryConditionStart(codeText, qPos);
		if (exprStart < 0) continue;
		const rawCond = source.slice(exprStart, qPos);
		const rawCondCode = codeText.slice(exprStart, qPos);
		const cond = rawCond.trim();
		const condCode = rawCondCode.trim();
		if (!cond || !condCode || condCode.includes(";")) continue;
		const replaceStart = exprStart + (rawCond.length - rawCond.trimStart().length);
		const replacement = isDirect ? isPureTopLevelComparison(condCode) ? cond : `Boolean(${cond})` : SIMPLE_IDENT_RE.test(cond) ? `!${cond}` : `!(${cond})`;
		edits.push({
			start: replaceStart,
			end: qEnd,
			replacement,
			rule: "no-redundant-boolean-ternary"
		});
	}
}
function fixSourceInvariantsText(relPath, text, options = {}) {
	let current = text;
	const allFixes = [];
	let finalSkipped = [];
	for (let pass = 0; pass < 3; pass += 1) {
		const lexed = lexSource(current);
		const edits = [];
		const skipped = [];
		collectDateAndGlobalEdits(lexed, edits);
		collectSortReverseEdits(lexed, edits, skipped);
		collectSplitJoinEdits(lexed, edits, skipped);
		collectInstanceofArrayEdits(lexed, edits, skipped);
		collectForEachEdits(lexed, edits, skipped);
		collectBooleanTernaryEdits(lexed, edits);
		collectPass3Edits(lexed, edits);
		const filtered = edits.filter((e) => e.allowStringStart || !isOffsetInNonCode(lexed.nonCodeSpans, e.start));
		finalSkipped = skipped;
		if (filtered.length === 0) break;
		const { output, applied } = applyNonOverlappingEdits(current, lexed.lineStarts, filtered);
		if (output === current) break;
		current = output;
		allFixes.push(...applied);
	}
	const changed = current !== text;
	return {
		file: relPath,
		changed,
		output: current,
		fixes: allFixes,
		skipped: finalSkipped,
		...options.includePatch && changed ? { patch: buildUnifiedPatch(relPath, text, current) } : {}
	};
}

function defPass12Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS12_SOURCE_INVARIANT_RULES = [
	defPass12Rule("no-deprecated-fs-lstat-empty-cb", "error-hygiene", /\bfs\.lstat\s*\([^)\n]*,\s*\(\s*\)\s*=>/u, "Handle errors from `fs.lstat()` or use `lstatSync()` / `node:fs/promises`."),
	defPass12Rule("no-deprecated-fs-open-octal-string", "modern-node", /\bfs\.open\s*\([^)\n]*['"]w\+['"]\s*,\s*['"]0/u, "Pass a numeric octal mode (`0o600`) to `fs.open()` instead of a quoted octal string.", "code-with-strings"),
	defPass12Rule("no-deprecated-fs-unwatch-file", "modern-node", /\b(?:fs\.)?unwatchFile\s*\(/u, "Avoid polling `fs.unwatchFile()`; manage watchers via `fs.watch()` + `.close()`."),
	defPass12Rule("no-fs-read-write-ascii-encoding", "modern-node", /\b(?:read|write)FileSync\s*\([^,\n]+,\s*['"]ascii['"]\s*\)/u, "Avoid lossy `'ascii'` encoding in `readFileSync`/`writeFileSync`; use `'utf8'` or `'latin1'`.", "code-with-strings"),
	defPass12Rule("no-buffer-from-empty-string", "v8-perf", /\bBuffer\.from\s*\(\s*['"]['"]\s*\)/u, "Use `Buffer.alloc(0)` instead of `Buffer.from('')`.", "code-with-strings", true),
	defPass12Rule("no-buffer-alloc-zero-fill", "v8-perf", /\bBuffer\.alloc\s*\(\s*0\s*,\s*[^)\n]+\)/u, "Remove unused fill argument on zero-length `Buffer.alloc(0, fill)`."),
	defPass12Rule("no-buffer-compare-self", "type-safety", /\bBuffer\.compare\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*\1\s*\)/u, "`Buffer.compare(buf, buf)` with identical buffers always returns `0`."),
	defPass12Rule("no-buffer-equals-self", "type-safety", /([A-Za-z_$][\w$]*)\.equals\s*\(\s*\1\s*\)/u, "`buf.equals(buf)` comparing a buffer to itself is always `true`."),
	defPass12Rule("no-path-join-empty-only", "modern-node", /\bpath\.(?:posix\.|win32\.)?join\s*\(\s*\)/u, "Use `'.'` directly instead of zero-argument `path.join()`.", "code", true),
	defPass12Rule("no-path-resolve-empty-only", "modern-node", /\bpath\.(?:posix\.|win32\.)?resolve\s*\(\s*\)/u, "Use `process.cwd()` explicitly instead of zero-argument `path.resolve()`.", "code", true),
	defPass12Rule("no-path-join-empty-string-only", "modern-node", /\bpath\.(?:posix\.|win32\.)?join\s*\(\s*['"]['"]\s*\)/u, "Use `'.'` directly instead of `path.join('')`.", "code-with-strings", true),
	defPass12Rule("no-deprecated-stream-base-ctor", "modern-node", /\bnew\s+stream\.Stream\s*\(/u, "Avoid legacy `new stream.Stream()`; use `Readable`, `Writable`, `Duplex`, or `Transform`."),
	defPass12Rule("no-negative-max-listeners", "error-hygiene", /\.setMaxListeners\s*\(\s*-\d+\s*\)/u, "`.setMaxListeners()` with a negative number throws `RangeError`; pass `0` for unlimited."),
	defPass12Rule("no-spawn-windows-hide-false", "tooling", /\bwindowsHide\s*:\s*false\b/u, "Avoid `windowsHide: false` which flashes console windows on Windows."),
	defPass12Rule("no-process-kill-magic-sigkill", "modern-node", /\.kill\s*\(\s*9\s*\)/u, "Pass named `'SIGKILL'` (or `'SIGTERM'`) instead of magic signal number `9`.", "code", true),
	defPass12Rule("no-os-set-priority-mutate", "immutability", /\bos\.setPriority\s*\(/u, "Avoid mutating OS process scheduling priority via `os.setPriority()`."),
	defPass12Rule("no-process-umask-string-arg", "modern-node", /\bprocess\.umask\s*\(\s*['"][^'"]+['"]\s*\)/u, "Pass a numeric octal mask (`0o077`) to `process.umask()` instead of a string.", "code-with-strings"),
	defPass12Rule("no-process-exitcode-non-finite", "error-hygiene", /\bprocess\.exitCode\s*=\s*(?:NaN|Infinity|-Infinity)\b/u, "Assign a finite integer exit code (`0` or `1`) to `process.exitCode`."),
	defPass12Rule("no-util-debuglog-empty-section", "tooling", /\butil\.debuglog\s*\(\s*['"]['"]\s*\)/u, "Pass a non-empty namespace section string to `util.debuglog()`.", "code-with-strings"),
	defPass12Rule("no-readline-clearline-invalid-dir", "error-hygiene", /\breadline\.clearLine\s*\([^,\n]+,\s*(?:2|-2)\s*\)/u, "`readline.clearLine()` direction must be `-1`, `0`, or `1`.")
];
const PASS12_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-deprecated-fs-lstat-empty-cb": "Prevents silently dropped errors in `fs.lstat()` callbacks",
	"no-deprecated-fs-open-octal-string": "Enforces numeric octal modes in `fs.open()` calls",
	"no-deprecated-fs-unwatch-file": "Eliminates legacy polling `fs.unwatchFile()` cleanup calls",
	"no-fs-read-write-ascii-encoding": "Prevents high-bit truncation from `'ascii'` file encoding",
	"no-buffer-from-empty-string": "Replaces `Buffer.from('')` with zero-overhead `Buffer.alloc(0)`",
	"no-buffer-alloc-zero-fill": "Removes unused fill arguments on zero-length `Buffer.alloc(0, fill)`",
	"no-buffer-compare-self": "Catches tautological `Buffer.compare(buf, buf)` self-comparisons",
	"no-buffer-equals-self": "Catches tautological `buf.equals(buf)` self-comparisons",
	"no-path-join-empty-only": "Replaces zero-argument `path.join()` with literal `'.'`",
	"no-path-resolve-empty-only": "Clarifies zero-argument `path.resolve()` as explicit `process.cwd()`",
	"no-path-join-empty-string-only": "Replaces `path.join('')` with literal `'.'`",
	"no-deprecated-stream-base-ctor": "Blocks legacy `new stream.Stream()` in favor of typed stream subclasses",
	"no-negative-max-listeners": "Prevents `RangeError` crashes from negative `.setMaxListeners()` counts",
	"no-spawn-windows-hide-false": "Prevents flashing console popups on Windows child-process spawns",
	"no-process-kill-magic-sigkill": "Replaces magic signal number `.kill(9)` with named `'SIGKILL'`",
	"no-os-set-priority-mutate": "Prevents process-wide OS scheduler priority mutations",
	"no-process-umask-string-arg": "Enforces numeric octal masks in `process.umask()` calls",
	"no-process-exitcode-non-finite": "Prevents invalid `NaN`/`Infinity` assignments to `process.exitCode`",
	"no-util-debuglog-empty-section": "Ensures `util.debuglog()` always declares a named debug section",
	"no-readline-clearline-invalid-dir": "Prevents invalid direction arguments to `readline.clearLine()`"
});

function defPass13Rule(id, category, pattern, message, target = "code", allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS13_SOURCE_INVARIANT_RULES = [
	defPass13Rule("no-crypto-timing-safe-equal-self", "security", /\btimingSafeEqual\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*\1\s*\)/u, "`timingSafeEqual(a, a)` comparing a buffer with itself always returns `true` (auth bypass bug)."),
	defPass13Rule("no-crypto-random-bytes-zero", "security", /\brandomBytes\s*\(\s*0\s*\)/u, "`randomBytes(0)` produces zero entropy; request at least 16\u201332 random bytes."),
	defPass13Rule("no-crypto-scrypt-low-cost", "security", /\bscrypt(?:Sync)?\s*\([^)\n]*\b(?:N|cost)\s*:\s*(?:[1-9]\d{0,2}|1024)\b/u, "`scrypt` cost parameter `N <= 1024` is too weak; use `N >= 16384`."),
	defPass13Rule("no-crypto-pbkdf2-low-iterations", "security", /\bpbkdf2(?:Sync)?\s*\([^,\n]+,[^,\n]+,\s*(?:[1-9]\d{0,3})\s*,/u, "`pbkdf2` iteration count `< 10000` is too weak; use `>= 100000` iterations."),
	defPass13Rule("no-crypto-weak-key-size", "security", /\bgenerateKeyPair(?:Sync)?\s*\([^)\n]*\bmodulusLength\s*:\s*(?:512|1024)\b/u, "RSA `modulusLength` 512/1024 is cryptographically broken; use `>= 2048` or Ed25519."),
	defPass13Rule("no-crypto-zero-iv-literal", "security", /\bcreateCipheriv\s*\([^,\n]+,[^,\n]+,\s*Buffer\.alloc\s*\(\s*(?:12|16)\s*\)\s*\)/u, "Do not use an all-zero `Buffer.alloc(12|16)` IV in `createCipheriv()`; generate a fresh `randomBytes()` nonce."),
	defPass13Rule("no-crypto-weak-rsa-oaep-hash", "security", /\boaepHash\s*:\s*['"](?:md5|sha1)['"]/iu, "Avoid weak `md5`/`sha1` RSA-OAEP hashes; use `sha256` or `sha512`.", "code-with-strings"),
	defPass13Rule("no-tls-check-server-identity-noop", "security", /\bcheckServerIdentity\s*:\s*\(\s*\)\s*=>\s*undefined\b/u, "Do not bypass TLS hostname verification with `checkServerIdentity: () => undefined`."),
	defPass13Rule("no-url-embedded-credentials", "security", /['"]https?:\/\/[^/\s'"@]+:[^/\s'"@]+@/u, "Do not embed `user:pass@host` credentials directly inside URLs.", "code-with-strings", true),
	defPass13Rule("no-cors-wildcard-with-credentials", "security", /Access-Control-Allow-Origin['"]?\s*:\s*['"]\*['"][^\n}]{0,120}Access-Control-Allow-Credentials['"]?\s*:\s*['"]true['"]/u, "Never combine wildcard `Access-Control-Allow-Origin: '*'` with `Access-Control-Allow-Credentials: 'true'`.", "code-with-strings", true),
	defPass13Rule("no-sql-template-interpolation", "security", /\b(?:query|execute)\s*\(\s*`(?:SELECT|INSERT|UPDATE|DELETE)\b[^`]*\$\{/iu, "Avoid SQL template-literal interpolation (`SQL injection` risk); use parameterized queries.", "code-with-strings"),
	defPass13Rule("no-shell-command-curl-pipe-sh", "security", /curl\s+[^'"`\n]*\|\s*(?:ba)?sh\b/u, "Avoid piping remote `curl` output directly into `sh`/`bash`.", "code-with-strings", true),
	defPass13Rule("no-npm-ignore-scripts-false", "security", /--ignore-scripts=false\b/u, "Do not pass `--ignore-scripts=false` to package managers (lifecycle script execution risk).", "code-with-strings", true),
	defPass13Rule("no-unsafe-href-javascript-uri", "security", /\bhref\s*=\s*['"]javascript:/iu, "Avoid `javascript:` URI links (XSS risk).", "code-with-strings"),
	defPass13Rule("no-postmessage-wildcard-origin", "security", /\.postMessage\s*\([^,\n]+,\s*['"]\*['"]\s*\)/u, "Avoid wildcard `'*'` targetOrigin in `postMessage()`; specify an explicit origin.", "code-with-strings"),
	defPass13Rule("no-document-cookie-direct-write", "security", /\bdocument\.cookie\s*=/u, "Avoid direct `document.cookie` writes in source; set `HttpOnly`/`Secure` cookies server-side."),
	defPass13Rule("no-xmlhttprequest-sync", "v8-perf", /\.open\s*\([^,\n]+,[^,\n]+,\s*false\s*\)/u, "Avoid synchronous `XMLHttpRequest.open(..., false)` calls; use async `fetch()`."),
	defPass13Rule("no-window-open-popup", "security", /\bwindow\.open\s*\(/u, "Avoid uncontrolled `window.open()` popups without explicit `noopener,noreferrer` handling."),
	defPass13Rule("no-hardcoded-jwt-bearer-token", "security", /['"]Bearer\s+eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/u, "Do not hardcode JWT `Bearer` tokens in committed source.", "code-with-strings", true),
	defPass13Rule("no-hardcoded-private-key-pem", "security", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u, "Do not hardcode private key PEM blocks in committed source.", "code-with-strings", true)
];
const PASS13_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-crypto-timing-safe-equal-self": "Prevents auth-bypass bugs from comparing a secret buffer against itself",
	"no-crypto-random-bytes-zero": "Prevents zero-entropy `randomBytes(0)` calls in cryptographic code",
	"no-crypto-scrypt-low-cost": "Enforces strong `scrypt` memory-hard cost factors (`N >= 16384`)",
	"no-crypto-pbkdf2-low-iterations": "Enforces strong PBKDF2 iteration counts (`>= 100000`)",
	"no-crypto-weak-key-size": "Blocks broken 512/1024-bit RSA key generation in favor of 2048+/Ed25519",
	"no-crypto-zero-iv-literal": "Prevents nonce reuse from zero-filled `Buffer.alloc(12|16)` cipher IVs",
	"no-crypto-weak-rsa-oaep-hash": "Blocks weak MD5/SHA1 OAEP hashes in RSA encryption",
	"no-tls-check-server-identity-noop": "Prevents TLS hostname verification bypasses via no-op callbacks",
	"no-url-embedded-credentials": "Prevents credential leakage in `user:pass@host` URLs",
	"no-cors-wildcard-with-credentials": "Blocks invalid wildcard CORS origin combined with credentials",
	"no-sql-template-interpolation": "Blocks SQL injection via template-interpolated queries",
	"no-shell-command-curl-pipe-sh": "Blocks unverified `curl | sh` remote script execution patterns",
	"no-npm-ignore-scripts-false": "Blocks re-enabling untrusted package lifecycle scripts",
	"no-unsafe-href-javascript-uri": "Blocks `javascript:` URI cross-site scripting vectors",
	"no-postmessage-wildcard-origin": "Prevents cross-origin message leakage via wildcard `postMessage(..., '*')`",
	"no-document-cookie-direct-write": "Prevents client-side cookie tampering via direct `document.cookie` writes",
	"no-xmlhttprequest-sync": "Prevents main-thread stalls from synchronous `XMLHttpRequest` calls",
	"no-window-open-popup": "Blocks uncontrolled `window.open()` popup/reverse-tabnabbing calls",
	"no-hardcoded-jwt-bearer-token": "Blocks hardcoded JWT Bearer tokens from entering source files",
	"no-hardcoded-private-key-pem": "Blocks hardcoded PEM private keys from entering source files"
});

function defPass14Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS14_SOURCE_INVARIANT_RULES = [
	defPass14Rule("no-array-concat-empty-arg", "v8-perf", /\.concat\s*\(\s*\[\s*\]\s*\)/u, "Avoid `.concat([])` no-op allocation; use `[...arr]` if cloning."),
	defPass14Rule("no-array-slice-negative-zero", "modern-node", /\.slice\s*\(\s*-0\s*\)/u, "Avoid `.slice(-0)`; `-0` equals `0` and copies the entire sequence."),
	defPass14Rule("no-inplace-copywithin", "immutability", /\.copyWithin\s*\(/u, "Avoid in-place `.copyWithin()` mutation; construct a new array cleanly."),
	defPass14Rule("no-empty-array-fill", "v8-perf", /\[\s*\]\.fill\s*\(/u, "`[].fill(...)` on a zero-length array is always a no-op returning `[]`."),
	defPass14Rule("no-empty-array-transform", "v8-perf", /\[\s*\]\.(?:toReversed|toSorted|slice|flat)\s*\(/u, "Remove dead `.toReversed()`/`.toSorted()`/`.slice()`/`.flat()` calls on empty `[]` literals."),
	defPass14Rule("no-string-trim-twice", "v8-perf", /\.trim\s*\(\s*\)\.trim(?:Start|End)?\s*\(\s*\)/u, "Remove redundant chained `.trim().trim*()` call.", "code", true),
	defPass14Rule("no-string-replace-self-noop", "v8-perf", /\.replace(?:All)?\s*\(\s*(['"][^'"\n]+['"])\s*,\s*\1\s*\)/u, "`.replace(x, x)` replacing a string with itself is a no-op.", "code-with-strings"),
	defPass14Rule("no-string-slice-zero-length", "v8-perf", /([A-Za-z_$][\w$]*)\.slice\s*\(\s*0\s*,\s*\1\.length\s*\)/u, "`x.slice(0, x.length)` is a redundant copy; use `x` or `[...x]`."),
	defPass14Rule("no-string-prefix-slice-eq", "v8-perf", /\.slice\s*\(\s*0\s*,\s*\d+\s*\)\s*[!=]==\s*['"][^'"\n]+['"]/u, "Use `.startsWith(...)` instead of allocating a substring via `.slice(0, n) === \"...\"`.", "code-with-strings"),
	defPass14Rule("no-string-suffix-slice-eq", "v8-perf", /\.slice\s*\(\s*-\d+\s*\)\s*[!=]==\s*['"][^'"\n]+['"]/u, "Use `.endsWith(...)` instead of allocating a substring via `.slice(-n) === \"...\"`.", "code-with-strings"),
	defPass14Rule("no-string-literal-concat-method", "modern-node", /['"][^'"\n]*['"]\.concat\s*\(/u, "Use template literals or `+` instead of `'...'.concat(...)`.", "code-with-strings", false, true),
	defPass14Rule("no-object-assign-empty-empty", "v8-perf", /\bObject\.assign\s*\(\s*\{\s*\}\s*,\s*\{\s*\}\s*\)/u, "Use `{}` directly instead of `Object.assign({}, {})`.", "code", true),
	defPass14Rule("no-object-keys-negative-length", "type-safety", /\bObject\.keys\s*\([^)\n]+\)\.length\s*<\s*0\b/u, "`Object.keys(...).length < 0` is always `false`."),
	defPass14Rule("no-collection-negative-size", "type-safety", /\.size\s*<\s*0\b/u, "Map/Set `.size < 0` is mathematically impossible and always `false`."),
	defPass14Rule("no-new-set-redundant-spread", "v8-perf", /\bnew\s+Set\s*\(\s*\[\s*\.\.\.\s*([A-Za-z_$][\w$]*)\s*\]\s*\)/u, "Pass the iterable directly to `new Set(iter)` instead of allocating `[...iter]`.", "code", true),
	defPass14Rule("no-exponent-zero-or-one-literal", "v8-perf", /\*\*\s*[01](?![.\d])/u, "Avoid trivial `x ** 0` / `x ** 1` exponentiation; use `1` or `x`."),
	defPass14Rule("no-math-round-double-call", "v8-perf", /\bMath\.(?:floor|ceil|round|trunc)\s*\(\s*Math\.(?:floor|ceil|round|trunc)\s*\(/u, "Remove redundant nested `Math.floor`/`ceil`/`round`/`trunc` call."),
	defPass14Rule("no-math-abs-double-call", "v8-perf", /\bMath\.abs\s*\(\s*Math\.abs\s*\(/u, "Remove redundant nested `Math.abs(Math.abs(x))` call.", "code", true),
	defPass14Rule("no-math-min-max-same-arg", "v8-perf", /\bMath\.(?:min|max)\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*\1\s*\)/u, "`Math.min(x, x)` / `Math.max(x, x)` with identical arguments is redundant."),
	defPass14Rule("no-json-stringify-function-or-symbol", "error-hygiene", /\bJSON\.stringify\s*\(\s*(?:Symbol\s*\(|(?:\(\s*\)|[A-Za-z_$][\w$]*)\s*=>)/u, "`JSON.stringify()` on a function or `Symbol` always returns `undefined`.")
];
const PASS14_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-array-concat-empty-arg": "Eliminates no-op `.concat([])` array allocations",
	"no-array-slice-negative-zero": "Eliminates ambiguous `.slice(-0)` full-copy calls",
	"no-inplace-copywithin": "Eliminates in-place `.copyWithin()` array mutations",
	"no-empty-array-fill": "Removes no-op `[].fill(...)` calls on empty literals",
	"no-empty-array-transform": "Removes dead transform calls on empty array literals",
	"no-string-trim-twice": "Eliminates redundant `.trim().trim*()` double scans",
	"no-string-replace-self-noop": "Removes no-op `.replace(x, x)` calls with identical arguments",
	"no-string-slice-zero-length": "Eliminates redundant `x.slice(0, x.length)` copies",
	"no-string-prefix-slice-eq": "Replaces allocating `.slice(0, n) === ...` checks with `.startsWith()`",
	"no-string-suffix-slice-eq": "Replaces allocating `.slice(-n) === ...` checks with `.endsWith()`",
	"no-string-literal-concat-method": "Replaces `'...'.concat(...)` with concise template literals",
	"no-object-assign-empty-empty": "Replaces `Object.assign({}, {})` call overhead with `{}`",
	"no-object-keys-negative-length": "Catches always-false `Object.keys(...).length < 0` checks",
	"no-collection-negative-size": "Catches always-false Map/Set `.size < 0` checks",
	"no-new-set-redundant-spread": "Eliminates intermediate `[...iter]` allocations in `new Set([...iter])`",
	"no-exponent-zero-or-one-literal": "Removes trivial `x ** 0` and `x ** 1` exponentiation",
	"no-math-round-double-call": "Removes redundant nested `Math.floor`/`ceil`/`round`/`trunc` calls",
	"no-math-abs-double-call": "Removes redundant nested `Math.abs(Math.abs(x))` calls",
	"no-math-min-max-same-arg": "Catches redundant `Math.min(x, x)` / `Math.max(x, x)` calls",
	"no-json-stringify-function-or-symbol": "Prevents `undefined` output from `JSON.stringify()` on functions or Symbols"
});

function defPass15Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: target === "comments",
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS15_SOURCE_INVARIANT_RULES = [
	defPass15Rule("no-ts-expect-error-without-reason", "type-safety", /@ts-expect-error[ \t]*$/mu, "Include a brief explanation after `@ts-expect-error` describing why the suppression is needed.", "comments"),
	defPass15Rule("no-ts-unnecessary-type-constraint", "type-safety", /<[A-Za-z_$][\w$]*\s+extends\s+(?:any|unknown)\s*>/u, "Remove redundant `extends unknown`/`extends any` generic constraint (`<T>` already defaults to `unknown`).", "code", true),
	defPass15Rule("no-ts-non-null-after-optional-call", "type-safety", /\?\.\([^)\n]*\)!/u, "Avoid `fn?.()!` which contradicts optional chaining and throws when `fn` is nullish."),
	defPass15Rule("no-ts-double-non-null-assert", "type-safety", /[A-Za-z0-9_$)\]]!!\s*[.;,)\]]/u, "Remove redundant double non-null assertion (`x!!`)."),
	defPass15Rule("no-ts-as-same-primitive", "type-safety", /(?<=["'])\s+as\s+string\b|\b\d+\s+as\s+number\b|\b(?:true|false)\s+as\s+boolean\b/u, "Remove redundant `as string`/`as number`/`as boolean` assertion on a matching primitive literal.", "code-with-strings", true),
	defPass15Rule("no-ts-redundant-type-union-dup", "type-safety", /\b(string|number|boolean|null|undefined|unknown|void)\s*\|\s*\1\b/u, "Remove duplicate member in union type (e.g. `string | string`).", "code", true),
	defPass15Rule("no-ts-never-intersection", "type-safety", /\bnever\s*&\s*[A-Za-z_$]|\b[A-Za-z_$][\w$]*\s*&\s*never\b/u, "Intersection with `never` always collapses to `never`."),
	defPass15Rule("no-ts-unknown-union-absorb", "type-safety", /\b(?:string|number|boolean)\s*\|\s*unknown\b|\bunknown\s*\|\s*(?:string|number|boolean)\b/u, "Union with `unknown` absorbs all other types and simplifies to `unknown`."),
	defPass15Rule("no-ts-duplicate-readonly-modifier", "type-safety", /\breadonly\s+readonly\b/u, "Remove duplicate `readonly readonly` modifier.", "code", true),
	defPass15Rule("no-ts-enum-declaration", "esm", /^[ \t]*(?:export\s+)?enum\s+[A-Za-z_$]/mu, "Avoid runtime TypeScript `enum` declarations (incompatible with native Node type-stripping); use `as const` objects."),
	defPass15Rule("no-ts-parameter-property", "esm", /\bconstructor\s*\([^)\n]*\b(?:public|private|protected)\s+[A-Za-z_$]/u, "Avoid TypeScript constructor parameter properties (incompatible with native Node type-stripping)."),
	defPass15Rule("no-ts-import-equals-require", "esm", /^[ \t]*import\s+[A-Za-z_$][\w$]*\s*=\s*require\s*\(/mu, "Avoid legacy `import x = require(...)` syntax; use standard ESM `import`."),
	defPass15Rule("no-ts-export-equals", "esm", /^[ \t]*export\s*=\s*/mu, "Avoid legacy CommonJS `export =` syntax; use standard ESM exports."),
	defPass15Rule("no-typeof-equality-non-string", "type-safety", /\btypeof\s+[A-Za-z_$][\w$.]*\s*[!=]==\s*(?:true|false|null|undefined|\d+)/u, "`typeof` always returns a string; comparing it strictly to a non-string literal is always false/true."),
	defPass15Rule("no-compare-typeof-to-typeof-self", "type-safety", /\btypeof\s+([A-Za-z_$][\w$]*)\s*[!=]==\s*typeof\s+\1\b/u, "Comparing `typeof x` to `typeof x` is always constant."),
	defPass15Rule("no-null-ordered-compare", "type-safety", /\b(?:null|undefined)\s*[<>]=|[A-Za-z0-9_$)\]]\s*[<>]=\s*(?:null|undefined)\b/u, "Avoid relational `<=`/`>=` comparisons against `null` or `undefined` (coerces `null` to `0` and `undefined` to `NaN`)."),
	defPass15Rule("no-boolean-arithmetic", "type-safety", /\b(?:true|false)\s*[+\-*/]\s*(?:true|false|\d+)/u, "Avoid implicit boolean arithmetic (`true + 1`); convert explicitly with `Number(...)`."),
	defPass15Rule("no-nan-arithmetic-literal", "error-hygiene", /\bNaN\s*[+\-*/%]\s*|[+\-*/%]\s*NaN\b/u, "Arithmetic involving literal `NaN` always evaluates to `NaN`."),
	defPass15Rule("no-infinity-indeterminate-math", "error-hygiene", /\bInfinity\s*\/\s*Infinity\b|\bInfinity\s*-\s*Infinity\b/u, "`Infinity / Infinity` and `Infinity - Infinity` always evaluate to `NaN`."),
	defPass15Rule("no-ternary-identical-literal-branches", "error-hygiene", /\?\s*(['"][^'"\n]+['"]|\d+|true|false|null|undefined)\s*:\s*\1(?![.\w$])/u, "Ternary expression returns the exact same literal in both branches.", "code-with-strings")
];
const PASS15_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-ts-expect-error-without-reason": "Requires an explicit reason on every `@ts-expect-error` directive",
	"no-ts-unnecessary-type-constraint": "Removes redundant `extends unknown`/`extends any` generic constraints",
	"no-ts-non-null-after-optional-call": "Prevents runtime nullish crashes from contradictory `fn?.()!` calls",
	"no-ts-double-non-null-assert": "Removes redundant `x!!` double non-null assertions",
	"no-ts-as-same-primitive": "Removes redundant `as string`/`as number`/`as boolean` literal assertions",
	"no-ts-redundant-type-union-dup": "Deduplicates repeated primitive members in TypeScript union types",
	"no-ts-never-intersection": "Catches accidental `T & never` intersections that collapse to `never`",
	"no-ts-unknown-union-absorb": "Catches `T | unknown` unions where `unknown` silently absorbs `T`",
	"no-ts-duplicate-readonly-modifier": "Removes duplicate `readonly readonly` modifiers",
	"no-ts-enum-declaration": "Preserves native Node type-stripping compatibility by banning `enum`",
	"no-ts-parameter-property": "Preserves native Node type-stripping compatibility by banning parameter properties",
	"no-ts-import-equals-require": "Replaces legacy `import x = require(...)` with standard ESM imports",
	"no-ts-export-equals": "Replaces legacy CommonJS `export =` with standard ESM exports",
	"no-typeof-equality-non-string": "Catches impossible `typeof x === null/undefined/true/0` comparisons",
	"no-compare-typeof-to-typeof-self": "Catches tautological `typeof x === typeof x` comparisons",
	"no-null-ordered-compare": "Prevents coercive `<=`/`>=` comparisons against `null` and `undefined`",
	"no-boolean-arithmetic": "Prevents implicit numeric coercion in boolean arithmetic expressions",
	"no-nan-arithmetic-literal": "Catches dead arithmetic expressions involving literal `NaN`",
	"no-infinity-indeterminate-math": "Catches indeterminate `Infinity / Infinity` and `Infinity - Infinity`",
	"no-ternary-identical-literal-branches": "Catches dead ternaries returning identical literals on both branches"
});

const isMtsFile$2 = (rel) => rel.endsWith(".mts");
function defPass16Rule(id, category, pattern, message, target = "code", autoFixable = false, fileFilter) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: target === "comments",
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter
	};
}
const PASS16_SOURCE_INVARIANT_RULES = [
	defPass16Rule("no-await-non-async-literal", "v8-perf", /\bawait\s+(?:['"][^'"\n]*['"]|\d+|true|false|null|undefined)\b/u, "Avoid `await` on non-thenable primitive literals (creates an unnecessary microtask tick).", "code-with-strings", true),
	defPass16Rule("no-double-await", "v8-perf", /\bawait\s+await\b/u, "Remove redundant `await await` (a single `await` already unwraps nested Promises).", "code", true),
	defPass16Rule("no-promise-allsettled-single", "v8-perf", /\bPromise\.allSettled\s*\(\s*\[\s*[^,\]]+\s*\]\s*\)/u, "Avoid wrapping a single promise in `Promise.allSettled([p])`; await it directly with `try`/`catch`."),
	defPass16Rule("no-promise-resolve-empty-then", "v8-perf", /\bPromise\.resolve\s*\(\s*\)\.then\s*\(/u, "Use `queueMicrotask()` or an `async` function instead of `Promise.resolve().then(...)`."),
	defPass16Rule("no-new-promise-noop-executor", "error-hygiene", /\bnew\s+Promise\s*\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/u, "Never-settling `new Promise(() => {})` leaks memory and hangs pending awaits."),
	defPass16Rule("no-throw-void-expression", "error-hygiene", /\bthrow\s+void\b/u, "Do not `throw void ...`; throw a descriptive `Error` instance."),
	defPass16Rule("no-throw-plain-object-literal", "error-hygiene", /\bthrow\s+\{/u, "Throw an `Error` instance instead of a plain object literal to preserve stack traces."),
	defPass16Rule("no-catch-binding-reassign", "error-hygiene", /\bcatch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{\s*\1\s*=/u, "Do not reassign the `catch` error parameter; create a new local variable instead."),
	defPass16Rule("no-boolean-return-if-else", "modern-node", /\bif\s*\([^)\n]+\)\s*\{\s*return\s+true\s*;?\s*\}\s*else\s*\{\s*return\s+false\s*;?\s*\}/u, "Return the boolean condition directly instead of `if (cond) { return true } else { return false }`."),
	defPass16Rule("no-import-self-dot", "esm", /\bfrom\s+['"]\.\/?['"]/u, "Avoid ambiguous directory self-imports (`from '.'` / `from './'`); import an explicit module file.", "code-with-strings"),
	defPass16Rule("no-import-node-modules-path", "esm", /\bfrom\s+['"][^'"]*node_modules\//u, "Never import directly through a `node_modules/` path; import the package specifier instead.", "code-with-strings"),
	defPass16Rule("no-empty-export-braces", "esm", /^[ \t]*export\s+\{\s*\}\s*;?[ \t]*$/mu, "Remove unnecessary empty `export {}` shim statements in ESM modules."),
	defPass16Rule("no-cjs-module-exports-in-mts", "esm", /\bmodule\.exports\s*=|\bexports\.[A-Za-z_$][\w$]*\s*=/u, "CommonJS `module.exports`/`exports.*` assignments are invalid in ESM `.mts` modules; use `export`.", "code", false, isMtsFile$2),
	defPass16Rule("no-console-group-calls", "tooling", /\bconsole\.(?:group|groupCollapsed|groupEnd)\s*\(/u, "Remove stray `console.group`/`groupCollapsed`/`groupEnd` calls from authored source."),
	defPass16Rule("no-console-count-call", "tooling", /\bconsole\.count\s*\(/u, "Remove stray `console.count()` diagnostic calls from authored source."),
	defPass16Rule("no-global-alert-prompt", "tooling", /(?<![.\w$])(?:alert|prompt)\s*\(/u, "Avoid browser modal globals `alert()` / `prompt()` in committed source."),
	defPass16Rule("no-nocommit-comment-marker", "tooling", /(?:\/\/|\/\*)\s*(?:NOCOMMIT|DO NOT SUBMIT)\b/iu, "Remove temporary `NOCOMMIT` / `DO NOT SUBMIT` debug code before committing.", "comments"),
	defPass16Rule("no-foreign-linter-directive", "tooling", /(?:\/\/|\/\*)\s*(?:tslint:disable|jshint\s|jslint\s|biome-ignore)\b/u, "Repository uses oxlint; remove obsolete TSLint/JSHint/JSLint/Biome suppression comments.", "comments"),
	defPass16Rule("no-prettier-ignore-directive", "tooling", /(?:\/\/|\/\*)\s*prettier-ignore\b/u, "Repository uses oxfmt, not Prettier; remove `prettier-ignore` comments.", "comments"),
	defPass16Rule("no-empty-loop-semicolon", "error-hygiene", /\b(?:while|for)\s*\([^)\n]+\)\s*;\s*$/mu, "Avoid accidental empty loop body terminated by a stray semicolon (`while (...);`).")
];
const PASS16_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-await-non-async-literal": "Eliminates unnecessary microtask ticks from `await` on primitive literals",
	"no-double-await": "Removes redundant `await await` chains in async functions",
	"no-promise-allsettled-single": "Eliminates array/tuple wrapper overhead from single-element `Promise.allSettled`",
	"no-promise-resolve-empty-then": "Uses explicit `queueMicrotask()` over `Promise.resolve().then(...)`",
	"no-new-promise-noop-executor": "Prevents leaked never-settling `new Promise(() => {})` instances",
	"no-throw-void-expression": "Prevents throwing `undefined` via `throw void ...`",
	"no-throw-plain-object-literal": "Preserves stack traces by banning `throw { ... }` plain objects",
	"no-catch-binding-reassign": "Preserves original caught errors by banning catch-parameter reassignment",
	"no-boolean-return-if-else": "Simplifies `if (cond) { return true } else { return false }` to `return cond`",
	"no-import-self-dot": "Prevents ambiguous `from '.'` directory imports in native ESM",
	"no-import-node-modules-path": "Prevents brittle direct `node_modules/` import paths",
	"no-empty-export-braces": "Removes unnecessary `export {}` shims from ESM modules",
	"no-cjs-module-exports-in-mts": "Prevents ReferenceError crashes from `module.exports` in `.mts` modules",
	"no-console-group-calls": "Removes stray `console.group`/`groupEnd` diagnostics from source",
	"no-console-count-call": "Removes stray `console.count()` diagnostic calls from source",
	"no-global-alert-prompt": "Blocks browser `alert()`/`prompt()` calls in repository source",
	"no-nocommit-comment-marker": "Blocks temporary `NOCOMMIT`/`DO NOT SUBMIT` changes from landing",
	"no-foreign-linter-directive": "Keeps linter directives aligned exclusively with oxlint",
	"no-prettier-ignore-directive": "Keeps formatter directives aligned exclusively with oxfmt",
	"no-empty-loop-semicolon": "Catches accidental empty loop bodies caused by trailing semicolons"
});

function defPass17Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS17_SOURCE_INVARIANT_RULES = [
	defPass17Rule("no-url-searchparams-leading-qmark-literal", "modern-node", /\bnew\s+URLSearchParams\s*\(\s*['"]\?/u, "Omit the leading `'?'` in `new URLSearchParams('a=1')` literals.", "code-with-strings", true),
	defPass17Rule("no-new-url-empty-string", "error-hygiene", /\bnew\s+URL\s*\(\s*['"]['"]\s*(?:,|\))/u, "`new URL('')` throws `TypeError: Invalid URL` at runtime.", "code-with-strings"),
	defPass17Rule("no-text-decoder-empty-label", "error-hygiene", /\bnew\s+TextDecoder\s*\(\s*['"]['"]\s*\)/u, "`new TextDecoder('')` throws `RangeError` for an unknown encoding; omit or pass `'utf-8'`.", "code-with-strings"),
	defPass17Rule("no-text-encoder-encode-empty", "v8-perf", /\.encode\s*\(\s*['"]['"]\s*\)/u, "Use `new Uint8Array(0)` instead of `encoder.encode('')`.", "code-with-strings"),
	defPass17Rule("no-abort-signal-timeout-negative", "error-hygiene", /\bAbortSignal\.timeout\s*\(\s*-\d+\s*\)/u, "`AbortSignal.timeout()` with a negative millisecond value throws `TypeError`."),
	defPass17Rule("no-abort-signal-any-empty", "v8-perf", /\bAbortSignal\.any\s*\(\s*\[\s*\]\s*\)/u, "`AbortSignal.any([])` returns a never-aborting dummy signal."),
	defPass17Rule("no-structured-clone-primitive-literal", "v8-perf", /\bstructuredClone\s*\(\s*(?:['"][^'"\n]*['"]|\d+|true|false|null|undefined)\s*\)/u, "Primitives are immutable; remove redundant `structuredClone()` on primitive literals.", "code-with-strings", true),
	defPass17Rule("no-performance-mark-empty-name", "tooling", /\bperformance\.(?:mark|measure)\s*\(\s*['"]['"]\s*[,)]/u, "Pass a descriptive non-empty name to `performance.mark()`/`performance.measure()`.", "code-with-strings"),
	defPass17Rule("no-timers-delay-negative", "error-hygiene", /\bdelay\s*\(\s*-\d+\s*\)/u, "Avoid negative delay durations in `delay(-n)`."),
	defPass17Rule("no-settimeout-nan-delay", "error-hygiene", /\bset(?:Timeout|Interval)\s*\([^,\n]+,\s*(?:NaN|Infinity)\s*\)/u, "`setTimeout`/`setInterval` with `NaN` or `Infinity` silently coerces to `1ms` delay."),
	defPass17Rule("no-worker-empty-filename", "error-hygiene", /\bnew\s+Worker\s*\(\s*['"]['"]\s*\)/u, "`new Worker('')` fails at runtime; pass a valid module URL or path.", "code-with-strings"),
	defPass17Rule("no-intl-empty-locale", "error-hygiene", /\bnew\s+Intl\.(?:DateTimeFormat|NumberFormat|Collator|PluralRules|Segmenter)\s*\(\s*['"]['"]\s*[,)]/u, "Passing empty locale `''` to `Intl.*` throws `RangeError`; pass `undefined` or a BCP 47 tag.", "code-with-strings"),
	defPass17Rule("no-fs-chmod-string-octal-arg", "modern-node", /\bchmod(?:Sync)?\s*\([^,\n]+,\s*['"]0?[0-7]{3,4}['"]\s*\)/u, "Pass a numeric octal literal (`0o600`, `0o755`) to `chmod`/`chmodSync` instead of a quoted string.", "code-with-strings", true),
	defPass17Rule("no-fs-mkdir-string-octal-arg", "modern-node", /\bmkdir(?:Sync)?\s*\([^,\n]+,\s*['"]0?[0-7]{3,4}['"]\s*\)/u, "Pass a numeric octal literal (`0o700`, `0o755`) to `mkdir`/`mkdirSync` instead of a quoted string.", "code-with-strings", true),
	defPass17Rule("no-fs-utimes-nan-time", "error-hygiene", /\butimes(?:Sync)?\s*\([^)\n]*\bNaN\b/u, "Passing `NaN` to `utimes`/`utimesSync` throws `RangeError` or writes invalid timestamps."),
	defPass17Rule("no-buffer-alloc-negative-size", "error-hygiene", /\bBuffer\.alloc\s*\(\s*-\d+/u, "`Buffer.alloc()` with a negative byte size throws `RangeError` at runtime."),
	defPass17Rule("no-buffer-subarray-same-bounds", "v8-perf", /\.subarray\s*\(\s*(\d+)\s*,\s*\1\s*\)/u, "`.subarray(n, n)` with identical bounds always returns an empty zero-length view."),
	defPass17Rule("no-path-relative-same-ident", "v8-perf", /\bpath\.(?:posix\.|win32\.)?relative\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*\1\s*\)/u, "`path.relative(p, p)` with identical paths always returns `''`."),
	defPass17Rule("no-path-empty-literal-inspect", "v8-perf", /\bpath\.(?:posix\.|win32\.)?(?:basename|dirname|extname)\s*\(\s*['"]['"]\s*\)/u, "Avoid calling `path.basename`/`dirname`/`extname` on an empty string literal.", "code-with-strings"),
	defPass17Rule("no-legacy-process-hrtime", "modern-node", /\bprocess\.hrtime\s*\(\s*\)/u, "Prefer `process.hrtime.bigint()` or `performance.now()` over legacy tuple `process.hrtime()`.")
];
const PASS17_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-url-searchparams-leading-qmark-literal": "Cleans redundant leading `'?'` in `new URLSearchParams()` literals",
	"no-new-url-empty-string": "Prevents runtime `TypeError` from `new URL('')`",
	"no-text-decoder-empty-label": "Prevents runtime `RangeError` from `new TextDecoder('')`",
	"no-text-encoder-encode-empty": "Replaces `encoder.encode('')` call overhead with `new Uint8Array(0)`",
	"no-abort-signal-timeout-negative": "Prevents `TypeError` from negative `AbortSignal.timeout(-n)` values",
	"no-abort-signal-any-empty": "Eliminates dummy `AbortSignal.any([])` allocations",
	"no-structured-clone-primitive-literal": "Eliminates redundant `structuredClone()` calls on immutable primitive literals",
	"no-performance-mark-empty-name": "Ensures `performance.mark`/`measure` calls use descriptive non-empty names",
	"no-timers-delay-negative": "Prevents invalid negative durations in `delay(-n)` calls",
	"no-settimeout-nan-delay": "Prevents silent 1ms coercion from `NaN`/`Infinity` timer delays",
	"no-worker-empty-filename": "Prevents runtime failure from `new Worker('')`",
	"no-intl-empty-locale": "Prevents runtime `RangeError` from empty `''` locales in `Intl.*`",
	"no-fs-chmod-string-octal-arg": "Enforces numeric octal literals in `chmod`/`chmodSync` calls",
	"no-fs-mkdir-string-octal-arg": "Enforces numeric octal literals in `mkdir`/`mkdirSync` calls",
	"no-fs-utimes-nan-time": "Prevents invalid `NaN` timestamps in `utimes`/`utimesSync`",
	"no-buffer-alloc-negative-size": "Prevents runtime `RangeError` from negative `Buffer.alloc(-n)` sizes",
	"no-buffer-subarray-same-bounds": "Catches always-empty `.subarray(n, n)` views with identical bounds",
	"no-path-relative-same-ident": "Catches tautological `path.relative(p, p)` calls",
	"no-path-empty-literal-inspect": "Removes no-op `path.basename`/`dirname`/`extname` calls on empty literals",
	"no-legacy-process-hrtime": "Migrates legacy tuple `process.hrtime()` to `process.hrtime.bigint()` / `performance.now()`"
});

function defPass18Rule(id, category, pattern, message, target = "code", allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS18_SOURCE_INVARIANT_RULES = [
	defPass18Rule("no-hardcoded-aws-access-key", "security", /['"](?:AKIA|ASIA)[0-9A-Z]{16}['"]/u, "Do not hardcode AWS access keys (`AKIA*`/`ASIA*`) in committed source.", "code-with-strings", true),
	defPass18Rule("no-hardcoded-github-token", "security", /['"](?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}['"]/u, "Do not hardcode GitHub access tokens (`ghp_*`/`gho_*`/`ghs_*`) in committed source.", "code-with-strings", true),
	defPass18Rule("no-hardcoded-npm-token", "security", /['"]npm_[A-Za-z0-9]{20,}['"]/u, "Do not hardcode npm registry tokens (`npm_*`) in committed source.", "code-with-strings", true),
	defPass18Rule("no-hardcoded-slack-token", "security", /['"]xox[baprs]-[0-9A-Za-z-]{15,}['"]/u, "Do not hardcode Slack API tokens (`xox*-*`) in committed source.", "code-with-strings", true),
	defPass18Rule("no-hardcoded-stripe-live-key", "security", /['"]sk_live_[0-9A-Za-z]{16,}['"]/u, "Do not hardcode Stripe live secret keys (`sk_live_*`) in committed source.", "code-with-strings", true),
	defPass18Rule("no-aws-imds-metadata-ip", "security", /['"]https?:\/\/169\.254\.169\.254\b/u, "Avoid hardcoded cloud metadata IP `169.254.169.254` (SSRF exposure risk).", "code-with-strings", true),
	defPass18Rule("no-hardcoded-0000-bind-host", "security", /\bhost\s*:\s*['"]0\.0\.0\.0['"]/u, "Avoid binding local services to all interfaces (`host: '0.0.0.0'`); bind to `'127.0.0.1'`.", "code-with-strings"),
	defPass18Rule("no-child-process-exec-interpolated", "security", /\bexec(?:Sync)?\s*\(\s*`[^`\n]*\$\{/u, "Avoid shell-interpolated `exec`/`execSync` template strings (command injection risk); use `execFileSync` with an args array.", "code-with-strings"),
	defPass18Rule("no-npm-registry-http-cleartext", "security", /['"]http:\/\/registry\.npmjs\.org\b/u, "Always use `https://registry.npmjs.org` instead of cleartext `http://`.", "code-with-strings", true),
	defPass18Rule("no-git-insecure-ssl-verify-false", "security", /GIT_SSL_NO_VERIFY/u, "Do not disable Git TLS verification via `GIT_SSL_NO_VERIFY`.", "code-with-strings", true),
	defPass18Rule("no-curl-insecure-flag", "security", /['"]--insecure['"]|curl\s+[^'"`\n]*\s-k\b/u, "Do not disable TLS certificate verification with `curl --insecure` / `-k`.", "code-with-strings", true),
	defPass18Rule("no-wget-no-check-certificate", "security", /--no-check-certificate\b/u, "Do not disable TLS verification with `--no-check-certificate`.", "code-with-strings", true),
	defPass18Rule("no-chmod-world-writable-777", "security", /(?:chmod(?:Sync)?\s*\([^,\n]+,|\bmode\s*:)\s*0o?777\b/u, "Avoid world-writable `0o777` permissions; use least-privilege `0o600`, `0o644`, or `0o755`."),
	defPass18Rule("no-crypto-weak-hash-uppercase", "security", /\bcreate(?:Hash|Hmac)\s*\(\s*['"](?:MD5|SHA1|SHA-1|MD4|RIPEMD160)['"]/u, "Avoid weak `MD5`/`SHA1`/`SHA-1`/`MD4`/`RIPEMD160` hash or HMAC algorithms; use `sha256` or `sha512`.", "code-with-strings"),
	defPass18Rule("no-crypto-weak-dh-group", "security", /\bgetDiffieHellman\s*\(\s*['"]modp(?:1|2|5)['"]\s*\)/u, "Avoid weak Diffie-Hellman groups (`modp1`/`modp2`/`modp5`); use `modp14`+ or X25519.", "code-with-strings"),
	defPass18Rule("no-object-assign-prototype-target", "security", /\bObject\.assign\s*\(\s*[A-Za-z_$][\w$]*\.prototype\s*,/u, "Avoid mutating class/built-in prototypes via `Object.assign(Foo.prototype, ...)`."),
	defPass18Rule("no-dynamic-bracket-proto-write", "security", /\[\s*['"]__proto__['"]\s*\]\s*=/u, "Avoid writing to `obj['__proto__']` (prototype pollution and V8 deopt).", "code-with-strings"),
	defPass18Rule("no-constructor-prototype-write", "security", /\.constructor\.prototype\b/u, "Avoid accessing `.constructor.prototype` (prototype-pollution gadget chain)."),
	defPass18Rule("no-unsafe-dangerously-set-innerhtml", "security", /\bdangerouslySetInnerHTML\b/u, "Avoid `dangerouslySetInnerHTML` XSS sinks; render escaped text or structured elements."),
	defPass18Rule("no-unsafe-iframe-srcdoc", "security", /\.srcdoc\s*=(?!=)/u, "Avoid raw HTML injection via `iframe.srcdoc = ...`.")
];
const PASS18_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-hardcoded-aws-access-key": "Blocks hardcoded AWS access keys from entering committed source",
	"no-hardcoded-github-token": "Blocks hardcoded GitHub tokens from entering committed source",
	"no-hardcoded-npm-token": "Blocks hardcoded npm tokens from entering committed source",
	"no-hardcoded-slack-token": "Blocks hardcoded Slack tokens from entering committed source",
	"no-hardcoded-stripe-live-key": "Blocks hardcoded Stripe live secret keys from entering committed source",
	"no-aws-imds-metadata-ip": "Blocks hardcoded cloud IMDS `169.254.169.254` SSRF targets",
	"no-hardcoded-0000-bind-host": "Prevents accidental all-interface `0.0.0.0` exposure in favor of `'127.0.0.1'`",
	"no-child-process-exec-interpolated": "Blocks command injection via interpolated `exec`/`execSync` template strings",
	"no-npm-registry-http-cleartext": "Enforces HTTPS for npm registry URLs",
	"no-git-insecure-ssl-verify-false": "Prevents disabling Git TLS verification via `GIT_SSL_NO_VERIFY`",
	"no-curl-insecure-flag": "Prevents disabling TLS verification with `curl --insecure` / `-k`",
	"no-wget-no-check-certificate": "Prevents disabling TLS verification with `--no-check-certificate`",
	"no-chmod-world-writable-777": "Prevents world-writable `0o777` file and directory permissions",
	"no-crypto-weak-hash-uppercase": "Blocks uppercase weak `MD5`/`SHA1`/`MD4`/`RIPEMD160` crypto digests",
	"no-crypto-weak-dh-group": "Blocks weak 768\u20131536 bit Diffie-Hellman groups (`modp1`/`modp2`/`modp5`)",
	"no-object-assign-prototype-target": "Prevents runtime prototype mutation via `Object.assign(Foo.prototype, ...)`",
	"no-dynamic-bracket-proto-write": "Blocks prototype pollution writes via `obj['__proto__'] = ...`",
	"no-constructor-prototype-write": "Blocks `.constructor.prototype` prototype-pollution gadget chains",
	"no-unsafe-dangerously-set-innerhtml": "Blocks `dangerouslySetInnerHTML` XSS injection sinks",
	"no-unsafe-iframe-srcdoc": "Blocks raw HTML injection via `iframe.srcdoc` assignments"
});

function defPass19Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS19_SOURCE_INVARIANT_RULES = [
	defPass19Rule("no-typed-array-negative-length", "error-hygiene", /\bnew\s+(?:Uint8|Int8|Uint16|Int16|Uint32|Int32|Float32|Float64|BigInt64|BigUint64)Array\s*\(\s*-\d+\s*\)/u, "TypedArray constructor with a negative length throws `RangeError` at runtime."),
	defPass19Rule("no-array-buffer-negative-size", "error-hygiene", /\bnew\s+(?:Shared)?ArrayBuffer\s*\(\s*-\d+\s*\)/u, "`ArrayBuffer`/`SharedArrayBuffer` with a negative byteLength throws `RangeError`."),
	defPass19Rule("no-dataview-negative-offset", "error-hygiene", /\bnew\s+DataView\s*\([^,\n]+,\s*-\d+/u, "`new DataView()` with a negative byteOffset throws `RangeError`."),
	defPass19Rule("no-typed-array-from-empty", "v8-perf", /\b(?:Uint8|Int32|Float64)Array\.from\s*\(\s*\[\s*\]\s*\)/u, "Use `new Uint8Array(0)` (or matching TypedArray) directly instead of `*.from([])`.", "code", true),
	defPass19Rule("no-string-from-charcode-empty", "v8-perf", /\bString\.from(?:CharCode|CodePoint)\s*\(\s*\)/u, "Use `''` directly instead of zero-argument `String.fromCharCode()`/`fromCodePoint()`.", "code", true),
	defPass19Rule("no-string-char-negative-index", "error-hygiene", /\.(?:charAt|charCodeAt|codePointAt)\s*\(\s*-\d+\s*\)/u, "`.charAt`/`charCodeAt`/`codePointAt` do not accept negative indices; use `.at(-n)`."),
	defPass19Rule("no-string-normalize-invalid-form", "error-hygiene", /\.normalize\s*\(\s*['"](?!NFC|NFD|NFKC|NFKD)[A-Za-z0-9_-]+['"]\s*\)/u, "`.normalize()` only accepts `NFC`, `NFD`, `NFKC`, or `NFKD`; other forms throw `RangeError`.", "code-with-strings"),
	defPass19Rule("no-string-pad-negative", "v8-perf", /\.pad(?:Start|End)\s*\(\s*-\d+/u, "`.padStart(-n)` / `.padEnd(-n)` with a negative target length is always a no-op."),
	defPass19Rule("no-string-repeat-negative", "error-hygiene", /\.repeat\s*\(\s*-\d+/u, "`.repeat(-n)` with a negative count throws `RangeError` at runtime."),
	defPass19Rule("no-number-tostring-invalid-radix", "error-hygiene", /\.toString\s*\(\s*(?:0|1|37|64|100)\s*\)/u, "`Number.prototype.toString(radix)` requires a radix between `2` and `36` (throws `RangeError`)."),
	defPass19Rule("no-parseint-invalid-radix", "error-hygiene", /\bNumber\.parseInt\s*\([^,\n]+,\s*(?:0|1|37|64)\s*\)/u, "`Number.parseInt()` radix must be between `2` and `36`."),
	defPass19Rule("no-number-isinteger-literal", "v8-perf", /\bNumber\.is(?:Integer|SafeInteger)\s*\(\s*\d+\s*\)/u, "`Number.isInteger()` on an integer literal is statically constant."),
	defPass19Rule("no-math-identity-infinity-bound", "v8-perf", /\bMath\.max\s*\(\s*-Infinity\s*,|\bMath\.min\s*\(\s*Infinity\s*,/u, "Remove identity `-Infinity` in `Math.max(-Infinity, x)` or `Infinity` in `Math.min(Infinity, x)`."),
	defPass19Rule("no-math-sign-double-call", "v8-perf", /\bMath\.sign\s*\(\s*Math\.sign\s*\(/u, "Remove redundant nested `Math.sign(Math.sign(x))` call.", "code", true),
	defPass19Rule("no-math-imul-one-noop", "v8-perf", /\bMath\.imul\s*\(\s*1\s*,/u, "Avoid `Math.imul(1, x)` no-op multiplication."),
	defPass19Rule("no-array-flat-negative-depth", "v8-perf", /\.flat\s*\(\s*-\d+\s*\)/u, "`.flat(-n)` with a negative depth does not flatten and just copies the array."),
	defPass19Rule("no-array-tospliced-zero-noop", "v8-perf", /\.toSpliced\s*\(\s*\d+\s*,\s*0\s*\)/u, "`.toSpliced(i, 0)` with no inserted elements is a redundant array clone; use `[...arr]`."),
	defPass19Rule("no-array-with-negative-zero", "modern-node", /\.with\s*\(\s*-0\s*,/u, "Use index `0` instead of `-0` in `.with(-0, value)`.", "code", true),
	defPass19Rule("no-string-split-undefined", "modern-node", /\.split\s*\(\s*undefined\s*\)/u, "`str.split(undefined)` always returns `[str]`."),
	defPass19Rule("no-new-regexp-duplicate-flags", "error-hygiene", /\bnew\s+RegExp\s*\([^,\n]+,\s*['"][a-z]*([gimsuvy])[a-z]*\1[a-z]*['"]\s*\)/u, "Duplicate flags in `new RegExp(..., flags)` throw `SyntaxError` at runtime.", "code-with-strings")
];
const PASS19_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-typed-array-negative-length": "Prevents runtime `RangeError` from negative TypedArray lengths",
	"no-array-buffer-negative-size": "Prevents runtime `RangeError` from negative ArrayBuffer byte sizes",
	"no-dataview-negative-offset": "Prevents runtime `RangeError` from negative DataView byte offsets",
	"no-typed-array-from-empty": "Replaces `TypedArray.from([])` call overhead with `new TypedArray(0)`",
	"no-string-from-charcode-empty": "Replaces zero-arg `String.fromCharCode()` with literal `''`",
	"no-string-char-negative-index": "Prevents out-of-range negative indices in `.charAt`/`.charCodeAt`/`.codePointAt`",
	"no-string-normalize-invalid-form": "Prevents runtime `RangeError` from invalid Unicode normalization forms",
	"no-string-pad-negative": "Eliminates no-op `.padStart(-n)` / `.padEnd(-n)` calls",
	"no-string-repeat-negative": "Prevents runtime `RangeError` from negative `.repeat(-n)` counts",
	"no-number-tostring-invalid-radix": "Prevents runtime `RangeError` from out-of-range `.toString(radix)` values",
	"no-parseint-invalid-radix": "Prevents `NaN` returns from invalid `Number.parseInt` radices",
	"no-number-isinteger-literal": "Removes constant `Number.isInteger()` checks on integer literals",
	"no-math-identity-infinity-bound": "Removes redundant `-Infinity`/`Infinity` identity bounds in `Math.max`/`Math.min`",
	"no-math-sign-double-call": "Removes redundant nested `Math.sign(Math.sign(x))` calls",
	"no-math-imul-one-noop": "Eliminates no-op `Math.imul(1, x)` multiplications",
	"no-array-flat-negative-depth": "Eliminates misleading negative-depth `.flat(-n)` copies",
	"no-array-tospliced-zero-noop": "Eliminates no-op `.toSpliced(i, 0)` array copies",
	"no-array-with-negative-zero": "Normalizes `.with(-0, v)` index to explicit `0`",
	"no-string-split-undefined": "Catches no-op `str.split(undefined)` calls returning `[str]`",
	"no-new-regexp-duplicate-flags": "Prevents runtime `SyntaxError` from duplicate flags in `new RegExp()`"
});

function defPass20Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS20_SOURCE_INVARIANT_RULES = [
	defPass20Rule("no-ts-partial-of-partial", "type-safety", /\bPartial<\s*Partial</u, "Remove redundant nested `Partial<Partial<T>>`; use `Partial<T>`.", "code", true),
	defPass20Rule("no-ts-required-of-required", "type-safety", /\bRequired<\s*Required</u, "Remove redundant nested `Required<Required<T>>`; use `Required<T>`.", "code", true),
	defPass20Rule("no-ts-readonly-of-readonly", "type-safety", /\bReadonly<\s*Readonly</u, "Remove redundant nested `Readonly<Readonly<T>>`; use `Readonly<T>`.", "code", true),
	defPass20Rule("no-ts-nonnullable-of-nonnullable", "type-safety", /\bNonNullable<\s*NonNullable</u, "Remove redundant nested `NonNullable<NonNullable<T>>`; use `NonNullable<T>`.", "code", true),
	defPass20Rule("no-ts-promise-of-promise", "type-safety", /\bPromise<\s*Promise</u, "Promises automatically unwrap; replace `Promise<Promise<T>>` with `Promise<T>`.", "code", true),
	defPass20Rule("no-ts-record-never-key", "type-safety", /\bRecord<\s*never\s*,/u, "`Record<never, T>` accepts any object; use `Record<string, never>` for an empty record."),
	defPass20Rule("no-ts-pick-never-key", "type-safety", /\bPick<[^,\n]+,\s*never\s*>/u, "`Pick<T, never>` produces an empty `{}` object type."),
	defPass20Rule("no-ts-omit-never-key", "type-safety", /\bOmit<[^,\n]+,\s*never\s*>/u, "`Omit<T, never>` is a no-op identical to `T`."),
	defPass20Rule("no-ts-exclude-same-type", "type-safety", /\bExclude<\s*([A-Za-z_$][\w$]*)\s*,\s*\1\s*>/u, "`Exclude<T, T>` always evaluates to `never`."),
	defPass20Rule("no-ts-extract-same-type", "type-safety", /\bExtract<\s*([A-Za-z_$][\w$]*)\s*,\s*\1\s*>/u, "`Extract<T, T>` is a no-op identical to `T`."),
	defPass20Rule("no-ts-keyof-never", "type-safety", /\bkeyof\s+never\b/u, "Use `PropertyKey` explicitly instead of cryptic `keyof never`."),
	defPass20Rule("no-typeof-literal-primitive", "type-safety", /\btypeof\s+(?:true|false|null|undefined|\d+)\b/u, "`typeof` on a constant primitive literal is statically known."),
	defPass20Rule("no-nullish-coalesce-non-null-literal", "error-hygiene", /(?:(?<=["'])|\b\d+|\btrue|\bfalse)\s*\?\?\s*/u, "Left-hand side of `??` is a non-nullish literal; the right-hand fallback is unreachable.", "code-with-strings"),
	defPass20Rule("no-logical-and-false-literal", "error-hygiene", /(?:^|[([{,?:]|(?<![!=<>])=)\s*false\s*&&\s*[A-Za-z_$(]/u, "`false && ...` always short-circuits and makes the right-hand branch unreachable."),
	defPass20Rule("no-logical-or-true-literal", "error-hygiene", /(?:^|[([{,?:]|(?<![!=<>])=)\s*true\s*\|\|\s*[A-Za-z_$(]/u, "`true || ...` always short-circuits and makes the right-hand branch unreachable."),
	defPass20Rule("no-bitwise-and-zero", "error-hygiene", /[A-Za-z0-9_$)\]]\s*&\s*0(?![.\dxbo])/u, "`x & 0` always evaluates to `0`."),
	defPass20Rule("no-modulo-by-zero", "error-hygiene", /%\s*0(?![.\dxbo])/u, "Modulo by literal `0` (`x % 0`) always evaluates to `NaN`."),
	defPass20Rule("no-divide-by-zero-literal", "error-hygiene", /(?<![/*])\/\s*0(?![.\dxbo])/u, "Division by literal `0` produces `Infinity`/`-Infinity`/`NaN`."),
	defPass20Rule("no-unary-plus-boolean-literal", "modern-node", /(?<![\w$])\+\s*(?:true|false)\b/u, "Replace cryptic `+true`/`+false` with explicit `1`/`0`."),
	defPass20Rule("no-negated-boolean-literal", "modern-node", /(?<!!)!\s*(?:true|false)\b/u, "Replace negated boolean literals (`!true`/`!false`) directly with `false`/`true`.", "code", true)
];
const PASS20_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-ts-partial-of-partial": "Simplifies redundant nested `Partial<Partial<T>>` types",
	"no-ts-required-of-required": "Simplifies redundant nested `Required<Required<T>>` types",
	"no-ts-readonly-of-readonly": "Simplifies redundant nested `Readonly<Readonly<T>>` types",
	"no-ts-nonnullable-of-nonnullable": "Simplifies redundant nested `NonNullable<NonNullable<T>>` types",
	"no-ts-promise-of-promise": "Simplifies impossible nested `Promise<Promise<T>>` return types",
	"no-ts-record-never-key": "Prevents overly permissive `Record<never, T>` empty-object types",
	"no-ts-pick-never-key": "Catches empty `Pick<T, never>` utility types",
	"no-ts-omit-never-key": "Removes no-op `Omit<T, never>` utility wrappers",
	"no-ts-exclude-same-type": "Catches `Exclude<T, T>` collapsing unconditionally to `never`",
	"no-ts-extract-same-type": "Removes no-op `Extract<T, T>` utility wrappers",
	"no-ts-keyof-never": "Uses explicit `PropertyKey` instead of `keyof never`",
	"no-typeof-literal-primitive": "Removes constant `typeof` checks on primitive literals",
	"no-nullish-coalesce-non-null-literal": "Catches dead `??` fallbacks after non-nullish literals",
	"no-logical-and-false-literal": "Catches dead unreachable branches after `false && ...`",
	"no-logical-or-true-literal": "Catches dead unreachable branches after `true || ...`",
	"no-bitwise-and-zero": "Catches constant-zero `x & 0` bitwise expressions",
	"no-modulo-by-zero": "Prevents guaranteed `NaN` from `x % 0`",
	"no-divide-by-zero-literal": "Prevents `Infinity`/`NaN` from division by literal `0`",
	"no-unary-plus-boolean-literal": "Replaces cryptic `+true`/`+false` with explicit `1`/`0`",
	"no-negated-boolean-literal": "Simplifies `!true`/`!false` directly to `false`/`true`"
});

const isMtsFile$1 = (rel) => rel.endsWith(".mts");
function defPass21Rule(id, category, pattern, message, target = "code", autoFixable = false, fileFilter, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: target === "comments",
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter
	};
}
const PASS21_SOURCE_INVARIANT_RULES = [
	defPass21Rule("no-promise-then-noop-callback", "v8-perf", /\.then\s*\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/u, "Remove no-op `.then(() => {})` handler (allocates an unnecessary Promise)."),
	defPass21Rule("no-promise-resolve-nested", "v8-perf", /\bPromise\.resolve\s*\(\s*Promise\.resolve\s*\(/u, "Remove redundant nested `Promise.resolve(Promise.resolve(...))`."),
	defPass21Rule("no-promise-then-empty-call", "v8-perf", /\.then\s*\(\s*\)/u, "Remove no-op zero-argument `.then()` call."),
	defPass21Rule("no-promise-catch-empty-call", "error-hygiene", /\.catch\s*\(\s*\)/u, "Zero-argument `.catch()` does not handle rejections; pass a handler or remove it."),
	defPass21Rule("no-promise-finally-empty-fn", "v8-perf", /\.finally\s*\(\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)/u, "Remove no-op `.finally(() => {})` handler."),
	defPass21Rule("no-void-async-iife-unhandled", "error-hygiene", /\bvoid\s+\(\s*async\s*\(/u, "Avoid fire-and-forget `void (async () => ...)` without explicit `.catch()` rejection handling."),
	defPass21Rule("no-new-aggregate-error-empty", "error-hygiene", /\bnew\s+AggregateError\s*\(\s*\[\s*\]/u, "Do not throw `new AggregateError([])` with an empty errors list; use `new Error()`."),
	defPass21Rule("no-error-cause-explicit-undefined", "error-hygiene", /\{\s*cause\s*:\s*undefined\s*\}/u, "Omit `{ cause: undefined }` when no underlying error cause is present."),
	defPass21Rule("no-json-stringify-negative-space", "modern-node", /\bJSON\.stringify\s*\([^,\n]+,[^,\n]+,\s*-\d+\s*\)/u, "Negative `space` in `JSON.stringify()` is ignored; omit the argument for compact JSON."),
	defPass21Rule("no-json-stringify-bigint-literal", "error-hygiene", /\bJSON\.stringify\s*\(\s*\d+n\s*\)/u, "`JSON.stringify()` on a `BigInt` throws `TypeError` at runtime; convert to string first."),
	defPass21Rule("no-import-meta-url-concat-slash", "esm", /\bimport\.meta\.url\s*\+\s*['"]\//u, "Use `new URL(relPath, import.meta.url)` instead of concatenating strings onto `import.meta.url`.", "code-with-strings"),
	defPass21Rule("no-import-attributes-assert-keyword", "esm", /\bassert\s*\{\s*type\s*:/u, "Removed `assert { type: 'json' }` fails in Node 26; use `with { type: 'json' }`.", "code", true),
	defPass21Rule("no-export-default-empty-anon-class", "tooling", /^[ \t]*export\s+default\s+class\s*\{\s*\}/mu, "Remove empty anonymous `export default class {}` stub."),
	defPass21Rule("no-console-time-log-stray", "tooling", /\bconsole\.timeLog\s*\(/u, "Remove stray `console.timeLog()` timing diagnostics from authored source."),
	defPass21Rule("no-console-dirxml-stray", "tooling", /\bconsole\.dirxml\s*\(/u, "Remove stray `console.dirxml()` diagnostic calls from authored source."),
	defPass21Rule("no-console-log-empty-call", "tooling", /\bconsole\.log\s*\(\s*\)/u, "Remove empty `console.log()` calls; write explicit newline output via `process.stdout.write()` if needed."),
	defPass21Rule("no-istanbul-ignore-comment", "tooling", /(?:\/\/|\/\*)\s*istanbul\s+ignore\b/u, "Avoid legacy `istanbul ignore` coverage suppression comments.", "comments"),
	defPass21Rule("no-eslint-env-global-comment", "tooling", /\/\*\s*(?:eslint-env|global\s+[A-Za-z_$])\b/u, "Remove obsolete `/* eslint-env */` and `/* global ... */` ESLint header comments.", "comments"),
	defPass21Rule("no-flow-annotation-comment", "tooling", /(?:\/\/|\/\*)\s*@flow\b/u, "Repository uses TypeScript, not Flow; remove `@flow` comments.", "comments"),
	defPass21Rule("no-redundant-use-strict-in-esm", "esm", /^[ \t]*['"]use strict['"]\s*;?[ \t]*$/mu, "ESM `.mts` modules are always strict; remove redundant `'use strict'` directive.", "code-with-strings", false, isMtsFile$1, true)
];
const PASS21_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-promise-then-noop-callback": "Eliminates no-op `.then(() => {})` Promise allocations",
	"no-promise-resolve-nested": "Eliminates redundant nested `Promise.resolve(Promise.resolve(...))`",
	"no-promise-then-empty-call": "Eliminates no-op zero-argument `.then()` Promise allocations",
	"no-promise-catch-empty-call": "Catches ineffective zero-argument `.catch()` rejection handlers",
	"no-promise-finally-empty-fn": "Eliminates no-op `.finally(() => {})` Promise allocations",
	"no-void-async-iife-unhandled": "Prevents unhandled promise rejections from `void (async () => ...)`",
	"no-new-aggregate-error-empty": "Ensures `AggregateError` always wraps at least one real error",
	"no-error-cause-explicit-undefined": "Avoids attaching empty `{ cause: undefined }` properties on Errors",
	"no-json-stringify-negative-space": "Removes meaningless negative indentation counts in `JSON.stringify()`",
	"no-json-stringify-bigint-literal": "Prevents guaranteed `TypeError` from `JSON.stringify(1n)`",
	"no-import-meta-url-concat-slash": "Uses `new URL(rel, import.meta.url)` over fragile string concatenation",
	"no-import-attributes-assert-keyword": "Migrates removed `assert { type: 'json' }` to Node 26 `with { type: 'json' }`",
	"no-export-default-empty-anon-class": "Removes dead empty anonymous `export default class {}` stubs",
	"no-console-time-log-stray": "Removes stray `console.timeLog()` diagnostics from source",
	"no-console-dirxml-stray": "Removes stray `console.dirxml()` diagnostics from source",
	"no-console-log-empty-call": "Removes stray empty `console.log()` calls from source",
	"no-istanbul-ignore-comment": "Prevents legacy `istanbul ignore` coverage suppression comments",
	"no-eslint-env-global-comment": "Removes obsolete `/* eslint-env */` and `/* global */` ESLint comments",
	"no-flow-annotation-comment": "Removes obsolete `@flow` annotations from TypeScript source",
	"no-redundant-use-strict-in-esm": "Removes redundant `'use strict'` directives from native ESM `.mts` files"
});

function defPass22Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS22_SOURCE_INVARIANT_RULES = [
	defPass22Rule("no-headers-empty-name", "error-hygiene", /\.headers\.(?:get|set|has|delete|append)\s*\(\s*['"]['"]\s*[,)]/u, "Empty header name `''` in `Headers` methods throws `TypeError` at runtime.", "code-with-strings"),
	defPass22Rule("no-new-response-invalid-status", "error-hygiene", /\bnew\s+Response\s*\([^,\n]+,\s*\{\s*status\s*:\s*(?:0|99|600|999)\b/u, "`new Response()` status must be in the valid HTTP range `200..599` (throws `RangeError`)."),
	defPass22Rule("no-fetch-get-with-body", "error-hygiene", /\bfetch\s*\([^,\n]+,\s*\{[^}\n]*\bmethod\s*:\s*['"](?:GET|HEAD)['"][^}\n]*\bbody\s*:/u, "`fetch()` with `GET` or `HEAD` method cannot include a request `body` (throws `TypeError`).", "code-with-strings"),
	defPass22Rule("no-url-protocol-missing-colon", "error-hygiene", /\.protocol\s*[!=]==\s*['"](?:http|https|file|ws|wss)['"]/u, "WHATWG `URL.protocol` includes a trailing colon (`'https:'`, `'http:'`, `'file:'`).", "code-with-strings", true),
	defPass22Rule("no-blob-empty-array-only", "v8-perf", /\bnew\s+Blob\s*\(\s*\[\s*\]\s*\)/u, "Use `new Blob()` instead of allocating a throwaway `[]` in `new Blob([])`.", "code", true),
	defPass22Rule("no-compression-stream-invalid-format", "error-hygiene", /\bnew\s+(?:Compression|Decompression)Stream\s*\(\s*['"](?!gzip|deflate|deflate-raw|brotli)[a-zA-Z0-9_-]+['"]\s*\)/u, "Unsupported `CompressionStream`/`DecompressionStream` format (use `gzip`, `deflate`, `deflate-raw`, or `brotli`).", "code-with-strings"),
	defPass22Rule("no-readable-stream-empty-source", "v8-perf", /\bnew\s+ReadableStream\s*\(\s*\{\s*\}\s*\)/u, "Remove empty `{}` underlyingSource in `new ReadableStream({})`."),
	defPass22Rule("no-writable-stream-empty-sink", "v8-perf", /\bnew\s+WritableStream\s*\(\s*\{\s*\}\s*\)/u, "Remove empty `{}` underlyingSink in `new WritableStream({})`."),
	defPass22Rule("no-event-target-empty-type", "error-hygiene", /\.(?:addEventListener|removeEventListener)\s*\(\s*['"]['"]\s*,/u, "Pass a non-empty event type name to `addEventListener`/`removeEventListener`.", "code-with-strings"),
	defPass22Rule("no-new-custom-event-empty-type", "error-hygiene", /\bnew\s+(?:Custom)?Event\s*\(\s*['"]['"]\s*[,)]/u, "Pass a non-empty event type name to `new Event()` / `new CustomEvent()`.", "code-with-strings"),
	defPass22Rule("no-broadcast-channel-empty-name", "error-hygiene", /\bnew\s+BroadcastChannel\s*\(\s*['"]['"]\s*\)/u, "Pass a descriptive non-empty channel name to `new BroadcastChannel()`.", "code-with-strings"),
	defPass22Rule("no-message-channel-unused-ctor", "v8-perf", /^[ \t]*new\s+MessageChannel\s*\(\s*\)\s*;?[ \t]*$/mu, "Unused `new MessageChannel()` leaks open message ports and keeps the event loop alive."),
	defPass22Rule("no-diagnostics-channel-empty-name", "tooling", /\bdiagnostics_channel\.channel\s*\(\s*['"]['"]\s*\)|\bchannel\s*\(\s*['"]['"]\s*\)/u, "Pass a namespaced non-empty name to `diagnostics_channel.channel()`.", "code-with-strings"),
	defPass22Rule("no-fs-symlink-invalid-type", "error-hygiene", /\bsymlink(?:Sync)?\s*\([^,\n]+,[^,\n]+,\s*['"](?!dir|file|junction)[a-z]+['"]\s*\)/u, "`fs.symlink` type must be `'file'`, `'dir'`, or `'junction'`.", "code-with-strings"),
	defPass22Rule("no-fs-copyfile-self-ident", "error-hygiene", /\bcopyFile(?:Sync)?\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*\1\b/u, "`copyFile(p, p)` copying a file onto itself truncates or corrupts the file."),
	defPass22Rule("no-fs-rename-self-ident", "error-hygiene", /\brename(?:Sync)?\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*\1\b/u, "`rename(p, p)` renaming a path onto itself is a no-op typo."),
	defPass22Rule("no-fs-rm-root-slash-literal", "security", /\brm(?:Sync)?\s*\(\s*['"]\/['"]/u, "Never pass literal root `'/'` to `rm`/`rmSync`.", "code-with-strings"),
	defPass22Rule("no-fs-truncate-negative-len", "error-hygiene", /\btruncate(?:Sync)?\s*\([^,\n]+,\s*-\d+\s*\)/u, "`truncate`/`truncateSync` with a negative length silently clamps to `0` bytes."),
	defPass22Rule("no-child-process-negative-timeout", "error-hygiene", /\b(?:spawn|execFile)(?:Sync)?\s*\([^)\n]*\btimeout\s*:\s*-\d+/u, "Negative `timeout` in `spawn`/`execFile` throws `RangeError`."),
	defPass22Rule("no-child-process-zero-maxbuffer", "error-hygiene", /\b(?:spawn|execFile)(?:Sync)?\s*\([^)\n]*\bmaxBuffer\s*:\s*0\b/u, "`maxBuffer: 0` immediately fails on any child output byte.")
];
const PASS22_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-headers-empty-name": "Prevents runtime `TypeError` from empty `''` Headers field names",
	"no-new-response-invalid-status": "Prevents `RangeError` from out-of-range HTTP status codes in `new Response()`",
	"no-fetch-get-with-body": "Prevents `TypeError` from attaching a request body to `GET`/`HEAD` `fetch()`",
	"no-url-protocol-missing-colon": "Fixes missing trailing colon bugs in `url.protocol === 'https:'` checks",
	"no-blob-empty-array-only": "Eliminates throwaway `[]` allocation in `new Blob([])`",
	"no-compression-stream-invalid-format": "Prevents `TypeError` from invalid `CompressionStream` algorithms",
	"no-readable-stream-empty-source": "Removes no-op `{}` argument in `new ReadableStream({})`",
	"no-writable-stream-empty-sink": "Removes no-op `{}` argument in `new WritableStream({})`",
	"no-event-target-empty-type": "Ensures `addEventListener`/`removeEventListener` use non-empty event names",
	"no-new-custom-event-empty-type": "Ensures `Event`/`CustomEvent` instances use non-empty type names",
	"no-broadcast-channel-empty-name": "Ensures `BroadcastChannel` instances declare explicit non-empty names",
	"no-message-channel-unused-ctor": "Prevents leaked open ports from discarded `new MessageChannel()` calls",
	"no-diagnostics-channel-empty-name": "Ensures `diagnostics_channel.channel()` uses namespaced non-empty names",
	"no-fs-symlink-invalid-type": "Enforces valid `'file'`/`'dir'`/`'junction'` types in `fs.symlink()`",
	"no-fs-copyfile-self-ident": "Prevents self-overwrite truncation from `copyFile(p, p)`",
	"no-fs-rename-self-ident": "Catches no-op self-rename `rename(p, p)` typos",
	"no-fs-rm-root-slash-literal": "Blocks catastrophic `rm('/')` / `rmSync('/')` root deletion calls",
	"no-fs-truncate-negative-len": "Prevents silent 0-byte truncation from negative `truncate()` lengths",
	"no-child-process-negative-timeout": "Prevents `RangeError` from negative `spawn`/`execFile` timeouts",
	"no-child-process-zero-maxbuffer": "Prevents immediate `ENOBUFS` failures from `maxBuffer: 0`"
});

const isNotCodifyRuleFile$3 = (rel) => !rel.startsWith("packages/check/codify/");
function defPass23Rule(id, category, pattern, message, target = "code", allowStringStart = false, fileFilter) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable: false,
		fileFilter
	};
}
const PASS23_SOURCE_INVARIANT_RULES = [
	defPass23Rule("no-hardcoded-openai-api-key", "security", /['"]sk-(?:proj-)?[A-Za-z0-9]{20,}['"]/u, "Do not hardcode OpenAI API keys (`sk-*`) in committed source.", "code-with-strings", true),
	defPass23Rule("no-hardcoded-anthropic-api-key", "security", /['"]sk-ant-[A-Za-z0-9_-]{20,}['"]/u, "Do not hardcode Anthropic API keys (`sk-ant-*`) in committed source.", "code-with-strings", true),
	defPass23Rule("no-hardcoded-google-api-key", "security", /['"]AIza[0-9A-Za-z_-]{30,}['"]/u, "Do not hardcode Google API keys (`AIza*`) in committed source.", "code-with-strings", true),
	defPass23Rule("no-hardcoded-gitlab-token", "security", /['"]glpat-[A-Za-z0-9_-]{18,}['"]/u, "Do not hardcode GitLab personal access tokens (`glpat-*`) in committed source.", "code-with-strings", true),
	defPass23Rule("no-hardcoded-pypi-token", "security", /['"]pypi-[A-Za-z0-9_-]{20,}['"]/u, "Do not hardcode PyPI API tokens (`pypi-*`) in committed source.", "code-with-strings", true),
	defPass23Rule("no-hardcoded-huggingface-token", "security", /['"]hf_[A-Za-z0-9]{20,}['"]/u, "Do not hardcode Hugging Face tokens (`hf_*`) in committed source.", "code-with-strings", true),
	defPass23Rule("no-hardcoded-basic-auth-header", "security", /['"]Basic\s+[A-Za-z0-9+/]{12,}={0,2}['"]/u, "Do not hardcode HTTP `Basic` Authorization credentials in committed source.", "code-with-strings", true),
	defPass23Rule("no-hardcoded-db-dsn-password", "security", /['"](?:postgres|postgresql|mysql|mongodb(?:\+srv)?|redis):\/\/[^/\s'"@]+:[^/\s'"@]+@/u, "Do not embed database passwords directly in connection DSN strings.", "code-with-strings", true),
	defPass23Rule("no-crypto-weak-hkdf-digest", "security", /\bhkdf(?:Sync)?\s*\(\s*['"](?:md5|sha1)['"]/iu, "Avoid weak `md5`/`sha1` HKDF digests; use `sha256` or `sha512`.", "code-with-strings"),
	defPass23Rule("no-crypto-static-salt-literal", "security", /\b(?:pbkdf2|scrypt)(?:Sync)?\s*\([^,\n]+,\s*['"](?:salt|static|1234|password|test)['"]/iu, "Never use a hardcoded placeholder salt in `pbkdf2`/`scrypt`; generate a unique `randomBytes(16)` salt.", "code-with-strings"),
	defPass23Rule("no-crypto-randomint-equal-bounds", "error-hygiene", /\brandomInt\s*\(\s*(\d+)\s*,\s*\1\s*\)/u, "`randomInt(n, n)` with equal min and max throws `RangeError` at runtime."),
	defPass23Rule("no-crypto-randomint-zero-max", "error-hygiene", /\brandomInt\s*\(\s*0\s*\)/u, "`randomInt(0)` throws `RangeError` (`max` must be `>= 1`)."),
	defPass23Rule("no-tls-secure-protocol-legacy", "security", /\bsecureProtocol\s*:\s*['"](?:SSLv2|SSLv3|TLSv1)(?:_method|_client_method|_server_method)?['"]/u, "Avoid legacy `secureProtocol` SSLv2/SSLv3/TLSv1 methods; use `minVersion: \"TLSv1.3\"`.", "code-with-strings"),
	defPass23Rule("no-csp-unsafe-eval-directive", "security", /["'][^"\n]*'unsafe-eval'[^"\n]*["']/u, "Avoid `'unsafe-eval'` in Content-Security-Policy headers.", "code-with-strings", true, isNotCodifyRuleFile$3),
	defPass23Rule("no-cookie-samesite-none-insecure", "security", /SameSite=None(?![^'"\n]*Secure)/u, "Cookies with `SameSite=None` must also set the `Secure` attribute.", "code-with-strings", true),
	defPass23Rule("no-dom-insert-adjacent-html", "security", /\.insertAdjacentHTML\s*\(/u, "Avoid `.insertAdjacentHTML()` DOM XSS sinks; construct DOM nodes safely."),
	defPass23Rule("no-dom-range-contextual-fragment", "security", /\.createContextualFragment\s*\(/u, "Avoid `Range.createContextualFragment()` raw HTML parsing sinks."),
	defPass23Rule("no-location-href-javascript", "security", /\blocation\.(?:href|assign|replace)\s*(?:=|\()\s*['"]javascript:/iu, "Avoid `javascript:` navigation via `location.href`/`assign`/`replace`.", "code-with-strings"),
	defPass23Rule("no-ssh-strict-host-key-checking-no", "security", /StrictHostKeyChecking=no\b/u, "Do not disable SSH host-key verification with `StrictHostKeyChecking=no`.", "code-with-strings", true, isNotCodifyRuleFile$3),
	defPass23Rule("no-docker-privileged-flag", "security", /['"]--privileged['"]/u, "Avoid `--privileged` container escalation flags in committed source.", "code-with-strings", true, isNotCodifyRuleFile$3)
];
const PASS23_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-hardcoded-openai-api-key": "Blocks hardcoded OpenAI API keys from entering source",
	"no-hardcoded-anthropic-api-key": "Blocks hardcoded Anthropic API keys from entering source",
	"no-hardcoded-google-api-key": "Blocks hardcoded Google API keys from entering source",
	"no-hardcoded-gitlab-token": "Blocks hardcoded GitLab personal access tokens from entering source",
	"no-hardcoded-pypi-token": "Blocks hardcoded PyPI tokens from entering source",
	"no-hardcoded-huggingface-token": "Blocks hardcoded Hugging Face tokens from entering source",
	"no-hardcoded-basic-auth-header": "Blocks hardcoded HTTP Basic Authorization credentials in source",
	"no-hardcoded-db-dsn-password": "Blocks embedded passwords in database connection DSN strings",
	"no-crypto-weak-hkdf-digest": "Enforces SHA-256+ digests in HKDF key derivation",
	"no-crypto-static-salt-literal": "Prevents weak placeholder salts in `pbkdf2`/`scrypt` calls",
	"no-crypto-randomint-equal-bounds": "Prevents runtime `RangeError` from `randomInt(n, n)`",
	"no-crypto-randomint-zero-max": "Prevents runtime `RangeError` from `randomInt(0)`",
	"no-tls-secure-protocol-legacy": "Blocks obsolete `secureProtocol` SSL/TLSv1 method strings",
	"no-csp-unsafe-eval-directive": "Blocks `'unsafe-eval'` in Content-Security-Policy definitions",
	"no-cookie-samesite-none-insecure": "Requires `Secure` whenever `SameSite=None` is configured on cookies",
	"no-dom-insert-adjacent-html": "Blocks `.insertAdjacentHTML()` DOM XSS injection sinks",
	"no-dom-range-contextual-fragment": "Blocks `createContextualFragment()` raw HTML parsing sinks",
	"no-location-href-javascript": "Blocks `javascript:` URI navigation on `location`",
	"no-ssh-strict-host-key-checking-no": "Prevents MITM exposure from `StrictHostKeyChecking=no`",
	"no-docker-privileged-flag": "Prevents container breakout exposure from `--privileged` flags"
});

function defPass24Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS24_SOURCE_INVARIANT_RULES = [
	defPass24Rule("no-array-join-empty-literal", "v8-perf", /\[\s*\]\.join\s*\([^)\n]*\)/u, "`[].join(...)` always returns `''`.", "code", true),
	defPass24Rule("no-array-includes-empty-literal", "v8-perf", /\[\s*\]\.includes\s*\([^)\n]*\)/u, "`[].includes(...)` always returns `false`.", "code", true),
	defPass24Rule("no-array-indexof-empty-literal", "v8-perf", /\[\s*\]\.indexOf\s*\([^)\n]*\)/u, "`[].indexOf(...)` always returns `-1`.", "code", true),
	defPass24Rule("no-array-at-empty-literal", "v8-perf", /\[\s*\]\.at\s*\([^)\n]*\)/u, "`[].at(...)` always returns `undefined`.", "code", true),
	defPass24Rule("no-object-assign-same-target-source", "v8-perf", /\bObject\.assign\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*\1\s*\)/u, "`Object.assign(x, x)` copying an object onto itself is a no-op."),
	defPass24Rule("no-object-is-same-ident", "type-safety", /\bObject\.is\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*\1\s*\)/u, "`Object.is(x, x)` comparing a value with itself is always `true`."),
	defPass24Rule("no-object-getownpropertynames-empty", "v8-perf", /\bObject\.(?:getOwnPropertyNames|getOwnPropertySymbols)\s*\(\s*\{\s*\}\s*\)/u, "`Object.getOwnPropertyNames({})` / `getOwnPropertySymbols({})` always return `[]`."),
	defPass24Rule("no-map-lookup-after-empty-ctor", "v8-perf", /\bnew\s+Map\s*\(\s*\)\.(?:get|has|delete)\s*\(/u, "Looking up or deleting on a freshly created empty `new Map()` always yields empty/false."),
	defPass24Rule("no-set-lookup-after-empty-ctor", "v8-perf", /\bnew\s+Set\s*\(\s*\)\.(?:has|delete)\s*\(/u, "Checking or deleting on a freshly created empty `new Set()` always returns `false`."),
	defPass24Rule("no-string-case-trim-on-empty-literal", "v8-perf", /['"]['"]\.(?:toLowerCase|toUpperCase|trim|trimStart|trimEnd)\s*\(\s*\)/u, "Calling `.toLowerCase()`/`.toUpperCase()`/`.trim()` on `''` is always a no-op.", "code-with-strings", false, true),
	defPass24Rule("no-string-slice-empty-literal", "v8-perf", /['"]['"]\.slice\s*\(/u, "`''.slice(...)` always returns `''`.", "code-with-strings", false, true),
	defPass24Rule("no-string-split-empty-literal-receiver", "v8-perf", /['"]['"]\.split\s*\(/u, "Avoid splitting constant empty literal `''`.", "code-with-strings", false, true),
	defPass24Rule("no-number-tofixed-gt-100", "error-hygiene", /\.toFixed\s*\(\s*(?:10[1-9]|1[1-9]\d|[2-9]\d\d)\s*\)/u, "`.toFixed()` digits must be between `0` and `100` (throws `RangeError`)."),
	defPass24Rule("no-number-toprecision-zero", "error-hygiene", /\.toPrecision\s*\(\s*0\s*\)/u, "`.toPrecision(0)` throws `RangeError` (precision must be `1..100`)."),
	defPass24Rule("no-number-toexponential-negative", "error-hygiene", /\.toExponential\s*\(\s*-\d+\s*\)/u, "`.toExponential(-n)` throws `RangeError` for negative fraction digits."),
	defPass24Rule("no-math-hypot-single-arg", "v8-perf", /\bMath\.hypot\s*\(\s*[^,\n)]+\s*\)/u, "Use `Math.abs(x)` instead of single-argument `Math.hypot(x)`."),
	defPass24Rule("no-math-clz32-zero-literal", "v8-perf", /\bMath\.clz32\s*\(\s*0\s*\)/u, "`Math.clz32(0)` is always constant `32`.", "code", true),
	defPass24Rule("no-math-fround-double-call", "v8-perf", /\bMath\.fround\s*\(\s*Math\.fround\s*\(/u, "Remove redundant nested `Math.fround(Math.fround(x))` call.", "code", true),
	defPass24Rule("no-math-trig-exp-zero-literal", "v8-perf", /\bMath\.(?:exp|sin|tan|asin|atan|sinh|tanh)\s*\(\s*0\s*\)/u, "Avoid constant `Math.exp(0)` (`1`) or `Math.sin(0)`/`tan(0)` (`0`) calls on literal `0`."),
	defPass24Rule("no-date-parse-empty-string", "error-hygiene", /\bDate\.parse\s*\(\s*['"]['"]\s*\)|\bnew\s+Date\s*\(\s*['"]['"]\s*\)/u, "`Date.parse('')` and `new Date('')` always produce `NaN` / Invalid Date.", "code-with-strings")
];
const PASS24_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-array-join-empty-literal": "Replaces `[].join(...)` with constant `''`",
	"no-array-includes-empty-literal": "Replaces `[].includes(...)` with constant `false`",
	"no-array-indexof-empty-literal": "Replaces `[].indexOf(...)` with constant `-1`",
	"no-array-at-empty-literal": "Replaces `[].at(...)` with constant `undefined`",
	"no-object-assign-same-target-source": "Removes no-op `Object.assign(x, x)` self-copy calls",
	"no-object-is-same-ident": "Catches tautological `Object.is(x, x)` self-comparisons",
	"no-object-getownpropertynames-empty": "Eliminates trivial `Object.getOwnPropertyNames({})` allocations",
	"no-map-lookup-after-empty-ctor": "Catches dead lookups on freshly constructed empty `new Map()` instances",
	"no-set-lookup-after-empty-ctor": "Catches dead lookups on freshly constructed empty `new Set()` instances",
	"no-string-case-trim-on-empty-literal": "Removes no-op case/trim calls on empty `''` string literals",
	"no-string-slice-empty-literal": "Removes no-op `.slice(...)` calls on empty `''` string literals",
	"no-string-split-empty-literal-receiver": "Removes redundant `.split(...)` calls on constant empty `''` literals",
	"no-number-tofixed-gt-100": "Prevents runtime `RangeError` from `.toFixed(>100)` calls",
	"no-number-toprecision-zero": "Prevents runtime `RangeError` from `.toPrecision(0)` calls",
	"no-number-toexponential-negative": "Prevents runtime `RangeError` from negative `.toExponential(-n)` calls",
	"no-math-hypot-single-arg": "Uses faster `Math.abs(x)` over single-arg `Math.hypot(x)`",
	"no-math-clz32-zero-literal": "Replaces constant `Math.clz32(0)` with literal `32`",
	"no-math-fround-double-call": "Removes redundant nested `Math.fround(Math.fround(x))` calls",
	"no-math-trig-exp-zero-literal": "Removes constant `Math.exp(0)` / `Math.sin(0)` calls on literal `0`",
	"no-date-parse-empty-string": "Prevents Invalid Date / `NaN` from `Date.parse('')` and `new Date('')`"
});

function defPass25Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS25_SOURCE_INVARIANT_RULES = [
	defPass25Rule("no-ts-awaited-of-awaited", "type-safety", /\bAwaited<\s*Awaited</u, "Remove redundant nested `Awaited<Awaited<T>>`; `Awaited<T>` already unwraps recursively.", "code", true),
	defPass25Rule("no-ts-uppercase-of-uppercase", "type-safety", /\bUppercase<\s*Uppercase</u, "Remove redundant nested `Uppercase<Uppercase<S>>`; use `Uppercase<S>`.", "code", true),
	defPass25Rule("no-ts-lowercase-of-lowercase", "type-safety", /\bLowercase<\s*Lowercase</u, "Remove redundant nested `Lowercase<Lowercase<S>>`; use `Lowercase<S>`.", "code", true),
	defPass25Rule("no-ts-readonlyarray-of-never", "type-safety", /\bReadonlyArray<\s*never\s*>/u, "Use `readonly []` instead of `ReadonlyArray<never>` for an empty readonly tuple."),
	defPass25Rule("no-ts-return-type-never-arg", "type-safety", /\bReturnType<\s*never\s*>/u, "`ReturnType<never>` collapses to `any` in TypeScript; specify a concrete function type."),
	defPass25Rule("no-ts-parameters-never-arg", "type-safety", /\bParameters<\s*never\s*>/u, "`Parameters<never>` collapses to `never`; specify a concrete function type."),
	defPass25Rule("no-ts-readonly-primitive-alias", "type-safety", /\bReadonly<\s*(?:string|number|boolean|null|undefined|void|symbol|bigint)\s*>/u, "Primitives are already immutable; remove no-op `Readonly<primitive>`.", "code", true),
	defPass25Rule("no-ts-partial-primitive-alias", "type-safety", /\bPartial<\s*(?:string|number|boolean|null|undefined|void|symbol|bigint)\s*>/u, "Remove no-op `Partial<primitive>` wrapper around a primitive type.", "code", true),
	defPass25Rule("no-ts-required-primitive-alias", "type-safety", /\bRequired<\s*(?:string|number|boolean|null|undefined|void|symbol|bigint)\s*>/u, "Remove no-op `Required<primitive>` wrapper around a primitive type.", "code", true),
	defPass25Rule("no-ts-nonnullable-null-only", "type-safety", /\bNonNullable<\s*(?:null|undefined)\s*>/u, "`NonNullable<null>` and `NonNullable<undefined>` always evaluate to `never`.", "code", true),
	defPass25Rule("no-ts-any-intersection", "type-safety", /\bany\s*&\s*[A-Za-z_$]|\b[A-Za-z_$][\w$]*\s*&\s*any\b/u, "Intersection with `any` erases the other type to `any`."),
	defPass25Rule("no-ts-unknown-intersection", "type-safety", /\bunknown\s*&\s*[A-Za-z_$]|\b[A-Za-z_$][\w$]*\s*&\s*unknown\b/u, "`T & unknown` simplifies directly to `T`."),
	defPass25Rule("no-ts-never-union-redundant", "type-safety", /\bnever\s*\|\s*(?:string|number|boolean)\b|\b(?:string|number|boolean)\s*\|\s*never\b/u, "`never` is the identity element of union types (`T | never` is simply `T`).", "code", true),
	defPass25Rule("no-ts-asserts-any", "type-safety", /\basserts\s+[A-Za-z_$][\w$]*\s+is\s+any\b/u, "Do not write `asserts x is any`; narrow to a concrete structural type."),
	defPass25Rule("no-bitwise-or-and-same-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)\s*[|&]\s*\1(?![.\w$(|&])/u, "`x | x` and `x & x` with identical operands are redundant no-ops."),
	defPass25Rule("no-bitwise-xor-same-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)\s*\^\s*\1(?![.\w$(])/u, "`x ^ x` always evaluates to `0`."),
	defPass25Rule("no-subtract-same-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)\s*-\s*\1(?![.\w$(-])/u, "`x - x` always evaluates to `0` (or `NaN` for `NaN`/`Infinity`)."),
	defPass25Rule("no-divide-same-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)\s*\/\s*\1(?![.\w$(/])/u, "`x / x` always evaluates to `1` (or `NaN` for `0`)."),
	defPass25Rule("no-multiply-by-zero-literal", "error-hygiene", /(?<![\w$*])\*\s*0(?![.\dxbo])/u, "Multiplying by literal `0` always evaluates to `0` (or `NaN`)."),
	defPass25Rule("no-add-subtract-zero-literal", "v8-perf", /(?<![.\w$])[A-Za-z_$][\w$]*\s*[+-]\s*0(?![.\dxbo])/u, "Remove no-op `+ 0` / `- 0` arithmetic on identifiers (use `Number(x)` if coercing).")
];
const PASS25_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-ts-awaited-of-awaited": "Simplifies redundant nested `Awaited<Awaited<T>>` types",
	"no-ts-uppercase-of-uppercase": "Simplifies redundant nested `Uppercase<Uppercase<S>>` types",
	"no-ts-lowercase-of-lowercase": "Simplifies redundant nested `Lowercase<Lowercase<S>>` types",
	"no-ts-readonlyarray-of-never": "Uses concise `readonly []` over `ReadonlyArray<never>`",
	"no-ts-return-type-never-arg": "Prevents silent `any` collapse from `ReturnType<never>`",
	"no-ts-parameters-never-arg": "Catches impossible `Parameters<never>` utility types",
	"no-ts-readonly-primitive-alias": "Removes no-op `Readonly<primitive>` type wrappers",
	"no-ts-partial-primitive-alias": "Removes no-op `Partial<primitive>` type wrappers",
	"no-ts-required-primitive-alias": "Removes no-op `Required<primitive>` type wrappers",
	"no-ts-nonnullable-null-only": "Simplifies `NonNullable<null>` / `NonNullable<undefined>` to `never`",
	"no-ts-any-intersection": "Prevents `T & any` intersections from erasing type safety",
	"no-ts-unknown-intersection": "Removes redundant `T & unknown` intersection members",
	"no-ts-never-union-redundant": "Removes redundant `never` members from primitive union types",
	"no-ts-asserts-any": "Blocks `asserts x is any` type-narrowing bypasses",
	"no-bitwise-or-and-same-ident": "Catches redundant `x | x` and `x & x` bitwise self-operations",
	"no-bitwise-xor-same-ident": "Catches constant-zero `x ^ x` bitwise XOR operations",
	"no-subtract-same-ident": "Catches accidental `x - x` self-subtraction typos",
	"no-divide-same-ident": "Catches accidental `x / x` self-division typos",
	"no-multiply-by-zero-literal": "Catches dead `* 0` constant-zero multiplications",
	"no-add-subtract-zero-literal": "Removes no-op `+ 0` / `- 0` arithmetic expressions"
});

function defPass26Rule(id, category, pattern, message, target = "code") {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: target === "comments",
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS26_SOURCE_INVARIANT_RULES = [
	defPass26Rule("no-async-generator-empty-body", "v8-perf", /\basync\s+function\*\s+[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{\s*\}/u, "Remove empty `async function*` generator that never yields."),
	defPass26Rule("no-promise-all-map-empty-array", "v8-perf", /\bPromise\.all\s*\(\s*\[\s*\]\.map\s*\(/u, "`Promise.all([].map(...))` always resolves immediately to `[]`."),
	defPass26Rule("no-promise-reject-promise-resolve", "error-hygiene", /\bPromise\.reject\s*\(\s*Promise\.resolve\s*\(/u, "Do not reject a promise with another Promise; reject with an `Error` instance."),
	defPass26Rule("no-new-error-undefined-message", "error-hygiene", /\bnew\s+(?:Type|Range|Syntax|Reference)?Error\s*\(\s*undefined\s*\)/u, "Pass a descriptive string message instead of `new Error(undefined)`."),
	defPass26Rule("no-throw-symbol-call", "error-hygiene", /\bthrow\s+Symbol\s*\(/u, "Do not throw a `Symbol`; throw an `Error` instance to preserve stack traces."),
	defPass26Rule("no-throw-arrow-function", "error-hygiene", /\bthrow\s+\(\s*\)\s*=>/u, "Do not throw a function expression; throw an `Error` instance."),
	defPass26Rule("no-empty-constructor-body", "modern-node", /\bconstructor\s*\(\s*\)\s*\{\s*\}/u, "Remove redundant empty `constructor() {}` declaration."),
	defPass26Rule("no-json-parse-empty-string", "error-hygiene", /\bJSON\.parse\s*\(\s*['"]['"]\s*\)/u, "`JSON.parse('')` always throws `SyntaxError` at runtime.", "code-with-strings"),
	defPass26Rule("no-json-parse-undefined-arg", "error-hygiene", /\bJSON\.parse\s*\(\s*undefined\s*\)/u, "`JSON.parse(undefined)` always throws `SyntaxError` at runtime."),
	defPass26Rule("no-json-stringify-empty-replacer-array", "error-hygiene", /\bJSON\.stringify\s*\([^,\n]+,\s*\[\s*\]\s*[,)]/u, "`JSON.stringify(obj, [])` with an empty allowlist array strips every property and returns `{}`."),
	defPass26Rule("no-import-empty-specifier", "esm", /\bfrom\s+['"]['"]/u, "Empty module specifier `from ''` always fails ESM resolution.", "code-with-strings"),
	defPass26Rule("no-dynamic-import-empty-string", "esm", /\bimport\s*\(\s*['"]['"]\s*\)/u, "Dynamic `import('')` always rejects with `ERR_MODULE_NOT_FOUND`.", "code-with-strings"),
	defPass26Rule("no-export-star-from-self-dot", "esm", /\bexport\s+\*\s+from\s+['"]\.\/?['"]/u, "Avoid circular `export * from '.'` self-re-export barrels.", "code-with-strings"),
	defPass26Rule("no-test-only-in-source", "tooling", /\b(?:test|it|describe)\.only\s*\(/u, "Remove `.only()` focused test calls from committed source."),
	defPass26Rule("no-test-skip-in-source", "tooling", /\b(?:test|it|describe)\.skip\s*\(/u, "Remove `.skip()` disabled test calls from committed source."),
	defPass26Rule("no-console-warn-error-empty-call", "tooling", /\bconsole\.warn\s*\(\s*\)|\bconsole\.error\s*\(\s*\)/u, "Pass a diagnostic message to `console.warn`/`console.error` instead of calling them with no arguments."),
	defPass26Rule("no-oxlint-disable-without-rule", "tooling", /\/\/\s*oxlint-disable(?:-next-line)?[ \t]*$/mu, "Specify an explicit rule name and brief reason on `oxlint-disable-next-line` comments.", "comments"),
	defPass26Rule("no-v8-native-syntax-percent", "v8-perf", /%(?:OptimizeFunctionOnNextCall|NeverOptimizeFunction|HaveSameMap|DebugPrint|CollectGarbage)\s*\(/u, "Do not commit V8 `--allow-natives-syntax` `%...()` intrinsics in production source."),
	defPass26Rule("no-empty-while-block", "error-hygiene", /\bwhile\s*\([^)\n]+\)\s*\{\s*\}/u, "Avoid empty busy-wait `while (...) {}` spin loops."),
	defPass26Rule("no-empty-do-while-loop", "error-hygiene", /\bdo\s*\{\s*\}\s*while\s*\(/u, "Avoid empty busy-wait `do {} while (...)` spin loops.")
];
const PASS26_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-async-generator-empty-body": "Removes dead empty `async function*` generators",
	"no-promise-all-map-empty-array": "Eliminates dead `Promise.all([].map(...))` allocations",
	"no-promise-reject-promise-resolve": "Ensures rejections carry `Error` instances instead of nested Promises",
	"no-new-error-undefined-message": "Ensures constructed `Error` instances carry real diagnostic messages",
	"no-throw-symbol-call": "Preserves stack traces by banning `throw Symbol(...)`",
	"no-throw-arrow-function": "Preserves stack traces by banning `throw () => ...`",
	"no-empty-constructor-body": "Removes redundant empty `constructor() {}` declarations",
	"no-json-parse-empty-string": "Prevents guaranteed `SyntaxError` from `JSON.parse('')`",
	"no-json-parse-undefined-arg": "Prevents guaranteed `SyntaxError` from `JSON.parse(undefined)`",
	"no-json-stringify-empty-replacer-array": "Prevents empty `{}` serialization bugs from `JSON.stringify(obj, [])`",
	"no-import-empty-specifier": "Prevents guaranteed ESM resolution errors from `from ''`",
	"no-dynamic-import-empty-string": "Prevents guaranteed module load failures from `import('')`",
	"no-export-star-from-self-dot": "Blocks circular `export * from '.'` self-barrels",
	"no-test-only-in-source": "Prevents focused `.only()` test hooks from silently skipping suites",
	"no-test-skip-in-source": "Prevents permanently skipped `.skip()` tests in source",
	"no-console-warn-error-empty-call": "Ensures `console.warn`/`console.error` calls always include context",
	"no-oxlint-disable-without-rule": "Requires explicit rule names on `oxlint-disable` directives",
	"no-v8-native-syntax-percent": "Prevents `--allow-natives-syntax` crashers in normal Node runs",
	"no-empty-while-block": "Prevents CPU-burning empty `while (...) {}` spin loops",
	"no-empty-do-while-loop": "Prevents CPU-burning empty `do {} while (...)` spin loops"
});

function defPass27Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS27_SOURCE_INVARIANT_RULES = [
	defPass27Rule("no-new-request-empty-url", "error-hygiene", /\bnew\s+Request\s*\(\s*['"]['"]\s*[,)]/u, "`new Request('')` throws `TypeError` in Node without a valid URL.", "code-with-strings"),
	defPass27Rule("no-new-response-null-body-status", "error-hygiene", /\bnew\s+Response\s*\(\s*['"][^'"\n]+['"]\s*,\s*\{\s*status\s*:\s*(?:204|205|304)\b/u, "`new Response()` with null-body status `204`/`205`/`304` cannot include a body (throws `TypeError`).", "code-with-strings"),
	defPass27Rule("no-new-headers-empty-object", "v8-perf", /\bnew\s+Headers\s*\(\s*\{\s*\}\s*\)/u, "Use `new Headers()` instead of allocating a throwaway `{}` in `new Headers({})`.", "code", true),
	defPass27Rule("no-formdata-empty-key", "error-hygiene", /\bformData\.(?:append|set|get|has|delete)\s*\(\s*['"]['"]\s*[,)]/u, "Pass a non-empty field name to `FormData` methods instead of `''`.", "code-with-strings"),
	defPass27Rule("no-transform-stream-empty-arg", "v8-perf", /\bnew\s+TransformStream\s*\(\s*\{\s*\}\s*\)/u, "Use `new TransformStream()` instead of passing an empty `{}` transformer.", "code", true),
	defPass27Rule("no-url-searchparams-empty-object", "v8-perf", /\bnew\s+URLSearchParams\s*\(\s*\{\s*\}\s*\)/u, "Use `new URLSearchParams()` instead of allocating `{}` in `new URLSearchParams({})`.", "code", true),
	defPass27Rule("no-url-searchparams-empty-string", "v8-perf", /\bnew\s+URLSearchParams\s*\(\s*['"]['"]\s*\)/u, "Use `new URLSearchParams()` instead of passing an empty string `''`.", "code-with-strings", true),
	defPass27Rule("no-abort-controller-abort-undefined", "modern-node", /\.abort\s*\(\s*undefined\s*\)/u, "Call `.abort()` directly instead of passing redundant `undefined`.", "code", true),
	defPass27Rule("no-text-encoder-encodeinto-empty", "v8-perf", /\.encodeInto\s*\(\s*['"]['"]\s*,/u, "Calling `encodeInto('', buf)` always writes 0 bytes and is a no-op.", "code-with-strings"),
	defPass27Rule("no-blob-array-single-empty-string", "v8-perf", /\bnew\s+Blob\s*\(\s*\[\s*['"]['"]\s*\]\s*\)/u, "Use `new Blob()` instead of `new Blob([''])`.", "code-with-strings"),
	defPass27Rule("no-event-emitter-on-empty-event", "error-hygiene", /\.(?:on|once|off|emit|addListener|removeListener)\s*\(\s*['"]['"]\s*[,)]/u, "Pass a non-empty event name to `EventEmitter` methods instead of `''`.", "code-with-strings"),
	defPass27Rule("no-buffer-concat-negative-total-len", "error-hygiene", /\bBuffer\.concat\s*\([^,\n]+,\s*-\d+\s*\)/u, "Negative `totalLength` in `Buffer.concat()` throws `ERR_OUT_OF_RANGE`."),
	defPass27Rule("no-fs-writefile-null-data", "error-hygiene", /\bwriteFile(?:Sync)?\s*\([^,\n]+,\s*(?:null|undefined)\s*[,)]/u, "`writeFile`/`writeFileSync` with `null`/`undefined` data throws `ERR_INVALID_ARG_TYPE`."),
	defPass27Rule("no-fs-appendfile-empty-string", "v8-perf", /\bappendFile(?:Sync)?\s*\([^,\n]+,\s*['"]['"]\s*[,)]/u, "Avoid appending constant empty string `''` via `appendFile`/`appendFileSync`.", "code-with-strings"),
	defPass27Rule("no-fs-mkdtemp-empty-prefix", "error-hygiene", /\bmkdtemp(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "Pass an explicit directory prefix (for example `path.join(os.tmpdir(), \"pulk-\")`) to `mkdtemp`.", "code-with-strings"),
	defPass27Rule("no-fs-readdir-empty-path", "error-hygiene", /\breaddir(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`readdir('')` / `readdirSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass27Rule("no-fs-stat-empty-path", "error-hygiene", /\b(?:stat|lstat|exists|unlink|rmdir)(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "Passing empty string `''` to `fs` path operations always fails or returns false.", "code-with-strings"),
	defPass27Rule("no-path-isabsolute-empty-string", "v8-perf", /\bpath\.(?:posix\.|win32\.)?isAbsolute\s*\(\s*['"]['"]\s*\)/u, "`path.isAbsolute('')` always returns `false`.", "code-with-strings", true),
	defPass27Rule("no-path-format-empty-object", "v8-perf", /\bpath\.(?:posix\.|win32\.)?format\s*\(\s*\{\s*\}\s*\)/u, "`path.format({})` always returns `''`.", "code", true),
	defPass27Rule("no-path-parse-empty-string", "v8-perf", /\bpath\.(?:posix\.|win32\.)?parse\s*\(\s*['"]['"]\s*\)/u, "Avoid calling `path.parse('')` on a constant empty path literal.", "code-with-strings")
];
const PASS27_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-new-request-empty-url": "Prevents runtime `TypeError` from `new Request('')`",
	"no-new-response-null-body-status": "Prevents `TypeError` from attaching a body to `204`/`205`/`304` Responses",
	"no-new-headers-empty-object": "Eliminates throwaway `{}` allocation in `new Headers({})`",
	"no-formdata-empty-key": "Ensures `FormData` operations use non-empty field names",
	"no-transform-stream-empty-arg": "Eliminates throwaway `{}` allocation in `new TransformStream({})`",
	"no-url-searchparams-empty-object": "Eliminates throwaway `{}` allocation in `new URLSearchParams({})`",
	"no-url-searchparams-empty-string": "Simplifies `new URLSearchParams('')` to `new URLSearchParams()`",
	"no-abort-controller-abort-undefined": "Removes redundant `undefined` argument in `.abort(undefined)`",
	"no-text-encoder-encodeinto-empty": "Removes no-op `encodeInto('', buf)` calls",
	"no-blob-array-single-empty-string": "Simplifies `new Blob([''])` to `new Blob()`",
	"no-event-emitter-on-empty-event": "Prevents accidental empty-string event names in `EventEmitter` calls",
	"no-buffer-concat-negative-total-len": "Prevents `ERR_OUT_OF_RANGE` from negative `Buffer.concat` totalLength",
	"no-fs-writefile-null-data": "Prevents `ERR_INVALID_ARG_TYPE` from `writeFile(p, null/undefined)`",
	"no-fs-appendfile-empty-string": "Eliminates no-op `appendFile(p, '')` syscalls",
	"no-fs-mkdtemp-empty-prefix": "Ensures `mkdtemp` uses an explicit temp directory prefix",
	"no-fs-readdir-empty-path": "Prevents guaranteed `ENOENT` from `readdir('')`",
	"no-fs-stat-empty-path": "Prevents guaranteed `ENOENT` from empty-path `fs` calls",
	"no-path-isabsolute-empty-string": "Replaces constant `path.isAbsolute('')` with `false`",
	"no-path-format-empty-object": "Replaces constant `path.format({})` with `''`",
	"no-path-parse-empty-string": "Eliminates trivial `path.parse('')` calls on empty literals"
});

const isNotCodifyRuleFile$2 = (rel) => !rel.startsWith("packages/check/codify/");
function defPass28Rule(id, category, pattern, message, target = "code", allowStringStart = false, fileFilter) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable: false,
		fileFilter
	};
}
const PASS28_SOURCE_INVARIANT_RULES = [
	defPass28Rule("no-hardcoded-stripe-restricted-key", "security", /['"]rk_live_[0-9A-Za-z]{16,}['"]/u, "Do not hardcode Stripe restricted live keys (`rk_live_*`) in committed source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-sendgrid-api-key", "security", /['"]SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{20,}['"]/u, "Do not hardcode SendGrid API keys (`SG.*`) in committed source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-twilio-api-key", "security", /['"]SK[0-9a-f]{32}['"]/u, "Do not hardcode Twilio API keys (`SK*`) in committed source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-mailgun-api-key", "security", /['"]key-[0-9a-f]{32}['"]/u, "Do not hardcode Mailgun API keys (`key-*`) in committed source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-discord-webhook-url", "security", /['"]https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+['"]/u, "Do not hardcode Discord webhook secret URLs in committed source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-slack-webhook-url", "security", /['"]https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+['"]/u, "Do not hardcode Slack incoming webhook URLs in committed source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-github-fine-grained-pat", "security", /['"]github_pat_[A-Za-z0-9_]{30,}['"]/u, "Do not hardcode GitHub fine-grained personal access tokens (`github_pat_*`) in source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-linear-api-key", "security", /['"]lin_api_[A-Za-z0-9]{20,}['"]/u, "Do not hardcode Linear API keys (`lin_api_*`) in committed source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-vercel-token", "security", /['"]vcp_[A-Za-z0-9]{20,}['"]/u, "Do not hardcode Vercel tokens (`vcp_*`) in committed source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-supabase-secret-key", "security", /['"]sb_secret_[A-Za-z0-9_-]{20,}['"]/u, "Do not hardcode Supabase secret keys (`sb_secret_*`) in committed source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-digitalocean-token", "security", /['"]do[por]_v1_[0-9a-f]{64}['"]/u, "Do not hardcode DigitalOcean API tokens (`do[por]_v1_*`) in committed source.", "code-with-strings", true),
	defPass28Rule("no-hardcoded-databricks-token", "security", /['"]dapi[0-9a-f]{32}(?:-\d)?['"]/u, "Do not hardcode Databricks API tokens (`dapi*`) in committed source.", "code-with-strings", true),
	defPass28Rule("no-jwt-alg-none", "security", /\balg(?:orithm)?s?\s*:\s*(?:\[\s*)?['"]none['"]/iu, "Never accept or sign JWTs with `alg: 'none'` (disables signature verification).", "code-with-strings", false, isNotCodifyRuleFile$2),
	defPass28Rule("no-crypto-weak-verify-digest", "security", /\bcreateVerify\s*\(\s*['"](?:md5|sha1|RSA-MD5|RSA-SHA1)['"]\s*\)/iu, "Avoid weak `md5`/`sha1` signature verification digests; use `RSA-SHA256` or stronger.", "code-with-strings"),
	defPass28Rule("no-crypto-random-fill-zero", "error-hygiene", /\brandomFill(?:Sync)?\s*\([^,\n]+,\s*0\s*,\s*0\s*\)/u, "`randomFill(buf, 0, 0)` fills zero bytes and leaves the buffer uninitialized."),
	defPass28Rule("no-crypto-pbkdf2-zero-keylen", "security", /\bpbkdf2(?:Sync)?\s*\([^,\n]+,[^,\n]+,[^,\n]+,\s*0\s*,/u, "`pbkdf2` with `keylen = 0` derives an empty key; derive at least 32 bytes.", "code-with-strings"),
	defPass28Rule("no-csp-unsafe-inline-script", "security", /script-src[^"'\n]*'unsafe-inline'/u, "Avoid `'unsafe-inline'` in CSP `script-src` directives; use nonces or hashes.", "code-with-strings", true, isNotCodifyRuleFile$2),
	defPass28Rule("no-cookie-httponly-false", "security", /\bhttpOnly\s*:\s*false\b/u, "Do not explicitly disable `httpOnly` on cookies (exposes tokens to XSS)."),
	defPass28Rule("no-x-powered-by-header-set", "security", /\.setHeader\s*\(\s*['"]X-Powered-By['"]/iu, "Do not emit `X-Powered-By` headers that fingerprint server internals.", "code-with-strings"),
	defPass28Rule("no-npm-strict-ssl-false", "security", /strict-ssl=false\b|\bnpm_config_strict_ssl\s*=\s*['"]?false\b/u, "Never disable registry TLS verification with `strict-ssl=false`.", "code-with-strings", true, isNotCodifyRuleFile$2)
];
const PASS28_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-hardcoded-stripe-restricted-key": "Blocks hardcoded Stripe restricted live keys from entering source",
	"no-hardcoded-sendgrid-api-key": "Blocks hardcoded SendGrid API keys from entering source",
	"no-hardcoded-twilio-api-key": "Blocks hardcoded Twilio API keys from entering source",
	"no-hardcoded-mailgun-api-key": "Blocks hardcoded Mailgun API keys from entering source",
	"no-hardcoded-discord-webhook-url": "Blocks hardcoded Discord webhook URLs from entering source",
	"no-hardcoded-slack-webhook-url": "Blocks hardcoded Slack webhook URLs from entering source",
	"no-hardcoded-github-fine-grained-pat": "Blocks hardcoded GitHub fine-grained PATs from entering source",
	"no-hardcoded-linear-api-key": "Blocks hardcoded Linear API keys from entering source",
	"no-hardcoded-vercel-token": "Blocks hardcoded Vercel tokens from entering source",
	"no-hardcoded-supabase-secret-key": "Blocks hardcoded Supabase secret keys from entering source",
	"no-hardcoded-digitalocean-token": "Blocks hardcoded DigitalOcean API tokens from entering source",
	"no-hardcoded-databricks-token": "Blocks hardcoded Databricks API tokens from entering source",
	"no-jwt-alg-none": "Prevents JWT signature bypass via `alg: 'none'`",
	"no-crypto-weak-verify-digest": "Enforces SHA-256+ digests in `crypto.createVerify()`",
	"no-crypto-random-fill-zero": "Prevents zero-byte no-op `randomFill(buf, 0, 0)` calls",
	"no-crypto-pbkdf2-zero-keylen": "Prevents zero-length derived keys from `pbkdf2`",
	"no-csp-unsafe-inline-script": "Blocks `'unsafe-inline'` in CSP `script-src` policies",
	"no-cookie-httponly-false": "Prevents explicit `httpOnly: false` cookie XSS exposure",
	"no-x-powered-by-header-set": "Prevents server fingerprinting via `X-Powered-By` headers",
	"no-npm-strict-ssl-false": "Blocks disabling registry TLS verification via `strict-ssl=false`"
});

function defPass29Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS29_SOURCE_INVARIANT_RULES = [
	defPass29Rule("no-array-flatmap-empty-literal", "v8-perf", /\[\s*\]\.flatMap\s*\(/u, "`[].flatMap(...)` always returns `[]`."),
	defPass29Rule("no-array-findindex-empty-literal", "v8-perf", /\[\s*\]\.findIndex\s*\([^)\n]*\)/u, "`[].findIndex(...)` always returns `-1`."),
	defPass29Rule("no-array-findlast-empty-literal", "v8-perf", /\[\s*\]\.findLast\s*\([^)\n]*\)/u, "`[].findLast(...)` always returns `undefined`."),
	defPass29Rule("no-array-findlastindex-empty-literal", "v8-perf", /\[\s*\]\.findLastIndex\s*\([^)\n]*\)/u, "`[].findLastIndex(...)` always returns `-1`."),
	defPass29Rule("no-array-lastindexof-empty-literal", "v8-perf", /\[\s*\]\.lastIndexOf\s*\([^)\n]*\)/u, "`[].lastIndexOf(...)` always returns `-1`.", "code", true),
	defPass29Rule("no-array-tospliced-empty-no-insert", "v8-perf", /\[\s*\]\.toSpliced\s*\(\s*\d+\s*,\s*\d+\s*\)/u, "`[].toSpliced(start, deleteCount)` with no inserted elements always returns `[]`.", "code", true),
	defPass29Rule("no-object-freeze-double-call", "v8-perf", /\bObject\.freeze\s*\(\s*Object\.freeze\s*\(/u, "Remove redundant nested `Object.freeze(Object.freeze(x))` call.", "code", true),
	defPass29Rule("no-object-seal-double-call", "v8-perf", /\bObject\.seal\s*\(\s*Object\.seal\s*\(/u, "Remove redundant nested `Object.seal(Object.seal(x))` call.", "code", true),
	defPass29Rule("no-object-preventextensions-double-call", "v8-perf", /\bObject\.preventExtensions\s*\(\s*Object\.preventExtensions\s*\(/u, "Remove redundant nested `Object.preventExtensions(Object.preventExtensions(x))` call.", "code", true),
	defPass29Rule("no-string-concat-empty-arg", "v8-perf", /\.concat\s*\(\s*['"]['"]\s*\)/u, "Avoid no-op `.concat('')` call.", "code-with-strings"),
	defPass29Rule("no-string-indexof-empty-literal", "error-hygiene", /\.indexOf\s*\(\s*['"]['"]\s*\)/u, "`.indexOf('')` on a string always returns `0`.", "code-with-strings"),
	defPass29Rule("no-string-lastindexof-empty-literal", "error-hygiene", /\.lastIndexOf\s*\(\s*['"]['"]\s*\)/u, "`.lastIndexOf('')` on a string always returns `str.length`.", "code-with-strings"),
	defPass29Rule("no-math-cos-zero-literal", "v8-perf", /\bMath\.cos\s*\(\s*0\s*\)/u, "`Math.cos(0)` is always constant `1`.", "code", true),
	defPass29Rule("no-math-cosh-zero-literal", "v8-perf", /\bMath\.cosh\s*\(\s*0\s*\)/u, "`Math.cosh(0)` is always constant `1`.", "code", true),
	defPass29Rule("no-math-log1p-zero-literal", "v8-perf", /\bMath\.log1p\s*\(\s*0\s*\)/u, "`Math.log1p(0)` is always constant `0`.", "code", true),
	defPass29Rule("no-math-expm1-zero-literal", "v8-perf", /\bMath\.expm1\s*\(\s*0\s*\)/u, "`Math.expm1(0)` is always constant `0`.", "code", true),
	defPass29Rule("no-math-cbrt-zero-or-one", "v8-perf", /\bMath\.cbrt\s*\(\s*(?:0|1)\s*\)/u, "`Math.cbrt(0)` is `0` and `Math.cbrt(1)` is `1`; use the literal directly.", "code", true),
	defPass29Rule("no-math-sqrt-zero-or-one", "v8-perf", /\bMath\.sqrt\s*\(\s*(?:0|1)\s*\)/u, "`Math.sqrt(0)` is `0` and `Math.sqrt(1)` is `1`; use the literal directly.", "code", true),
	defPass29Rule("no-math-log2-log10-one-literal", "v8-perf", /\bMath\.(?:log2|log10)\s*\(\s*1\s*\)/u, "`Math.log2(1)` and `Math.log10(1)` are always constant `0`.", "code", true),
	defPass29Rule("no-number-is-nan-literal", "v8-perf", /\bNumber\.isNaN\s*\(\s*(?:NaN|\d+)\s*\)/u, "Avoid constant `Number.isNaN(NaN)` (`true`) or `Number.isNaN(<digit>)` (`false`) calls.")
];
const PASS29_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-array-flatmap-empty-literal": "Eliminates dead `[].flatMap(...)` allocations",
	"no-array-findindex-empty-literal": "Catches constant `-1` `[].findIndex(...)` calls",
	"no-array-findlast-empty-literal": "Catches constant `undefined` `[].findLast(...)` calls",
	"no-array-findlastindex-empty-literal": "Catches constant `-1` `[].findLastIndex(...)` calls",
	"no-array-lastindexof-empty-literal": "Replaces `[].lastIndexOf(...)` with constant `-1`",
	"no-array-tospliced-empty-no-insert": "Replaces `[].toSpliced(a, b)` with constant `[]`",
	"no-object-freeze-double-call": "Removes redundant nested `Object.freeze(Object.freeze(x))` calls",
	"no-object-seal-double-call": "Removes redundant nested `Object.seal(Object.seal(x))` calls",
	"no-object-preventextensions-double-call": "Removes redundant nested `Object.preventExtensions(...)` calls",
	"no-string-concat-empty-arg": "Removes no-op `.concat('')` calls",
	"no-string-indexof-empty-literal": "Catches tautological `.indexOf('')` calls that always return `0`",
	"no-string-lastindexof-empty-literal": "Catches tautological `.lastIndexOf('')` calls that always return length",
	"no-math-cos-zero-literal": "Replaces constant `Math.cos(0)` with `1`",
	"no-math-cosh-zero-literal": "Replaces constant `Math.cosh(0)` with `1`",
	"no-math-log1p-zero-literal": "Replaces constant `Math.log1p(0)` with `0`",
	"no-math-expm1-zero-literal": "Replaces constant `Math.expm1(0)` with `0`",
	"no-math-cbrt-zero-or-one": "Replaces constant `Math.cbrt(0|1)` with the literal value",
	"no-math-sqrt-zero-or-one": "Replaces constant `Math.sqrt(0|1)` with the literal value",
	"no-math-log2-log10-one-literal": "Replaces constant `Math.log2(1)` / `Math.log10(1)` with `0`",
	"no-number-is-nan-literal": "Eliminates constant `Number.isNaN(NaN)` and `Number.isNaN(<number>)` checks"
});

function defPass30Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS30_SOURCE_INVARIANT_RULES = [
	defPass30Rule("no-ts-capitalize-of-capitalize", "type-safety", /\bCapitalize<\s*Capitalize</u, "Remove redundant nested `Capitalize<Capitalize<S>>`; use `Capitalize<S>`.", "code", true),
	defPass30Rule("no-ts-uncapitalize-of-uncapitalize", "type-safety", /\bUncapitalize<\s*Uncapitalize</u, "Remove redundant nested `Uncapitalize<Uncapitalize<S>>`; use `Uncapitalize<S>`.", "code", true),
	defPass30Rule("no-ts-constructor-parameters-never", "type-safety", /\bConstructorParameters<\s*never\s*>/u, "`ConstructorParameters<never>` collapses to `never`; specify a constructor type."),
	defPass30Rule("no-ts-instance-type-never", "type-safety", /\bInstanceType<\s*never\s*>/u, "`InstanceType<never>` collapses to `any`; specify a concrete constructor type."),
	defPass30Rule("no-ts-this-parameter-type-never", "type-safety", /\bThisParameterType<\s*never\s*>/u, "`ThisParameterType<never>` collapses to `unknown`; specify a concrete function type."),
	defPass30Rule("no-ts-omit-this-parameter-never", "type-safety", /\bOmitThisParameter<\s*never\s*>/u, "`OmitThisParameter<never>` collapses to `never`; specify a concrete function type."),
	defPass30Rule("no-ts-required-never", "type-safety", /\bRequired<\s*never\s*>/u, "`Required<never>` always evaluates to `never`.", "code", true),
	defPass30Rule("no-ts-exclude-never-first", "type-safety", /\bExclude<\s*never\s*,/u, "`Exclude<never, U>` always evaluates to `never`."),
	defPass30Rule("no-ts-extract-never-first", "type-safety", /\bExtract<\s*never\s*,/u, "`Extract<never, U>` always evaluates to `never`."),
	defPass30Rule("no-ts-nonnullable-never", "type-safety", /\bNonNullable<\s*never\s*>/u, "`NonNullable<never>` always evaluates to `never`.", "code", true),
	defPass30Rule("no-ts-awaited-primitive", "type-safety", /\bAwaited<\s*(?:string|number|boolean|null|undefined|void|symbol|bigint)\s*>/u, "Primitives are not Promise-like; remove no-op `Awaited<primitive>`.", "code", true),
	defPass30Rule("no-ts-keyof-any", "type-safety", /\bkeyof\s+any\b/u, "Use explicit `PropertyKey` (`string | number | symbol`) instead of `keyof any`."),
	defPass30Rule("no-ts-keyof-unknown", "type-safety", /\bkeyof\s+unknown\b/u, "`keyof unknown` always evaluates to `never`."),
	defPass30Rule("no-ts-noinfer-never", "type-safety", /\bNoInfer<\s*never\s*>/u, "`NoInfer<never>` always evaluates to `never`."),
	defPass30Rule("no-ts-noinfer-of-noinfer", "type-safety", /\bNoInfer<\s*NoInfer</u, "Remove redundant nested `NoInfer<NoInfer<T>>`; use `NoInfer<T>`.", "code", true),
	defPass30Rule("no-ts-partial-never", "type-safety", /\bPartial<\s*never\s*>/u, "`Partial<never>` always evaluates to `never`.", "code", true),
	defPass30Rule("no-shift-by-zero-literal", "v8-perf", /(?<![.\w$])[A-Za-z_$][\w$]*\s*(?:<<|>>)\s*0(?![.\dxbo])/u, "Avoid obscure `x << 0` / `x >> 0` integer truncation; use `Math.trunc(x)` or explicit bitwise intent."),
	defPass30Rule("no-modulo-by-one-literal", "error-hygiene", /(?<![.\w$])[A-Za-z_$][\w$]*\s*%\s*1(?![.\dxbo])/u, "Avoid `x % 1` (always `0` for integers); use explicit fractional helper if intentional."),
	defPass30Rule("no-multiply-by-one-literal", "v8-perf", /(?<![.\w$*])[A-Za-z_$][\w$]*\s*\*\s*1(?![.\dxbo])/u, "Remove no-op `* 1` identity multiplication (use `Number(x)` if coercing)."),
	defPass30Rule("no-divide-by-one-literal", "v8-perf", /(?<![.\w$/])[A-Za-z_$][\w$]*\s*\/\s*1(?![.\dxbo/])/u, "Remove no-op `/ 1` identity division (use `Number(x)` if coercing).")
];
const PASS30_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-ts-capitalize-of-capitalize": "Simplifies redundant nested `Capitalize<Capitalize<S>>` types",
	"no-ts-uncapitalize-of-uncapitalize": "Simplifies redundant nested `Uncapitalize<Uncapitalize<S>>` types",
	"no-ts-constructor-parameters-never": "Catches impossible `ConstructorParameters<never>` utility types",
	"no-ts-instance-type-never": "Prevents silent `any` collapse from `InstanceType<never>`",
	"no-ts-this-parameter-type-never": "Prevents silent `unknown` collapse from `ThisParameterType<never>`",
	"no-ts-omit-this-parameter-never": "Catches impossible `OmitThisParameter<never>` utility types",
	"no-ts-required-never": "Simplifies `Required<never>` to `never`",
	"no-ts-exclude-never-first": "Catches degenerate `Exclude<never, U>` utility types",
	"no-ts-extract-never-first": "Catches degenerate `Extract<never, U>` utility types",
	"no-ts-nonnullable-never": "Simplifies `NonNullable<never>` to `never`",
	"no-ts-awaited-primitive": "Removes no-op `Awaited<primitive>` type wrappers",
	"no-ts-keyof-any": "Prefers explicit `PropertyKey` over `keyof any`",
	"no-ts-keyof-unknown": "Catches degenerate `keyof unknown` (`never`) expressions",
	"no-ts-noinfer-never": "Catches degenerate `NoInfer<never>` wrappers",
	"no-ts-noinfer-of-noinfer": "Simplifies redundant nested `NoInfer<NoInfer<T>>` types",
	"no-ts-partial-never": "Simplifies `Partial<never>` to `never`",
	"no-shift-by-zero-literal": "Replaces obscure `x << 0` / `x >> 0` shifts with explicit numeric conversion",
	"no-modulo-by-one-literal": "Catches constant-zero `x % 1` integer modulo bugs",
	"no-multiply-by-one-literal": "Removes no-op `* 1` identity multiplications",
	"no-divide-by-one-literal": "Removes no-op `/ 1` identity divisions"
});

function defPass31Rule(id, category, pattern, message, target = "code") {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS31_SOURCE_INVARIANT_RULES = [
	defPass31Rule("no-promise-with-resolvers-unused", "v8-perf", /^[ \t]*Promise\.withResolvers\s*\(\s*\)\s*;?[ \t]*$/mu, "Discarded `Promise.withResolvers()` allocates an unresolved Promise and closures for nothing."),
	defPass31Rule("no-promise-try-empty-call", "error-hygiene", /\bPromise\.try\s*\(\s*\)/u, "`Promise.try()` without a callback function always rejects with `TypeError`."),
	defPass31Rule("no-async-iife-empty-body", "v8-perf", /\(\s*async\s*\(\s*\)\s*=>\s*\{\s*\}\s*\)\s*\(\s*\)/u, "Remove dead empty `(async () => {})()` immediately-invoked async function."),
	defPass31Rule("no-unused-new-set-statement", "v8-perf", /^[ \t]*new\s+Set\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new Set()` allocation statement."),
	defPass31Rule("no-unused-new-map-statement", "v8-perf", /^[ \t]*new\s+Map\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new Map()` allocation statement."),
	defPass31Rule("no-throw-array-literal", "error-hygiene", /\bthrow\s+\[/u, "Do not throw an array literal; throw an `Error` or `AggregateError` instance."),
	defPass31Rule("no-throw-regex-literal", "error-hygiene", /\bthrow\s+\/[^/\n]+\//u, "Do not throw a RegExp literal; throw an `Error` instance.", "source"),
	defPass31Rule("no-error-cause-null-literal", "error-hygiene", /\bnew\s+(?:Type|Range|Syntax|Reference)?Error\s*\([^,\n]+,\s*\{\s*cause\s*:\s*null\s*\}\s*\)/u, "Omit `{ cause: null }` or pass the actual underlying `Error` cause.", "code-with-strings"),
	defPass31Rule("no-error-capture-stack-trace-empty", "error-hygiene", /\bError\.captureStackTrace\s*\(\s*\)/u, "`Error.captureStackTrace()` requires a target object argument (throws `TypeError`)."),
	defPass31Rule("no-json-stringify-zero-space", "v8-perf", /\bJSON\.stringify\s*\([^,\n]+,[^,\n]+,\s*0\s*\)/u, "`JSON.stringify(val, replacer, 0)` adds no indentation; omit the `0` space argument."),
	defPass31Rule("no-json-stringify-empty-string-space", "v8-perf", /\bJSON\.stringify\s*\([^,\n]+,[^,\n]+,\s*['"]['"]\s*\)/u, "`JSON.stringify(val, replacer, '')` adds no indentation; omit the empty space argument.", "code-with-strings"),
	defPass31Rule("no-json-stringify-empty-call", "error-hygiene", /\bJSON\.stringify\s*\(\s*\)/u, "`JSON.stringify()` with no arguments always returns `undefined`."),
	defPass31Rule("no-json-parse-empty-call", "error-hygiene", /\bJSON\.parse\s*\(\s*\)/u, "`JSON.parse()` with no arguments always throws `SyntaxError`."),
	defPass31Rule("no-console-info-empty-call", "tooling", /\bconsole\.info\s*\(\s*\)/u, "Pass a diagnostic message to `console.info(...)` instead of calling it with no arguments."),
	defPass31Rule("no-if-false-literal-branch", "error-hygiene", /\bif\s*\(\s*false\s*\)\s*\{/u, "Remove unreachable `if (false) { ... }` dead code branch."),
	defPass31Rule("no-if-true-literal-branch", "error-hygiene", /\bif\s*\(\s*true\s*\)\s*\{/u, "Remove tautological `if (true) { ... }` wrapper."),
	defPass31Rule("no-while-false-literal-loop", "error-hygiene", /\bwhile\s*\(\s*false\s*\)\s*\{/u, "Remove unreachable `while (false) { ... }` dead loop."),
	defPass31Rule("no-for-infinite-empty-block", "error-hygiene", /\bfor\s*\(\s*;\s*;\s*\)\s*\{\s*\}/u, "Avoid CPU-burning infinite empty `for (;;) {}` loop."),
	defPass31Rule("no-for-of-empty-array-literal", "error-hygiene", /\bfor\s*\(\s*(?:const|let)\s+[A-Za-z_$][\w$]*\s+of\s+\[\s*\]\s*\)/u, "Remove dead `for (... of [])` loop over an empty array literal."),
	defPass31Rule("no-export-default-undefined", "esm", /\bexport\s+default\s+undefined\b/u, "Avoid exporting `export default undefined`; export named symbols or remove the empty module.")
];
const PASS31_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-promise-with-resolvers-unused": "Prevents discarded `Promise.withResolvers()` allocations",
	"no-promise-try-empty-call": "Prevents guaranteed `TypeError` rejection from `Promise.try()`",
	"no-async-iife-empty-body": "Removes dead empty `(async () => {})()` async IIFEs",
	"no-unused-new-set-statement": "Removes discarded `new Set()` allocation statements",
	"no-unused-new-map-statement": "Removes discarded `new Map()` allocation statements",
	"no-throw-array-literal": "Preserves stack traces by banning `throw [...]`",
	"no-throw-regex-literal": "Preserves stack traces by banning `throw /.../`",
	"no-error-cause-null-literal": "Avoids meaningless `{ cause: null }` options on `Error` instances",
	"no-error-capture-stack-trace-empty": "Prevents `TypeError` from calling `Error.captureStackTrace()` with no target",
	"no-json-stringify-zero-space": "Removes no-op `0` indentation arguments in `JSON.stringify()`",
	"no-json-stringify-empty-string-space": "Removes no-op `''` indentation arguments in `JSON.stringify()`",
	"no-json-stringify-empty-call": "Prevents constant-undefined `JSON.stringify()` calls",
	"no-json-parse-empty-call": "Prevents guaranteed `SyntaxError` from `JSON.parse()`",
	"no-console-info-empty-call": "Ensures `console.info()` calls always carry diagnostic context",
	"no-if-false-literal-branch": "Eliminates dead `if (false)` branches",
	"no-if-true-literal-branch": "Eliminates redundant `if (true)` branch wrappers",
	"no-while-false-literal-loop": "Eliminates dead `while (false)` loops",
	"no-for-infinite-empty-block": "Prevents CPU-burning empty infinite `for (;;) {}` loops",
	"no-for-of-empty-array-literal": "Eliminates dead `for (... of [])` loops",
	"no-export-default-undefined": "Prevents meaningless `export default undefined` module exports"
});

function defPass32Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS32_SOURCE_INVARIANT_RULES = [
	defPass32Rule("no-url-canparse-empty-string", "v8-perf", /\bURL\.canParse\s*\(\s*['"]['"]\s*\)/u, "`URL.canParse('')` always returns `false`.", "code-with-strings", true),
	defPass32Rule("no-url-pattern-empty-string", "error-hygiene", /\bnew\s+URLPattern\s*\(\s*['"]['"]\s*\)/u, "`new URLPattern('')` throws `TypeError` without a valid pattern or base URL.", "code-with-strings"),
	defPass32Rule("no-response-redirect-empty-url", "error-hygiene", /\bResponse\.redirect\s*\(\s*['"]['"]\s*[,)]/u, "`Response.redirect('')` throws `TypeError` on an empty URL.", "code-with-strings"),
	defPass32Rule("no-response-json-undefined-arg", "error-hygiene", /\bResponse\.json\s*\(\s*undefined\s*[,)]/u, "`Response.json(undefined)` throws `TypeError` (`undefined` is not valid JSON)."),
	defPass32Rule("no-new-file-empty-name", "error-hygiene", /\bnew\s+File\s*\([^,\n]+,\s*['"]['"]\s*[,)]/u, "Pass a non-empty filename to `new File(parts, name)` instead of `''`.", "code-with-strings"),
	defPass32Rule("no-new-message-event-empty-type", "error-hygiene", /\bnew\s+MessageEvent\s*\(\s*['"]['"]\s*[,)]/u, "Pass a non-empty event type to `new MessageEvent()` instead of `''`.", "code-with-strings"),
	defPass32Rule("no-buffer-from-empty-array", "v8-perf", /\bBuffer\.from\s*\(\s*\[\s*\]\s*\)/u, "Use `Buffer.alloc(0)` instead of allocating a throwaway `[]` in `Buffer.from([])`.", "code", true),
	defPass32Rule("no-buffer-bytelength-empty-string", "v8-perf", /\bBuffer\.byteLength\s*\(\s*['"]['"]\s*(?:,[^)\n]*)?\)/u, "`Buffer.byteLength('')` always returns `0`.", "code-with-strings", true),
	defPass32Rule("no-buffer-isencoding-empty-string", "v8-perf", /\bBuffer\.isEncoding\s*\(\s*['"]['"]\s*\)/u, "`Buffer.isEncoding('')` always returns `false`.", "code-with-strings", true),
	defPass32Rule("no-fs-access-empty-path", "error-hygiene", /\baccess(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`access('')` / `accessSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass32Rule("no-fs-realpath-empty-path", "error-hygiene", /\brealpath(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`realpath('')` / `realpathSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass32Rule("no-fs-readlink-empty-path", "error-hygiene", /\breadlink(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`readlink('')` / `readlinkSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass32Rule("no-fs-mkdir-empty-path", "error-hygiene", /\bmkdir(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`mkdir('')` / `mkdirSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass32Rule("no-fs-rm-empty-path", "error-hygiene", /\brm(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`rm('')` / `rmSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass32Rule("no-fs-chmod-empty-path", "error-hygiene", /\bchmod(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`chmod('')` / `chmodSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass32Rule("no-fs-readfile-empty-path", "error-hygiene", /\breadFile(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`readFile('')` / `readFileSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass32Rule("no-fs-writefile-empty-path", "error-hygiene", /\bwriteFile(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`writeFile('')` / `writeFileSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass32Rule("no-dns-lookup-empty-host", "error-hygiene", /\bdns\.lookup\s*\(\s*['"]['"]\s*[,)]/u, "Pass a valid hostname to `dns.lookup()` instead of `''`.", "code-with-strings"),
	defPass32Rule("no-net-isip-empty-string", "v8-perf", /\bnet\.isIP(?:v4|v6)?\s*\(\s*['"]['"]\s*\)/u, "`net.isIP('')` always returns `0` / `false`.", "code-with-strings"),
	defPass32Rule("no-import-meta-resolve-empty", "esm", /\bimport\.meta\.resolve\s*\(\s*['"]['"]\s*\)/u, "`import.meta.resolve('')` always throws `ERR_MODULE_NOT_FOUND`.", "code-with-strings")
];
const PASS32_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-url-canparse-empty-string": "Replaces constant `URL.canParse('')` with `false`",
	"no-url-pattern-empty-string": "Prevents runtime `TypeError` from `new URLPattern('')`",
	"no-response-redirect-empty-url": "Prevents runtime `TypeError` from `Response.redirect('')`",
	"no-response-json-undefined-arg": "Prevents runtime `TypeError` from `Response.json(undefined)`",
	"no-new-file-empty-name": "Ensures `new File()` instances declare a non-empty filename",
	"no-new-message-event-empty-type": "Ensures `new MessageEvent()` instances declare a non-empty type",
	"no-buffer-from-empty-array": "Eliminates throwaway `[]` allocation in `Buffer.from([])`",
	"no-buffer-bytelength-empty-string": "Replaces constant `Buffer.byteLength('')` with `0`",
	"no-buffer-isencoding-empty-string": "Replaces constant `Buffer.isEncoding('')` with `false`",
	"no-fs-access-empty-path": "Prevents guaranteed `ENOENT` from `access('')`",
	"no-fs-realpath-empty-path": "Prevents guaranteed `ENOENT` from `realpath('')`",
	"no-fs-readlink-empty-path": "Prevents guaranteed `ENOENT` from `readlink('')`",
	"no-fs-mkdir-empty-path": "Prevents guaranteed `ENOENT` from `mkdir('')`",
	"no-fs-rm-empty-path": "Prevents guaranteed `ENOENT` from `rm('')`",
	"no-fs-chmod-empty-path": "Prevents guaranteed `ENOENT` from `chmod('')`",
	"no-fs-readfile-empty-path": "Prevents guaranteed `ENOENT` from `readFile('')`",
	"no-fs-writefile-empty-path": "Prevents guaranteed `ENOENT` from `writeFile('')`",
	"no-dns-lookup-empty-host": "Prevents invalid empty-hostname calls to `dns.lookup('')`",
	"no-net-isip-empty-string": "Eliminates trivial `net.isIP('')` calls on empty literals",
	"no-import-meta-resolve-empty": "Prevents guaranteed resolution errors from `import.meta.resolve('')`"
});

const isNotCodifyRuleFile$1 = (rel) => !rel.startsWith("packages/check/codify/");
function defPass33Rule(id, category, pattern, message, target = "code", allowStringStart = false, fileFilter) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable: false,
		fileFilter
	};
}
const PASS33_SOURCE_INVARIANT_RULES = [
	defPass33Rule("no-hardcoded-stripe-webhook-secret", "security", /['"]whsec_[A-Za-z0-9]{24,}['"]/u, "Do not hardcode Stripe webhook signing secrets (`whsec_*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-shopify-access-token", "security", /['"]shp(?:at|ca|pa|ss)_[0-9a-f]{32}['"]/u, "Do not hardcode Shopify access tokens (`shp*_`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-docker-pat", "security", /['"]dckr_pat_[A-Za-z0-9_-]{24,}['"]/u, "Do not hardcode Docker Hub personal access tokens (`dckr_pat_*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-vault-service-token", "security", /['"]hv[sb]\.[A-Za-z0-9_-]{20,}['"]/u, "Do not hardcode HashiCorp Vault tokens (`hvs.*`/`hvb.*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-planetscale-token", "security", /['"]pscale_(?:tkn|pw)_[A-Za-z0-9_-]{24,}['"]/u, "Do not hardcode PlanetScale tokens/passwords (`pscale_*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-sentry-auth-token", "security", /['"]sntry[su]_[A-Za-z0-9_=-]{24,}['"]/u, "Do not hardcode Sentry auth tokens (`sntrys_*`/`sntryu_*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-grafana-service-token", "security", /['"]glsa_[A-Za-z0-9_]{24,}['"]/u, "Do not hardcode Grafana service account tokens (`glsa_*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-posthog-personal-key", "security", /['"]phx_[A-Za-z0-9]{24,}['"]/u, "Do not hardcode PostHog personal API keys (`phx_*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-resend-api-key", "security", /['"]re_[A-Za-z0-9_]{24,}['"]/u, "Do not hardcode Resend API keys (`re_*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-rubygems-api-key", "security", /['"]rubygems_[0-9a-f]{40,}['"]/u, "Do not hardcode RubyGems API keys (`rubygems_*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-google-oauth-token", "security", /['"]ya29\.[A-Za-z0-9_-]{30,}['"]/u, "Do not hardcode Google OAuth2 access tokens (`ya29.*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-slack-app-token", "security", /['"]xapp-\d-[A-Z0-9]+-\d+-[0-9a-f]{32,}['"]/u, "Do not hardcode Slack app-level tokens (`xapp-*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-age-secret-key", "security", /['"]AGE-SECRET-KEY-1[0-9A-Z]{40,}['"]/u, "Do not hardcode `age` private encryption keys (`AGE-SECRET-KEY-1*`) in source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-cloudflare-r2-token", "security", /['"]cfut_[A-Za-z0-9_-]{24,}['"]/u, "Do not hardcode Cloudflare API tokens (`cfut_*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-hardcoded-pulumi-token", "security", /['"]pul-[0-9a-f]{40}['"]/u, "Do not hardcode Pulumi access tokens (`pul-*`) in committed source.", "code-with-strings", true),
	defPass33Rule("no-webcrypto-weak-sha1-digest", "security", /\.subtle\.digest\s*\(\s*['"]SHA-1['"]/iu, "Avoid weak `SHA-1` in `crypto.subtle.digest()`; use `SHA-256` or `SHA-512`.", "code-with-strings"),
	defPass33Rule("no-x-frame-options-allowall", "security", /['"]X-Frame-Options['"]\s*[,:]\s*['"]ALLOWALL['"]/iu, "Avoid `X-Frame-Options: ALLOWALL` (exposes pages to clickjacking); use `DENY` or `SAMEORIGIN`.", "code-with-strings", true),
	defPass33Rule("no-referrer-policy-unsafe-url", "security", /['"]Referrer-Policy['"]\s*[,:]\s*['"]unsafe-url['"]/iu, "Avoid `Referrer-Policy: unsafe-url` (leaks full URLs across origins); use `strict-origin-when-cross-origin`.", "code-with-strings", true),
	defPass33Rule("no-git-credential-plaintext-store", "security", /credential\.helper\s+store\b/u, "Avoid `credential.helper store` (writes Git credentials in plaintext to disk).", "code-with-strings", true, isNotCodifyRuleFile$1),
	defPass33Rule("no-chmod-world-writable-666", "security", /\b0o?666\b/u, "Avoid world-writable file permission `0o666`; use `0o600` or `0o644`.")
];
const PASS33_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-hardcoded-stripe-webhook-secret": "Blocks hardcoded Stripe webhook signing secrets from entering source",
	"no-hardcoded-shopify-access-token": "Blocks hardcoded Shopify access tokens from entering source",
	"no-hardcoded-docker-pat": "Blocks hardcoded Docker Hub PATs from entering source",
	"no-hardcoded-vault-service-token": "Blocks hardcoded HashiCorp Vault tokens from entering source",
	"no-hardcoded-planetscale-token": "Blocks hardcoded PlanetScale tokens from entering source",
	"no-hardcoded-sentry-auth-token": "Blocks hardcoded Sentry auth tokens from entering source",
	"no-hardcoded-grafana-service-token": "Blocks hardcoded Grafana service tokens from entering source",
	"no-hardcoded-posthog-personal-key": "Blocks hardcoded PostHog personal keys from entering source",
	"no-hardcoded-resend-api-key": "Blocks hardcoded Resend API keys from entering source",
	"no-hardcoded-rubygems-api-key": "Blocks hardcoded RubyGems API keys from entering source",
	"no-hardcoded-google-oauth-token": "Blocks hardcoded Google OAuth2 tokens from entering source",
	"no-hardcoded-slack-app-token": "Blocks hardcoded Slack app-level tokens from entering source",
	"no-hardcoded-age-secret-key": "Blocks hardcoded `age` private keys from entering source",
	"no-hardcoded-cloudflare-r2-token": "Blocks hardcoded Cloudflare API tokens from entering source",
	"no-hardcoded-pulumi-token": "Blocks hardcoded Pulumi access tokens from entering source",
	"no-webcrypto-weak-sha1-digest": "Enforces SHA-256+ in `crypto.subtle.digest()` calls",
	"no-x-frame-options-allowall": "Prevents clickjacking via `X-Frame-Options: ALLOWALL`",
	"no-referrer-policy-unsafe-url": "Prevents cross-origin URL leakage via `Referrer-Policy: unsafe-url`",
	"no-git-credential-plaintext-store": "Prevents plaintext Git credential storage via `credential.helper store`",
	"no-chmod-world-writable-666": "Prevents world-writable `0o666` file permissions"
});

function defPass34Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS34_SOURCE_INVARIANT_RULES = [
	defPass34Rule("no-array-of-empty-call", "v8-perf", /\bArray\.of\s*\(\s*\)/u, "Use `[]` instead of `Array.of()`.", "code", true),
	defPass34Rule("no-array-from-empty-string", "v8-perf", /\bArray\.from\s*\(\s*['"]['"]\s*\)/u, "Use `[]` instead of `Array.from('')`.", "code-with-strings", true),
	defPass34Rule("no-typed-array-of-empty", "v8-perf", /\b(?:Uint8|Int32|Float64)Array\.of\s*\(\s*\)/u, "Use `new Uint8Array(0)` / `new Int32Array(0)` / `new Float64Array(0)` instead of `.of()`.", "code", true),
	defPass34Rule("no-new-set-size-empty", "v8-perf", /\bnew\s+Set\s*\(\s*\)\.size\b/u, "`new Set().size` is always constant `0`.", "code", true),
	defPass34Rule("no-new-map-size-empty", "v8-perf", /\bnew\s+Map\s*\(\s*\)\.size\b/u, "`new Map().size` is always constant `0`.", "code", true),
	defPass34Rule("no-object-hasown-empty-literal", "v8-perf", /\bObject\.hasOwn\s*\(\s*\{\s*\}\s*,/u, "`Object.hasOwn({}, key)` always returns `false`."),
	defPass34Rule("no-math-acos-one-literal", "v8-perf", /\bMath\.acos\s*\(\s*1\s*\)/u, "`Math.acos(1)` is always constant `0`.", "code", true),
	defPass34Rule("no-math-acosh-one-literal", "v8-perf", /\bMath\.acosh\s*\(\s*1\s*\)/u, "`Math.acosh(1)` is always constant `0`.", "code", true),
	defPass34Rule("no-math-atan2-zero-one", "v8-perf", /\bMath\.atan2\s*\(\s*0\s*,\s*1\s*\)/u, "`Math.atan2(0, 1)` is always constant `0`.", "code", true),
	defPass34Rule("no-math-imul-zero-arg", "v8-perf", /\bMath\.imul\s*\(\s*(?:0\s*,[^)\n]+|[^,\n]+,\s*0\s*)\)/u, "`Math.imul(x, 0)` and `Math.imul(0, x)` always return `0`."),
	defPass34Rule("no-math-log-one-literal", "v8-perf", /\bMath\.log\s*\(\s*1\s*\)/u, "`Math.log(1)` is always constant `0`.", "code", true),
	defPass34Rule("no-math-asinh-zero-literal", "v8-perf", /\bMath\.asinh\s*\(\s*0\s*\)/u, "`Math.asinh(0)` is always constant `0`.", "code", true),
	defPass34Rule("no-math-atanh-zero-literal", "v8-perf", /\bMath\.atanh\s*\(\s*0\s*\)/u, "`Math.atanh(0)` is always constant `0`.", "code", true),
	defPass34Rule("no-math-acos-asin-out-of-range", "error-hygiene", /\bMath\.a(?:cos|sin)\s*\(\s*(?:[2-9]\d*|-[2-9]\d*)\s*\)/u, "`Math.acos`/`Math.asin` outside `[-1, 1]` always returns `NaN`."),
	defPass34Rule("no-math-min-single-arg", "v8-perf", /\bMath\.min\s*\(\s*(?!\.\.\.)[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\)/u, "Single-argument `Math.min(x)` is a redundant call; use `x` directly."),
	defPass34Rule("no-math-max-single-arg", "v8-perf", /\bMath\.max\s*\(\s*(?!\.\.\.)[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\)/u, "Single-argument `Math.max(x)` is a redundant call; use `x` directly."),
	defPass34Rule("no-number-isfinite-literal", "v8-perf", /\bNumber\.isFinite\s*\(\s*(?:Infinity|-Infinity|NaN|\d+)\s*\)/u, "Avoid constant `Number.isFinite()` checks on literal numbers, `NaN`, or `Infinity`."),
	defPass34Rule("no-bigint-of-bigint-literal", "v8-perf", /\bBigInt\s*\(\s*\d+n\s*\)/u, "Remove redundant `BigInt(0n)` wrapper around a BigInt literal.", "code", true),
	defPass34Rule("no-string-repeat-empty-receiver", "v8-perf", /['"]['"]\.repeat\s*\(/u, "`''.repeat(n)` always returns `''`.", "code-with-strings", false, true),
	defPass34Rule("no-string-pad-empty-fill", "v8-perf", /\.(?:padStart|padEnd)\s*\([^,\n]+,\s*['"]['"]\s*\)/u, "Passing empty fillString `''` to `.padStart()`/`.padEnd()` is always a no-op.", "code-with-strings")
];
const PASS34_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-array-of-empty-call": "Replaces `Array.of()` with literal `[]`",
	"no-array-from-empty-string": "Replaces `Array.from('')` with literal `[]`",
	"no-typed-array-of-empty": "Uses direct `new TypedArray(0)` instead of `TypedArray.of()`",
	"no-new-set-size-empty": "Replaces constant `new Set().size` with `0`",
	"no-new-map-size-empty": "Replaces constant `new Map().size` with `0`",
	"no-object-hasown-empty-literal": "Catches constant-false `Object.hasOwn({}, k)` calls",
	"no-math-acos-one-literal": "Replaces constant `Math.acos(1)` with `0`",
	"no-math-acosh-one-literal": "Replaces constant `Math.acosh(1)` with `0`",
	"no-math-atan2-zero-one": "Replaces constant `Math.atan2(0, 1)` with `0`",
	"no-math-imul-zero-arg": "Catches constant-zero `Math.imul(x, 0)` calls",
	"no-math-log-one-literal": "Replaces constant `Math.log(1)` with `0`",
	"no-math-asinh-zero-literal": "Replaces constant `Math.asinh(0)` with `0`",
	"no-math-atanh-zero-literal": "Replaces constant `Math.atanh(0)` with `0`",
	"no-math-acos-asin-out-of-range": "Catches guaranteed-NaN `Math.acos`/`Math.asin` out-of-range literals",
	"no-math-min-single-arg": "Removes redundant single-argument `Math.min(x)` calls",
	"no-math-max-single-arg": "Removes redundant single-argument `Math.max(x)` calls",
	"no-number-isfinite-literal": "Eliminates constant `Number.isFinite()` checks on literals",
	"no-bigint-of-bigint-literal": "Removes redundant `BigInt(0n)` calls on BigInt literals",
	"no-string-repeat-empty-receiver": "Eliminates no-op `''.repeat(n)` calls on empty string literals",
	"no-string-pad-empty-fill": "Removes no-op `.padStart(n, '')` / `.padEnd(n, '')` calls"
});

function defPass35Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS35_SOURCE_INVARIANT_RULES = [
	defPass35Rule("no-ts-readonly-never", "type-safety", /\bReadonly<\s*never\s*>/u, "`Readonly<never>` always evaluates to `never`.", "code", true),
	defPass35Rule("no-ts-uppercase-never", "type-safety", /\bUppercase<\s*never\s*>/u, "`Uppercase<never>` always evaluates to `never`.", "code", true),
	defPass35Rule("no-ts-lowercase-never", "type-safety", /\bLowercase<\s*never\s*>/u, "`Lowercase<never>` always evaluates to `never`.", "code", true),
	defPass35Rule("no-ts-capitalize-never", "type-safety", /\bCapitalize<\s*never\s*>/u, "`Capitalize<never>` always evaluates to `never`.", "code", true),
	defPass35Rule("no-ts-uncapitalize-never", "type-safety", /\bUncapitalize<\s*never\s*>/u, "`Uncapitalize<never>` always evaluates to `never`.", "code", true),
	defPass35Rule("no-ts-awaited-never", "type-safety", /\bAwaited<\s*never\s*>/u, "`Awaited<never>` always evaluates to `never`.", "code", true),
	defPass35Rule("no-ts-pick-never-target", "type-safety", /\bPick<\s*never\s*,/u, "`Pick<never, K>` targets the empty `never` type; specify a concrete object type."),
	defPass35Rule("no-ts-omit-never-target", "type-safety", /\bOmit<\s*never\s*,/u, "`Omit<never, K>` targets the empty `never` type; specify a concrete object type."),
	defPass35Rule("no-ts-extract-never-second", "type-safety", /\bExtract<\s*[^<>,\n]+,\s*never\s*>/u, "`Extract<T, never>` always evaluates to `never`."),
	defPass35Rule("no-ts-exclude-never-second", "type-safety", /\bExclude<\s*[^<>,\n]+,\s*never\s*>/u, "`Exclude<T, never>` is always a no-op (`T`)."),
	defPass35Rule("no-ts-readonly-of-readonlyarray", "type-safety", /\bReadonly<\s*ReadonlyArray</u, "`ReadonlyArray<T>` is already readonly; remove redundant `Readonly<...>` wrapper."),
	defPass35Rule("no-ts-readonlyset-of-never", "type-safety", /\bReadonlySet<\s*never\s*>/u, "Avoid empty `ReadonlySet<never>` type; narrow to a concrete element type."),
	defPass35Rule("no-ts-readonlymap-of-never", "type-safety", /\bReadonlyMap<\s*never\s*,/u, "Avoid uninhabited `ReadonlyMap<never, V>` key type."),
	defPass35Rule("no-ts-partial-unknown", "type-safety", /\bPartial<\s*unknown\s*>/u, "`Partial<unknown>` always evaluates to `unknown`.", "code", true),
	defPass35Rule("no-ts-required-unknown", "type-safety", /\bRequired<\s*unknown\s*>/u, "`Required<unknown>` always evaluates to `unknown`.", "code", true),
	defPass35Rule("no-ts-readonly-unknown", "type-safety", /\bReadonly<\s*unknown\s*>/u, "`Readonly<unknown>` always evaluates to `unknown`.", "code", true),
	defPass35Rule("no-ts-record-unknown-key", "type-safety", /\bRecord<\s*unknown\s*,/u, "`Record<unknown, V>` violates the `PropertyKey` constraint; use `Record<string, V>`."),
	defPass35Rule("no-bitwise-xor-zero-literal", "v8-perf", /(?<![.\w$])[A-Za-z_$][\w$]*\s*\^\s*0(?![.\dxbo])/u, "Avoid obscure `x ^ 0` bitwise no-op; use `Math.trunc(x)` if truncating."),
	defPass35Rule("no-bitwise-and-neg-one-literal", "v8-perf", /(?<![.\w$])[A-Za-z_$][\w$]*\s*&\s*-1(?![.\dxbo])/u, "Avoid obscure `x & -1` bitwise no-op; use `Math.trunc(x)` if truncating."),
	defPass35Rule("no-double-bitwise-not-ident", "modern-node", /~~\s*[A-Za-z_$][\w$]*/u, "Avoid obscure `~~x` double-bitwise truncation (wraps >32-bit values); use `Math.trunc(x)`.")
];
const PASS35_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-ts-readonly-never": "Simplifies `Readonly<never>` to `never`",
	"no-ts-uppercase-never": "Simplifies `Uppercase<never>` to `never`",
	"no-ts-lowercase-never": "Simplifies `Lowercase<never>` to `never`",
	"no-ts-capitalize-never": "Simplifies `Capitalize<never>` to `never`",
	"no-ts-uncapitalize-never": "Simplifies `Uncapitalize<never>` to `never`",
	"no-ts-awaited-never": "Simplifies `Awaited<never>` to `never`",
	"no-ts-pick-never-target": "Catches degenerate `Pick<never, K>` types",
	"no-ts-omit-never-target": "Catches degenerate `Omit<never, K>` types",
	"no-ts-extract-never-second": "Catches constant-never `Extract<T, never>` types",
	"no-ts-exclude-never-second": "Removes no-op `Exclude<T, never>` wrappers",
	"no-ts-readonly-of-readonlyarray": "Removes redundant `Readonly<ReadonlyArray<T>>` wrappers",
	"no-ts-readonlyset-of-never": "Catches uninhabited `ReadonlySet<never>` types",
	"no-ts-readonlymap-of-never": "Catches uninhabited `ReadonlyMap<never, V>` types",
	"no-ts-partial-unknown": "Simplifies `Partial<unknown>` to `unknown`",
	"no-ts-required-unknown": "Simplifies `Required<unknown>` to `unknown`",
	"no-ts-readonly-unknown": "Simplifies `Readonly<unknown>` to `unknown`",
	"no-ts-record-unknown-key": "Catches invalid `Record<unknown, V>` key constraints",
	"no-bitwise-xor-zero-literal": "Replaces obscure `x ^ 0` shifts with explicit `Math.trunc(x)`",
	"no-bitwise-and-neg-one-literal": "Replaces obscure `x & -1` bitwise masks with explicit `Math.trunc(x)`",
	"no-double-bitwise-not-ident": "Prevents 32-bit overflow bugs from `~~x` via `Math.trunc(x)`"
});

function defPass36Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS36_SOURCE_INVARIANT_RULES = [
	defPass36Rule("no-sync-generator-empty-body", "v8-perf", /\bfunction\*\s+[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{\s*\}/u, "Remove empty `function*` generator that never yields."),
	defPass36Rule("no-promise-resolve-promise-reject", "error-hygiene", /\bPromise\.resolve\s*\(\s*Promise\.reject\s*\(/u, "Avoid wrapping `Promise.reject(...)` in `Promise.resolve(...)`; return the rejection directly."),
	defPass36Rule("no-throw-new-non-error-builtin", "error-hygiene", /\bthrow\s+new\s+(?:Date|Map|Set|RegExp|URL|WeakMap|WeakSet)\s*\(/u, "Throw an `Error` instance instead of a non-Error built-in object."),
	defPass36Rule("no-error-iserror-literal", "v8-perf", /\bError\.isError\s*\(\s*(?:null|undefined|\d+|true|false|['"][^'"\n]*['"])\s*\)/u, "`Error.isError()` on a primitive literal always returns `false`.", "code-with-strings"),
	defPass36Rule("no-json-parse-invalid-js-tokens", "error-hygiene", /\bJSON\.parse\s*\(\s*['"](?:undefined|NaN|Infinity)['"]\s*\)/u, "`JSON.parse('undefined'|'NaN'|'Infinity')` always throws `SyntaxError`.", "code-with-strings"),
	defPass36Rule("no-regexp-escape-empty-string", "v8-perf", /\bRegExp\.escape\s*\(\s*['"]['"]\s*\)/u, "`RegExp.escape('')` always returns `''`.", "code-with-strings", true),
	defPass36Rule("no-console-log-undefined-literal", "tooling", /\bconsole\.log\s*\(\s*undefined\s*\)/u, "Avoid logging literal `undefined` via `console.log(undefined)`."),
	defPass36Rule("no-iterator-from-empty-array", "v8-perf", /\bIterator\.from\s*\(\s*\[\s*\]\s*\)/u, "Avoid allocating a dead empty iterator via `Iterator.from([])`."),
	defPass36Rule("no-set-union-empty-set", "v8-perf", /\.(?:union|difference|symmetricDifference)\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/u, "Combining a `Set` with an empty `new Set()` via `.union`/`.difference`/`.symmetricDifference` is a no-op copy."),
	defPass36Rule("no-set-intersection-empty-set", "v8-perf", /\.(?:intersection|isSubsetOf)\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/u, "Intersecting or subset-testing with an empty `new Set()` always yields empty / `size === 0`."),
	defPass36Rule("no-while-true-immediate-break", "error-hygiene", /\bwhile\s*\(\s*true\s*\)\s*\{\s*break\s*;?\s*\}/u, "Remove dead `while (true) { break }` loop."),
	defPass36Rule("no-do-while-immediate-break", "error-hygiene", /\bdo\s*\{\s*break\s*;?\s*\}\s*while\s*\(/u, "Remove dead `do { break } while (...)` loop."),
	defPass36Rule("no-for-of-empty-string-literal", "error-hygiene", /\bfor\s*\(\s*(?:const|let)\s+[A-Za-z_$][\w$]*\s+of\s+['"]['"]\s*\)/u, "Remove dead `for (... of '')` loop over an empty string literal.", "code-with-strings"),
	defPass36Rule("no-switch-empty-default-only", "error-hygiene", /\bswitch\s*\([^)\n]+\)\s*\{\s*default\s*:\s*\}/u, "Remove no-op `switch (x) { default: }` statement."),
	defPass36Rule("no-unused-new-weakmap-statement", "v8-perf", /^[ \t]*new\s+WeakMap\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new WeakMap()` allocation statement."),
	defPass36Rule("no-unused-new-weakset-statement", "v8-perf", /^[ \t]*new\s+WeakSet\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new WeakSet()` allocation statement."),
	defPass36Rule("no-unused-new-abort-controller-stmt", "v8-perf", /^[ \t]*new\s+AbortController\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new AbortController()` allocation statement."),
	defPass36Rule("no-set-clear-after-empty-ctor", "v8-perf", /\bnew\s+Set\s*\(\s*\)\.clear\s*\(\s*\)/u, "Calling `.clear()` on a freshly created empty `new Set()` is a no-op."),
	defPass36Rule("no-map-clear-after-empty-ctor", "v8-perf", /\bnew\s+Map\s*\(\s*\)\.clear\s*\(\s*\)/u, "Calling `.clear()` on a freshly created empty `new Map()` is a no-op."),
	defPass36Rule("no-export-default-null", "esm", /\bexport\s+default\s+null\b/u, "Avoid exporting `export default null`; export named symbols instead.")
];
const PASS36_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-sync-generator-empty-body": "Removes dead empty `function*` generators",
	"no-promise-resolve-promise-reject": "Simplifies redundant `Promise.resolve(Promise.reject(...))` wrappers",
	"no-throw-new-non-error-builtin": "Preserves stack traces by banning throwing non-Error built-in instances",
	"no-error-iserror-literal": "Eliminates constant-false `Error.isError(<literal>)` checks",
	"no-json-parse-invalid-js-tokens": "Prevents guaranteed `SyntaxError` from `JSON.parse('undefined'|'NaN')`",
	"no-regexp-escape-empty-string": "Replaces constant `RegExp.escape('')` with `''`",
	"no-console-log-undefined-literal": "Prevents meaningless `console.log(undefined)` output",
	"no-iterator-from-empty-array": "Eliminates dead `Iterator.from([])` empty iterator allocations",
	"no-set-union-empty-set": "Eliminates no-op Set algebra calls against empty `new Set()`",
	"no-set-intersection-empty-set": "Catches degenerate `.intersection(new Set())` / `.isSubsetOf(new Set())` calls",
	"no-while-true-immediate-break": "Removes dead `while (true) { break }` loops",
	"no-do-while-immediate-break": "Removes dead `do { break } while (...)` loops",
	"no-for-of-empty-string-literal": "Removes dead `for (... of '')` loops",
	"no-switch-empty-default-only": "Removes no-op `switch (x) { default: }` statements",
	"no-unused-new-weakmap-statement": "Removes discarded `new WeakMap()` allocation statements",
	"no-unused-new-weakset-statement": "Removes discarded `new WeakSet()` allocation statements",
	"no-unused-new-abort-controller-stmt": "Removes discarded `new AbortController()` allocation statements",
	"no-set-clear-after-empty-ctor": "Removes no-op `new Set().clear()` calls",
	"no-map-clear-after-empty-ctor": "Removes no-op `new Map().clear()` calls",
	"no-export-default-null": "Prevents meaningless `export default null` module exports"
});

function defPass37Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS37_SOURCE_INVARIANT_RULES = [
	defPass37Rule("no-sqlite-empty-path", "error-hygiene", /\bnew\s+DatabaseSync\s*\(\s*['"]['"]\s*[,)]/u, "Pass an explicit file path or `':memory:'` to `new DatabaseSync()` instead of `''`.", "code-with-strings"),
	defPass37Rule("no-zlib-compress-empty-string", "v8-perf", /\b(?:gzip|gunzip|deflate|inflate|brotliCompress|brotliDecompress)Sync\s*\(\s*['"]['"]\s*[,)]/u, "Avoid compressing or decompressing constant empty string `''` via `zlib`.", "code-with-strings"),
	defPass37Rule("no-fs-open-empty-path", "error-hygiene", /\bopenSync\s*\(\s*['"]['"]\s*,/u, "`openSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass37Rule("no-fs-cp-empty-path", "error-hygiene", /\bcp(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`cp('')` / `cpSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass37Rule("no-fs-link-empty-path", "error-hygiene", /\blink(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`link('')` / `linkSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass37Rule("no-fs-chown-empty-path", "error-hygiene", /\bchown(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`chown('')` / `chownSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass37Rule("no-fs-utimes-empty-path", "error-hygiene", /\butimes(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`utimes('')` / `utimesSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass37Rule("no-fs-watch-empty-path", "error-hygiene", /\bwatch\s*\(\s*['"]['"]\s*[,)]/u, "`watch('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass37Rule("no-fs-copyfile-empty-path", "error-hygiene", /\bcopyFile(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`copyFile('')` / `copyFileSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass37Rule("no-fs-rename-empty-path", "error-hygiene", /\brename(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`rename('')` / `renameSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass37Rule("no-fs-truncate-empty-path", "error-hygiene", /\btruncate(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`truncate('')` / `truncateSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass37Rule("no-process-emit-warning-empty", "tooling", /\bprocess\.emitWarning\s*\(\s*['"]['"]\s*[,)]/u, "Pass a descriptive warning message to `process.emitWarning()`.", "code-with-strings"),
	defPass37Rule("no-util-styletext-empty-format", "error-hygiene", /\bstyleText\s*\(\s*['"]['"]\s*,/u, "`util.styleText('', text)` throws `ERR_INVALID_ARG_VALUE` for an empty format name.", "code-with-strings"),
	defPass37Rule("no-util-stripvt-empty-string", "v8-perf", /\bstripVTControlCharacters\s*\(\s*['"]['"]\s*\)/u, "`stripVTControlCharacters('')` always returns `''`.", "code-with-strings", true),
	defPass37Rule("no-crypto-create-key-empty-string", "error-hygiene", /\bcreate(?:Private|Public)Key\s*\(\s*['"]['"]\s*\)/u, "`createPrivateKey('')` / `createPublicKey('')` always throws an unsupported key error.", "code-with-strings"),
	defPass37Rule("no-crypto-secret-key-empty-buf", "security", /\bcreateSecretKey\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\)/u, "Do not construct a zero-length secret key with `createSecretKey(Buffer.alloc(0))`."),
	defPass37Rule("no-buffer-from-empty-encoded-string", "v8-perf", /\bBuffer\.from\s*\(\s*['"]['"]\s*,\s*['"][a-z0-9-]+['"]\s*\)/u, "Use `Buffer.alloc(0)` instead of `Buffer.from('', encoding)`.", "code-with-strings", true),
	defPass37Rule("no-intl-supported-locales-empty", "v8-perf", /\bIntl\.[A-Za-z]+\.supportedLocalesOf\s*\(\s*\[\s*\]\s*\)/u, "`Intl.*.supportedLocalesOf([])` always returns `[]`.", "code", true),
	defPass37Rule("no-atomics-wait-negative-timeout", "error-hygiene", /\bAtomics\.wait(?:Async)?\s*\([^,\n]+,[^,\n]+,[^,\n]+,\s*-\d+\s*\)/u, "Negative timeout in `Atomics.wait`/`waitAsync` clamps to `0` and times out immediately."),
	defPass37Rule("no-new-headers-empty-array", "v8-perf", /\bnew\s+Headers\s*\(\s*\[\s*\]\s*\)/u, "Use `new Headers()` instead of allocating a throwaway `[]` in `new Headers([])`.", "code", true)
];
const PASS37_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-sqlite-empty-path": "Requires explicit file path or `':memory:'` in `new DatabaseSync()`",
	"no-zlib-compress-empty-string": "Eliminates trivial `zlib` compression/decompression on empty `''` literals",
	"no-fs-open-empty-path": "Prevents guaranteed `ENOENT` from `openSync('')`",
	"no-fs-cp-empty-path": "Prevents guaranteed `ENOENT` from `cp('')`",
	"no-fs-link-empty-path": "Prevents guaranteed `ENOENT` from `link('')`",
	"no-fs-chown-empty-path": "Prevents guaranteed `ENOENT` from `chown('')`",
	"no-fs-utimes-empty-path": "Prevents guaranteed `ENOENT` from `utimes('')`",
	"no-fs-watch-empty-path": "Prevents guaranteed `ENOENT` from `watch('')`",
	"no-fs-copyfile-empty-path": "Prevents guaranteed `ENOENT` from `copyFile('')`",
	"no-fs-rename-empty-path": "Prevents guaranteed `ENOENT` from `rename('')`",
	"no-fs-truncate-empty-path": "Prevents guaranteed `ENOENT` from `truncate('')`",
	"no-process-emit-warning-empty": "Ensures `process.emitWarning()` always emits descriptive text",
	"no-util-styletext-empty-format": "Prevents `ERR_INVALID_ARG_VALUE` from `util.styleText('', text)`",
	"no-util-stripvt-empty-string": "Replaces constant `stripVTControlCharacters('')` with `''`",
	"no-crypto-create-key-empty-string": "Prevents guaranteed key parse failures from `createPublicKey('')`",
	"no-crypto-secret-key-empty-buf": "Blocks zero-byte symmetric keys in `createSecretKey(Buffer.alloc(0))`",
	"no-buffer-from-empty-encoded-string": "Replaces `Buffer.from('', encoding)` with `Buffer.alloc(0)`",
	"no-intl-supported-locales-empty": "Replaces constant `Intl.*.supportedLocalesOf([])` with `[]`",
	"no-atomics-wait-negative-timeout": "Prevents immediate timeout bugs from negative `Atomics.wait` timeouts",
	"no-new-headers-empty-array": "Eliminates throwaway `[]` allocation in `new Headers([])`"
});

function defPass38Rule(id, category, pattern, message, target = "code", allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS38_SOURCE_INVARIANT_RULES = [
	defPass38Rule("no-hardcoded-xai-api-key", "security", /['"]xai-[A-Za-z0-9]{24,}['"]/u, "Do not hardcode xAI API keys (`xai-*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-groq-api-key", "security", /['"]gsk_[A-Za-z0-9]{24,}['"]/u, "Do not hardcode Groq API keys (`gsk_*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-replicate-token", "security", /['"]r8_[A-Za-z0-9]{24,}['"]/u, "Do not hardcode Replicate API tokens (`r8_*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-perplexity-api-key", "security", /['"]pplx-[0-9a-f]{32,}['"]/u, "Do not hardcode Perplexity API keys (`pplx-*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-doppler-token", "security", /['"]dp\.(?:st|pt|sa|scim)\.[A-Za-z0-9_-]{24,}['"]/u, "Do not hardcode Doppler service/personal tokens (`dp.*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-notion-token", "security", /['"]ntn_[0-9A-Za-z]{30,}['"]/u, "Do not hardcode Notion integration tokens (`ntn_*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-circleci-pat", "security", /['"]CCIPAT_[A-Za-z0-9_]{24,}['"]/u, "Do not hardcode CircleCI personal access tokens (`CCIPAT_*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-grafana-cloud-token", "security", /['"]glc_[A-Za-z0-9_=+-]{24,}['"]/u, "Do not hardcode Grafana Cloud tokens (`glc_*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-supabase-pat", "security", /['"]sbp_[0-9a-f]{32,}['"]/u, "Do not hardcode Supabase personal access tokens (`sbp_*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-netlify-token", "security", /['"]nfp_[A-Za-z0-9]{30,}['"]/u, "Do not hardcode Netlify personal access tokens (`nfp_*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-render-api-key", "security", /['"]rnd_[A-Za-z0-9]{24,}['"]/u, "Do not hardcode Render API keys (`rnd_*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-neon-api-key", "security", /['"]napi_[A-Za-z0-9]{30,}['"]/u, "Do not hardcode Neon database API keys (`napi_*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-square-secret", "security", /['"]sq0(?:atp|csp)-[A-Za-z0-9_-]{22,}['"]/u, "Do not hardcode Square OAuth/access secrets (`sq0*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-facebook-access-token", "security", /['"]EAA[0-9A-Za-z]{40,}['"]/u, "Do not hardcode Meta/Facebook access tokens (`EAA*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-tailscale-auth-key", "security", /['"]tskey-(?:auth|api|client)-[A-Za-z0-9_-]{24,}['"]/u, "Do not hardcode Tailscale auth/API keys (`tskey-*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hardcoded-figma-pat", "security", /['"]figd_[A-Za-z0-9_-]{32,}['"]/u, "Do not hardcode Figma personal access tokens (`figd_*`) in committed source.", "code-with-strings", true),
	defPass38Rule("no-hsts-max-age-zero", "security", /Strict-Transport-Security['"]\s*[,:]\s*['"]max-age=0\b/iu, "Do not disable HSTS with `Strict-Transport-Security: max-age=0`.", "code-with-strings", true),
	defPass38Rule("no-tls-reject-unauthorized-zero", "security", /\brejectUnauthorized\s*:\s*0\b/u, "Do not disable TLS certificate verification with `rejectUnauthorized: 0`."),
	defPass38Rule("no-plaintext-ws-remote-url", "security", /['"]ws:\/\/(?!localhost\b|127\.0\.0\.1\b|\[::1\])[A-Za-z0-9.-]+/u, "Use encrypted `wss://` instead of plaintext `ws://` for remote WebSocket URLs.", "code-with-strings", true),
	defPass38Rule("no-jwt-verify-disabled", "security", /\bignoreExpiration\s*:\s*true\b/u, "Do not bypass JWT token expiry checks with `ignoreExpiration: true`.")
];
const PASS38_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-hardcoded-xai-api-key": "Blocks hardcoded xAI API keys from entering source",
	"no-hardcoded-groq-api-key": "Blocks hardcoded Groq API keys from entering source",
	"no-hardcoded-replicate-token": "Blocks hardcoded Replicate API tokens from entering source",
	"no-hardcoded-perplexity-api-key": "Blocks hardcoded Perplexity API keys from entering source",
	"no-hardcoded-doppler-token": "Blocks hardcoded Doppler tokens from entering source",
	"no-hardcoded-notion-token": "Blocks hardcoded Notion tokens from entering source",
	"no-hardcoded-circleci-pat": "Blocks hardcoded CircleCI PATs from entering source",
	"no-hardcoded-grafana-cloud-token": "Blocks hardcoded Grafana Cloud tokens from entering source",
	"no-hardcoded-supabase-pat": "Blocks hardcoded Supabase PATs from entering source",
	"no-hardcoded-netlify-token": "Blocks hardcoded Netlify tokens from entering source",
	"no-hardcoded-render-api-key": "Blocks hardcoded Render API keys from entering source",
	"no-hardcoded-neon-api-key": "Blocks hardcoded Neon API keys from entering source",
	"no-hardcoded-square-secret": "Blocks hardcoded Square secrets from entering source",
	"no-hardcoded-facebook-access-token": "Blocks hardcoded Meta/Facebook access tokens from entering source",
	"no-hardcoded-tailscale-auth-key": "Blocks hardcoded Tailscale keys from entering source",
	"no-hardcoded-figma-pat": "Blocks hardcoded Figma PATs from entering source",
	"no-hsts-max-age-zero": "Prevents disabling HTTPS enforcement via `Strict-Transport-Security: max-age=0`",
	"no-tls-reject-unauthorized-zero": "Prevents disabling TLS verification via numeric `rejectUnauthorized: 0`",
	"no-plaintext-ws-remote-url": "Requires encrypted `wss://` for remote WebSocket connections",
	"no-jwt-verify-disabled": "Prevents accepting expired JWTs via `ignoreExpiration: true`"
});

function defPass39Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS39_SOURCE_INVARIANT_RULES = [
	defPass39Rule("no-string-starts-ends-empty-receiver", "v8-perf", /['"]['"]\.(?:startsWith|endsWith|includes)\s*\(/u, "Avoid calling `.startsWith()`/`.endsWith()`/`.includes()` on constant empty `''`.", "code-with-strings", false, true),
	defPass39Rule("no-string-indexof-empty-receiver", "v8-perf", /['"]['"]\.(?:indexOf|lastIndexOf)\s*\(/u, "Avoid searching constant empty string `''` with `.indexOf()`/`.lastIndexOf()`.", "code-with-strings", false, true),
	defPass39Rule("no-string-codepointat-empty-receiver", "v8-perf", /['"]['"]\.(?:codePointAt|at)\s*\(/u, "`''.codePointAt(...)` and `''.at(...)` always return `undefined`.", "code-with-strings", false, true),
	defPass39Rule("no-string-replace-empty-receiver", "v8-perf", /['"]['"]\.replace(?:All)?\s*\(/u, "Avoid calling `.replace()`/`.replaceAll()` on constant empty literal `''`.", "code-with-strings", false, true),
	defPass39Rule("no-reflect-ownkeys-empty-object", "v8-perf", /\bReflect\.ownKeys\s*\(\s*\{\s*\}\s*\)/u, "`Reflect.ownKeys({})` always returns `[]`.", "code", true),
	defPass39Rule("no-reflect-has-empty-object", "v8-perf", /\bReflect\.has\s*\(\s*\{\s*\}\s*,/u, "Avoid `Reflect.has({}, key)` on a freshly created empty object literal."),
	defPass39Rule("no-number-parseint-empty-string", "error-hygiene", /\bNumber\.parseInt\s*\(\s*['"]['"]\s*(?:,\s*\d+\s*)?\)/u, "`Number.parseInt('')` always returns `NaN`.", "code-with-strings"),
	defPass39Rule("no-number-parsefloat-empty-string", "error-hygiene", /\bNumber\.parseFloat\s*\(\s*['"]['"]\s*\)/u, "`Number.parseFloat('')` always returns `NaN`.", "code-with-strings"),
	defPass39Rule("no-number-isinteger-nonfinite-literal", "v8-perf", /\bNumber\.(?:isInteger|isSafeInteger)\s*\(\s*(?:Infinity|-Infinity|NaN)\s*\)/u, "`Number.isInteger`/`isSafeInteger` on `Infinity` or `NaN` always returns `false`."),
	defPass39Rule("no-math-clz32-one-or-neg-one", "v8-perf", /\bMath\.clz32\s*\(\s*(?:1|-1)\s*\)/u, "`Math.clz32(1)` is `31` and `Math.clz32(-1)` is `0`; use the constant directly.", "code", true),
	defPass39Rule("no-math-log2-two-literal", "v8-perf", /\bMath\.log2\s*\(\s*2\s*\)/u, "`Math.log2(2)` is always constant `1`.", "code", true),
	defPass39Rule("no-math-log10-ten-literal", "v8-perf", /\bMath\.log10\s*\(\s*10\s*\)/u, "`Math.log10(10)` is always constant `1`.", "code", true),
	defPass39Rule("no-math-sign-literal", "v8-perf", /\bMath\.sign\s*\(\s*(?:0|1|-1)\s*\)/u, "`Math.sign(0|1|-1)` evaluates directly to the literal argument.", "code", true),
	defPass39Rule("no-math-cbrt-neg-one", "v8-perf", /\bMath\.cbrt\s*\(\s*-1\s*\)/u, "`Math.cbrt(-1)` is always constant `-1`.", "code", true),
	defPass39Rule("no-array-reduceright-empty-literal", "v8-perf", /\[\s*\]\.reduceRight\s*\(/u, "Avoid calling `.reduceRight()` on a constant empty `[]` array literal."),
	defPass39Rule("no-object-getownpropertydescriptors-empty", "v8-perf", /\bObject\.getOwnPropertyDescriptors\s*\(\s*\{\s*\}\s*\)/u, "`Object.getOwnPropertyDescriptors({})` always returns `{}`.", "code", true),
	defPass39Rule("no-array-iterators-empty-literal", "v8-perf", /\[\s*\]\.(?:entries|keys|values)\s*\(\s*\)/u, "Avoid allocating a dead empty iterator via `[].entries()`/`.keys()`/`.values()`."),
	defPass39Rule("no-typed-array-from-empty-string", "v8-perf", /\b(?:Uint8|Int32|Float64)Array\.from\s*\(\s*['"]['"]\s*\)/u, "Use `new Uint8Array(0)` / `new Int32Array(0)` / `new Float64Array(0)` instead of `.from('')`.", "code-with-strings", true),
	defPass39Rule("no-new-urlsearchparams-empty-array", "v8-perf", /\bnew\s+URLSearchParams\s*\(\s*\[\s*\]\s*\)/u, "Use `new URLSearchParams()` instead of allocating a throwaway `[]`.", "code", true),
	defPass39Rule("no-double-primitive-coercion-call", "v8-perf", /\b(Boolean|String|Number)\s*\(\s*\1\s*\(/u, "Remove redundant nested `Boolean(Boolean(x))`, `String(String(x))`, or `Number(Number(x))`.", "code", true)
];
const PASS39_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-string-starts-ends-empty-receiver": "Eliminates trivial prefix/suffix/substring checks on `''`",
	"no-string-indexof-empty-receiver": "Eliminates trivial `.indexOf()`/`.lastIndexOf()` calls on `''`",
	"no-string-codepointat-empty-receiver": "Eliminates constant-undefined `''.codePointAt()` / `''.at()` calls",
	"no-string-replace-empty-receiver": "Eliminates trivial `.replace()`/`.replaceAll()` calls on `''`",
	"no-reflect-ownkeys-empty-object": "Replaces constant `Reflect.ownKeys({})` with `[]`",
	"no-reflect-has-empty-object": "Catches trivial `Reflect.has({}, key)` calls on empty objects",
	"no-number-parseint-empty-string": "Prevents guaranteed `NaN` from `Number.parseInt('')`",
	"no-number-parsefloat-empty-string": "Prevents guaranteed `NaN` from `Number.parseFloat('')`",
	"no-number-isinteger-nonfinite-literal": "Eliminates constant-false `Number.isInteger(NaN|Infinity)` checks",
	"no-math-clz32-one-or-neg-one": "Replaces constant `Math.clz32(1|-1)` with `31` / `0`",
	"no-math-log2-two-literal": "Replaces constant `Math.log2(2)` with `1`",
	"no-math-log10-ten-literal": "Replaces constant `Math.log10(10)` with `1`",
	"no-math-sign-literal": "Replaces constant `Math.sign(0|1|-1)` with literal",
	"no-math-cbrt-neg-one": "Replaces constant `Math.cbrt(-1)` with `-1`",
	"no-array-reduceright-empty-literal": "Eliminates dead `[].reduceRight(...)` calls",
	"no-object-getownpropertydescriptors-empty": "Replaces constant `Object.getOwnPropertyDescriptors({})` with `{}`",
	"no-array-iterators-empty-literal": "Eliminates dead `[].entries()`/`.keys()`/`.values()` allocations",
	"no-typed-array-from-empty-string": "Uses `new TypedArray(0)` over `TypedArray.from('')`",
	"no-new-urlsearchparams-empty-array": "Eliminates throwaway `[]` allocation in `new URLSearchParams([])`",
	"no-double-primitive-coercion-call": "Deduplicates redundant nested `Boolean`/`String`/`Number` coercions"
});

function defPass40Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS40_SOURCE_INVARIANT_RULES = [
	defPass40Rule("no-ts-exclude-unknown-second", "type-safety", /\bExclude<\s*[^<>,\n]+,\s*unknown\s*>/u, "`Exclude<T, unknown>` always evaluates to `never`."),
	defPass40Rule("no-ts-extract-unknown-second", "type-safety", /\bExtract<\s*[^<>,\n]+,\s*unknown\s*>/u, "`Extract<T, unknown>` is a no-op and evaluates directly to `T`."),
	defPass40Rule("no-ts-extract-unknown-first", "type-safety", /\bExtract<\s*unknown\s*,/u, "`Extract<unknown, U>` evaluates directly to `U`; avoid wrapping in `Extract`."),
	defPass40Rule("no-ts-uppercase-empty-literal", "type-safety", /\bUppercase<\s*['"]['"]\s*>/u, "`Uppercase<''>` always evaluates to `''`.", "code-with-strings", true),
	defPass40Rule("no-ts-lowercase-empty-literal", "type-safety", /\bLowercase<\s*['"]['"]\s*>/u, "`Lowercase<''>` always evaluates to `''`.", "code-with-strings", true),
	defPass40Rule("no-ts-capitalize-empty-literal", "type-safety", /\bCapitalize<\s*['"]['"]\s*>/u, "`Capitalize<''>` always evaluates to `''`.", "code-with-strings", true),
	defPass40Rule("no-ts-uncapitalize-empty-literal", "type-safety", /\bUncapitalize<\s*['"]['"]\s*>/u, "`Uncapitalize<''>` always evaluates to `''`.", "code-with-strings", true),
	defPass40Rule("no-ts-omit-keyof-same-ident", "type-safety", /\bOmit<\s*([A-Za-z_$][\w$]*)\s*,\s*keyof\s+\1\s*>/u, "`Omit<T, keyof T>` strips every property and produces an empty object type."),
	defPass40Rule("no-ts-pick-keyof-same-ident", "type-safety", /\bPick<\s*([A-Za-z_$][\w$]*)\s*,\s*keyof\s+\1\s*>/u, "`Pick<T, keyof T>` is a no-op; use `T` directly.", "code", true),
	defPass40Rule("no-ts-interface-self-extends", "type-safety", /\binterface\s+([A-Za-z_$][\w$]*)\s+extends\s+\1\b/u, "An interface cannot extend itself (`interface Foo extends Foo`)."),
	defPass40Rule("no-ts-class-self-extends", "type-safety", /\bclass\s+([A-Za-z_$][\w$]*)\s+extends\s+\1\b/u, "A class cannot extend itself (`class Foo extends Foo`)."),
	defPass40Rule("no-ts-type-direct-self-alias", "type-safety", /\btype\s+([A-Za-z_$][\w$]*)\s*=\s*\1\s*(?:;|\r?\n|$)/u, "Circular self-referential type alias (`type Foo = Foo`) is invalid."),
	defPass40Rule("no-ts-nonnullable-primitive", "type-safety", /\bNonNullable<\s*(?:string|number|boolean|symbol|bigint)\s*>/u, "Remove no-op `NonNullable<primitive>` wrapper around a non-nullable primitive.", "code", true),
	defPass40Rule("no-ts-noinfer-primitive", "type-safety", /\bNoInfer<\s*(?:null|undefined|void)\s*>/u, "Remove redundant `NoInfer<null|undefined|void>` wrapper around a unit type."),
	defPass40Rule("no-nullish-coalesce-same-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)[ \t]*\?\?[ \t]*\1(?=[ \t]*(?:[;,)}\]]|\r?\n(?![ \t]*[.?[])|$))/u, "`x ?? x` with identical operands is a redundant typo."),
	defPass40Rule("no-logical-or-same-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)[ \t]*\|\|[ \t]*\1(?=[ \t]*(?:[;,)}\]]|\r?\n(?![ \t]*[.?[])|$))/u, "`x || x` with identical operands is a redundant typo."),
	defPass40Rule("no-logical-and-same-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)[ \t]*&&[ \t]*\1(?=[ \t]*(?:[;,)}\]]|\r?\n(?![ \t]*[.?[])|$))/u, "`x && x` with identical operands is a redundant typo."),
	defPass40Rule("no-ternary-identical-ident-branches", "error-hygiene", /\?[ \t]*([A-Za-z_$][\w$]*)[ \t]*:[ \t]*\1(?=[ \t]*(?:[;,)}\]]|\r?\n(?![ \t]*[.?[])|$))/u, "Ternary `cond ? x : x` returns the same identifier in both branches."),
	defPass40Rule("no-double-bang-boolean-call", "v8-perf", /!!\s*Boolean\s*\(/u, "Remove redundant `!!` prefix on `Boolean(...)`.", "code", true),
	defPass40Rule("no-negated-nullish-coalesce-const", "error-hygiene", /\b(?:null|undefined)\s*\?\?\s*(?:null|undefined)\b/u, "Avoid constant nullish-coalescing expression `null ?? undefined` / `undefined ?? null`.")
];
const PASS40_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-ts-exclude-unknown-second": "Catches constant-never `Exclude<T, unknown>` types",
	"no-ts-extract-unknown-second": "Removes no-op `Extract<T, unknown>` wrappers",
	"no-ts-extract-unknown-first": "Simplifies redundant `Extract<unknown, U>` types",
	"no-ts-uppercase-empty-literal": "Replaces `Uppercase<''>` with `''`",
	"no-ts-lowercase-empty-literal": "Replaces `Lowercase<''>` with `''`",
	"no-ts-capitalize-empty-literal": "Replaces `Capitalize<''>` with `''`",
	"no-ts-uncapitalize-empty-literal": "Replaces `Uncapitalize<''>` with `''`",
	"no-ts-omit-keyof-same-ident": "Catches degenerate empty `Omit<T, keyof T>` types",
	"no-ts-pick-keyof-same-ident": "Simplifies redundant `Pick<T, keyof T>` to `T`",
	"no-ts-interface-self-extends": "Catches cyclic `interface X extends X` declarations",
	"no-ts-class-self-extends": "Catches cyclic `class X extends X` declarations",
	"no-ts-type-direct-self-alias": "Catches cyclic `type X = X` self-alias declarations",
	"no-ts-nonnullable-primitive": "Removes no-op `NonNullable<primitive>` wrappers",
	"no-ts-noinfer-primitive": "Removes redundant `NoInfer<null|undefined|void>` wrappers",
	"no-nullish-coalesce-same-ident": "Catches redundant `x ?? x` same-operand typos",
	"no-logical-or-same-ident": "Catches redundant `x || x` same-operand typos",
	"no-logical-and-same-ident": "Catches redundant `x && x` same-operand typos",
	"no-ternary-identical-ident-branches": "Catches tautological `cond ? x : x` ternary expressions",
	"no-double-bang-boolean-call": "Removes redundant `!!Boolean(...)` double boolean coercion",
	"no-negated-nullish-coalesce-const": "Eliminates constant `null ?? undefined` expressions"
});

function defPass41Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS41_SOURCE_INVARIANT_RULES = [
	defPass41Rule("no-set-issupersetof-empty-set", "v8-perf", /\.isSupersetOf\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/u, "`.isSupersetOf(new Set())` always returns `true`."),
	defPass41Rule("no-set-isdisjointfrom-empty-set", "v8-perf", /\.isDisjointFrom\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/u, "`.isDisjointFrom(new Set())` always returns `true`."),
	defPass41Rule("no-aggregate-error-empty-message", "error-hygiene", /\bnew\s+AggregateError\s*\([^,\n]+,\s*['"]['"]\s*\)/u, "Pass a descriptive summary message to `new AggregateError(errors, message)`.", "code-with-strings"),
	defPass41Rule("no-json-stringify-null-literal", "v8-perf", /\bJSON\.stringify\s*\(\s*null\s*\)/u, "`JSON.stringify(null)` always returns `'null'`.", "code", true),
	defPass41Rule("no-json-stringify-boolean-literal", "v8-perf", /\bJSON\.stringify\s*\(\s*(?:true|false)\s*\)/u, "`JSON.stringify(true)` / `JSON.stringify(false)` always return `'true'` / `'false'`.", "code", true),
	defPass41Rule("no-json-stringify-empty-object", "v8-perf", /\bJSON\.stringify\s*\(\s*\{\s*\}\s*\)/u, "`JSON.stringify({})` always returns `'{}'`.", "code", true),
	defPass41Rule("no-json-stringify-empty-array", "v8-perf", /\bJSON\.stringify\s*\(\s*\[\s*\]\s*\)/u, "`JSON.stringify([])` always returns `'[]'`.", "code", true),
	defPass41Rule("no-json-stringify-empty-string", "v8-perf", /\bJSON\.stringify\s*\(\s*['"]['"]\s*\)/u, "`JSON.stringify('')` always returns `'\"\"'`.", "code-with-strings", true),
	defPass41Rule("no-import-empty-named-braces", "esm", /\bimport\s+\{\s*\}\s+from\s+['"][^'"]+['"]/u, "Avoid empty named import `import {} from '...'`; remove or use a side-effect import if required.", "code-with-strings"),
	defPass41Rule("no-array-from-async-empty-string", "v8-perf", /\bArray\.fromAsync\s*\(\s*['"]['"]\s*\)/u, "`Array.fromAsync('')` always resolves to `[]`.", "code-with-strings"),
	defPass41Rule("no-empty-if-only-block", "error-hygiene", /\bif\s*\([^)\n]+\)\s*\{\s*\}(?!\s*else\b)/u, "Remove empty `if (...) {}` statement block."),
	defPass41Rule("no-void-console-call", "tooling", /\bvoid\s+console\.(?:log|warn|error|info)\s*\(/u, "Remove redundant `void` operator before `console.*()` (already returns `undefined`)."),
	defPass41Rule("no-set-delete-after-empty-ctor-arg", "v8-perf", /\bnew\s+WeakSet\s*\(\s*\)\.(?:has|delete)\s*\(/u, "Checking or deleting on a freshly created empty `new WeakSet()` always returns `false`."),
	defPass41Rule("no-weakmap-lookup-after-empty-ctor", "v8-perf", /\bnew\s+WeakMap\s*\(\s*\)\.(?:get|has|delete)\s*\(/u, "Looking up or deleting on a freshly created empty `new WeakMap()` always yields empty/false."),
	defPass41Rule("no-new-date-nan-arg", "error-hygiene", /\bnew\s+Date\s*\(\s*NaN\s*\)/u, "`new Date(NaN)` always constructs an Invalid Date."),
	defPass41Rule("no-new-date-undefined-arg", "error-hygiene", /\bnew\s+Date\s*\(\s*undefined\s*\)/u, "`new Date(undefined)` always constructs an Invalid Date; use `new Date()`."),
	defPass41Rule("no-date-utc-empty-call", "error-hygiene", /\bDate\.UTC\s*\(\s*\)/u, "`Date.UTC()` with no arguments always returns `NaN`."),
	defPass41Rule("no-array-from-async-empty-array", "v8-perf", /\bArray\.fromAsync\s*\(\s*\[\s*\]\s*\)/u, "`Array.fromAsync([])` always resolves to `[]`."),
	defPass41Rule("no-object-groupby-empty-array", "v8-perf", /\bObject\.groupBy\s*\(\s*\[\s*\]\s*,/u, "`Object.groupBy([], fn)` always returns `{ __proto__: null }`."),
	defPass41Rule("no-map-groupby-empty-array", "v8-perf", /\bMap\.groupBy\s*\(\s*\[\s*\]\s*,/u, "`Map.groupBy([], fn)` always returns an empty `Map`.")
];
const PASS41_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-set-issupersetof-empty-set": "Catches tautological `.isSupersetOf(new Set())` checks",
	"no-set-isdisjointfrom-empty-set": "Catches tautological `.isDisjointFrom(new Set())` checks",
	"no-aggregate-error-empty-message": "Ensures `AggregateError` instances carry descriptive summary messages",
	"no-json-stringify-null-literal": "Replaces constant `JSON.stringify(null)` with `'null'`",
	"no-json-stringify-boolean-literal": "Replaces constant `JSON.stringify(true|false)` with `'true'|'false'`",
	"no-json-stringify-empty-object": "Replaces constant `JSON.stringify({})` with `'{}'`",
	"no-json-stringify-empty-array": "Replaces constant `JSON.stringify([])` with `'[]'`",
	"no-json-stringify-empty-string": "Replaces constant `JSON.stringify(\"\")` with `'\"\"'`",
	"no-import-empty-named-braces": "Removes dead `import {} from '...'` empty named import statements",
	"no-array-from-async-empty-string": "Eliminates dead `Array.fromAsync('')` allocations",
	"no-empty-if-only-block": "Removes dead empty `if (...) {}` blocks",
	"no-void-console-call": "Removes redundant `void` before `console.*()` calls",
	"no-set-delete-after-empty-ctor-arg": "Catches dead lookups on freshly created empty `new WeakSet()` instances",
	"no-weakmap-lookup-after-empty-ctor": "Catches dead lookups on freshly created empty `new WeakMap()` instances",
	"no-new-date-nan-arg": "Prevents Invalid Date from `new Date(NaN)`",
	"no-new-date-undefined-arg": "Prevents Invalid Date from `new Date(undefined)`",
	"no-date-utc-empty-call": "Prevents guaranteed `NaN` from `Date.UTC()`",
	"no-array-from-async-empty-array": "Eliminates dead `Array.fromAsync([])` allocations",
	"no-object-groupby-empty-array": "Eliminates dead `Object.groupBy([], fn)` calls",
	"no-map-groupby-empty-array": "Eliminates dead `Map.groupBy([], fn)` calls"
});

function defPass42Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS42_SOURCE_INVARIANT_RULES = [
	defPass42Rule("no-url-parse-static-empty", "v8-perf", /\bURL\.parse\s*\(\s*['"]['"]\s*\)/u, "`URL.parse('')` always returns `null`.", "code-with-strings", true),
	defPass42Rule("no-new-abort-signal-ctor", "error-hygiene", /\bnew\s+AbortSignal\s*\(/u, "`new AbortSignal()` throws `TypeError: Illegal constructor`; use `new AbortController()` or `AbortSignal.abort()`."),
	defPass42Rule("no-crypto-scrypt-zero-keylen", "security", /\bscrypt(?:Sync)?\s*\([^,\n]+,[^,\n]+,\s*0\s*[,)]/u, "`scrypt` with `keylen = 0` derives an empty key; derive at least 32 bytes."),
	defPass42Rule("no-crypto-create-hash-empty-algo", "error-hygiene", /\bcreate(?:Hash|Hmac)\s*\(\s*['"]['"]\s*[,)]/u, "Pass a concrete digest algorithm such as `'sha256'` to `createHash`/`createHmac`.", "code-with-strings"),
	defPass42Rule("no-crypto-hkdf-zero-keylen", "security", /\bhkdf(?:Sync)?\s*\([^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,\s*0\s*[,)]/u, "`hkdf` with `keylen = 0` derives an empty key; derive at least 32 bytes.", "code-with-strings"),
	defPass42Rule("no-buffer-isbuffer-literal", "v8-perf", /\bBuffer\.isBuffer\s*\(\s*(?:null|undefined|\d+|true|false|['"][^'"\n]*['"])\s*\)/u, "`Buffer.isBuffer()` on a primitive literal always returns `false`.", "code-with-strings"),
	defPass42Rule("no-zlib-crc32-empty-string", "v8-perf", /\bcrc32\s*\(\s*['"]['"]\s*\)/u, "`zlib.crc32('')` always returns `0`.", "code-with-strings", true),
	defPass42Rule("no-fs-glob-empty-pattern", "error-hygiene", /\bglob(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "Pass a non-empty glob pattern to `fs.glob`/`globSync` instead of `''`.", "code-with-strings"),
	defPass42Rule("no-fs-opendir-empty-path", "error-hygiene", /\bopendir(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`opendir('')` / `opendirSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass42Rule("no-fs-statfs-empty-path", "error-hygiene", /\bstatfs(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`statfs('')` / `statfsSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass42Rule("no-fs-create-stream-empty-path", "error-hygiene", /\bcreate(?:Read|Write)Stream\s*\(\s*['"]['"]\s*[,)]/u, "`createReadStream('')` / `createWriteStream('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass42Rule("no-child-process-spawn-empty-cmd", "error-hygiene", /\bspawn(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`spawn('')` / `spawnSync('')` throws `ERR_INVALID_ARG_VALUE`.", "code-with-strings"),
	defPass42Rule("no-child-process-execfile-empty-cmd", "error-hygiene", /\bexecFile(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "`execFile('')` / `execFileSync('')` throws `ERR_INVALID_ARG_VALUE`.", "code-with-strings"),
	defPass42Rule("no-child-process-exec-empty-cmd", "error-hygiene", /\bexec(?:Sync)?\s*\(\s*['"]['"]\s*[,)]/u, "Pass a real command to `exec`/`execSync` instead of `''`.", "code-with-strings"),
	defPass42Rule("no-child-process-fork-empty-path", "error-hygiene", /\bfork\s*\(\s*['"]['"]\s*[,)]/u, "`child_process.fork('')` always fails with `ERR_INVALID_ARG_VALUE`.", "code-with-strings"),
	defPass42Rule("no-dns-resolve-empty-host", "error-hygiene", /\bdns\.resolve(?:4|6|Cname|Mx|Txt|Srv)?\s*\(\s*['"]['"]\s*[,)]/u, "Pass a non-empty hostname to `dns.resolve*()` instead of `''`.", "code-with-strings"),
	defPass42Rule("no-performance-clear-empty-name", "tooling", /\bperformance\.clear(?:Marks|Measures)\s*\(\s*['"]['"]\s*\)/u, "Call `performance.clearMarks()` with no args or a non-empty mark name instead of `''`.", "code-with-strings"),
	defPass42Rule("no-structured-clone-function-or-symbol", "error-hygiene", /\bstructuredClone\s*\(\s*(?:Symbol\s*\(|\(\s*\)\s*=>)/u, "Functions and Symbols cannot be cloned by `structuredClone()` (throws `DataCloneError`)."),
	defPass42Rule("no-atob-btoa-empty-string", "v8-perf", /\b(?:atob|btoa)\s*\(\s*['"]['"]\s*\)/u, "`atob('')` and `btoa('')` always return `''`.", "code-with-strings", true),
	defPass42Rule("no-encode-decode-uri-empty-string", "v8-perf", /\b(?:encode|decode)URI(?:Component)?\s*\(\s*['"]['"]\s*\)/u, "`encodeURI('')` / `encodeURIComponent('')` / `decodeURI*('')` always return `''`.", "code-with-strings", true)
];
const PASS42_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-url-parse-static-empty": "Replaces constant `URL.parse('')` with `null`",
	"no-new-abort-signal-ctor": "Prevents `TypeError: Illegal constructor` from `new AbortSignal()`",
	"no-crypto-scrypt-zero-keylen": "Prevents zero-length derived keys from `scrypt`",
	"no-crypto-create-hash-empty-algo": "Prevents runtime errors from `createHash('')` / `createHmac('')`",
	"no-crypto-hkdf-zero-keylen": "Prevents zero-length derived keys from `hkdf`",
	"no-buffer-isbuffer-literal": "Eliminates constant-false `Buffer.isBuffer(<literal>)` checks",
	"no-zlib-crc32-empty-string": "Replaces constant `crc32('')` with `0`",
	"no-fs-glob-empty-pattern": "Prevents invalid empty patterns in `fs.glob('')`",
	"no-fs-opendir-empty-path": "Prevents guaranteed `ENOENT` from `opendir('')`",
	"no-fs-statfs-empty-path": "Prevents guaranteed `ENOENT` from `statfs('')`",
	"no-fs-create-stream-empty-path": "Prevents guaranteed `ENOENT` from `createReadStream('')` / `createWriteStream('')`",
	"no-child-process-spawn-empty-cmd": "Prevents `ERR_INVALID_ARG_VALUE` from `spawn('')`",
	"no-child-process-execfile-empty-cmd": "Prevents `ERR_INVALID_ARG_VALUE` from `execFile('')`",
	"no-child-process-exec-empty-cmd": "Prevents invalid empty commands in `exec('')`",
	"no-child-process-fork-empty-path": "Prevents `ERR_INVALID_ARG_VALUE` from `fork('')`",
	"no-dns-resolve-empty-host": "Prevents invalid empty hostnames in `dns.resolve*('')`",
	"no-performance-clear-empty-name": "Avoids ambiguous empty `''` names in `performance.clearMarks/Measures`",
	"no-structured-clone-function-or-symbol": "Prevents guaranteed `DataCloneError` from cloning functions or symbols",
	"no-atob-btoa-empty-string": "Replaces constant `atob('')` / `btoa('')` with `''`",
	"no-encode-decode-uri-empty-string": "Replaces constant `encodeURI*('')` / `decodeURI*('')` with `''`"
});

function defPass43Rule(id, category, pattern, message, target = "code", allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS43_SOURCE_INVARIANT_RULES = [
	defPass43Rule("no-hardcoded-openrouter-api-key", "security", /['"]sk-or-v1-[0-9a-f]{40,}['"]/u, "Do not hardcode OpenRouter API keys (`sk-or-v1-*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-openai-svcacct-key", "security", /['"]sk-svcacct-[A-Za-z0-9_-]{30,}['"]/u, "Do not hardcode OpenAI service-account keys (`sk-svcacct-*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-langsmith-api-key", "security", /['"]lsv2_(?:pt|sk)_[0-9a-f]{32}_[0-9a-f]{10}['"]/u, "Do not hardcode LangSmith API keys (`lsv2_*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-pinecone-api-key", "security", /['"]pcsk_[A-Za-z0-9_]{32,}['"]/u, "Do not hardcode Pinecone API keys (`pcsk_*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-tavily-api-key", "security", /['"]tvly-(?:dev-|prod-)?[A-Za-z0-9]{24,}['"]/u, "Do not hardcode Tavily API keys (`tvly-*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-e2b-api-key", "security", /['"]e2b_[0-9a-f]{32,}['"]/u, "Do not hardcode E2B API keys (`e2b_*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-cerebras-api-key", "security", /['"]csk-[A-Za-z0-9]{32,}['"]/u, "Do not hardcode Cerebras API keys (`csk-*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-fireworks-api-key", "security", /['"]fw_[A-Za-z0-9]{24,}['"]/u, "Do not hardcode Fireworks AI API keys (`fw_*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-gitlab-runner-token", "security", /['"]gl(?:rt|dt|oas|cbt)-[A-Za-z0-9_-]{20,}['"]/u, "Do not hardcode GitLab runner/deploy/OAuth tokens (`glrt-*`/`gldt-*`/`gloas-*`) in source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-newrelic-api-key", "security", /['"]NRAK-[A-Z0-9]{24,}['"]/u, "Do not hardcode New Relic API keys (`NRAK-*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-dynatrace-token", "security", /['"]dt0c01\.[A-Z0-9]{24}\.[A-Z0-9]{40,}['"]/u, "Do not hardcode Dynatrace API tokens (`dt0c01.*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-razorpay-live-key", "security", /['"]rzp_live_[A-Za-z0-9]{14,}['"]/u, "Do not hardcode Razorpay live keys (`rzp_live_*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-flutterwave-live-key", "security", /['"]FLWSECK-[0-9a-f]{32}-X['"]/u, "Do not hardcode Flutterwave live secret keys (`FLWSECK-*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-amqp-ftp-credentials", "security", /['"](?:amqps?|ftp|sftp):\/\/[^/\s'"@]+:[^/\s'"@]+@/u, "Do not embed passwords directly in AMQP/FTP/SFTP connection URLs.", "code-with-strings", true),
	defPass43Rule("no-gcp-metadata-http-endpoint", "security", /['"]http:\/\/metadata\.google\.internal\b/u, "Avoid hardcoding GCP instance metadata endpoint `http://metadata.google.internal` in source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-buildkite-token", "security", /['"]bkua_[0-9a-f]{40}['"]/u, "Do not hardcode Buildkite API tokens (`bkua_*`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-tls-reject-unauthorized-null", "security", /\brejectUnauthorized\s*:\s*null\b/u, "Do not pass `rejectUnauthorized: null` in TLS options; keep certificate verification enabled."),
	defPass43Rule("no-plaintext-ldap-url", "security", /['"]ldap:\/\/(?!localhost\b|127\.0\.0\.1\b)[A-Za-z0-9.-]+/u, "Use encrypted `ldaps://` instead of plaintext `ldap://` for remote directory servers.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-cloudinary-url", "security", /['"]cloudinary:\/\/\d+:[A-Za-z0-9_-]{16,}@[A-Za-z0-9_-]+['"]/u, "Do not hardcode Cloudinary credential URLs (`cloudinary://...`) in committed source.", "code-with-strings", true),
	defPass43Rule("no-hardcoded-vault-root-token", "security", /['"]s\.[A-Za-z0-9]{24}['"]/u, "Do not hardcode legacy HashiCorp Vault tokens (`s.*`) in committed source.", "code-with-strings", true)
];
const PASS43_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-hardcoded-openrouter-api-key": "Blocks hardcoded OpenRouter API keys from entering source",
	"no-hardcoded-openai-svcacct-key": "Blocks hardcoded OpenAI service-account keys from entering source",
	"no-hardcoded-langsmith-api-key": "Blocks hardcoded LangSmith API keys from entering source",
	"no-hardcoded-pinecone-api-key": "Blocks hardcoded Pinecone API keys from entering source",
	"no-hardcoded-tavily-api-key": "Blocks hardcoded Tavily API keys from entering source",
	"no-hardcoded-e2b-api-key": "Blocks hardcoded E2B API keys from entering source",
	"no-hardcoded-cerebras-api-key": "Blocks hardcoded Cerebras API keys from entering source",
	"no-hardcoded-fireworks-api-key": "Blocks hardcoded Fireworks AI API keys from entering source",
	"no-hardcoded-gitlab-runner-token": "Blocks hardcoded GitLab runner/deploy/OAuth tokens from entering source",
	"no-hardcoded-newrelic-api-key": "Blocks hardcoded New Relic API keys from entering source",
	"no-hardcoded-dynatrace-token": "Blocks hardcoded Dynatrace tokens from entering source",
	"no-hardcoded-razorpay-live-key": "Blocks hardcoded Razorpay live keys from entering source",
	"no-hardcoded-flutterwave-live-key": "Blocks hardcoded Flutterwave live keys from entering source",
	"no-hardcoded-amqp-ftp-credentials": "Blocks embedded passwords in AMQP/FTP/SFTP URLs",
	"no-gcp-metadata-http-endpoint": "Blocks hardcoded GCP metadata SSRF URLs in source",
	"no-hardcoded-buildkite-token": "Blocks hardcoded Buildkite API tokens from entering source",
	"no-tls-reject-unauthorized-null": "Prevents disabling TLS verification via `rejectUnauthorized: null`",
	"no-plaintext-ldap-url": "Requires encrypted `ldaps://` for remote LDAP directories",
	"no-hardcoded-cloudinary-url": "Blocks hardcoded Cloudinary credential URLs from entering source",
	"no-hardcoded-vault-root-token": "Blocks hardcoded legacy Vault tokens from entering source"
});

function defPass44Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS44_SOURCE_INVARIANT_RULES = [
	defPass44Rule("no-extra-typed-array-of-empty", "v8-perf", /\b(?:Float32|Int8|Int16|Uint16|Uint32|BigInt64|BigUint64)Array\.of\s*\(\s*\)/u, "Use `new <Typed>Array(0)` instead of empty `<Typed>Array.of()`.", "code", true),
	defPass44Rule("no-extra-typed-array-from-empty", "v8-perf", /\b(?:Float32|Int8|Int16|Uint16|Uint32|BigInt64|BigUint64)Array\.from\s*\(\s*\[\s*\]\s*\)/u, "Use `new <Typed>Array(0)` instead of allocating `[]` in `<Typed>Array.from([])`.", "code", true),
	defPass44Rule("no-arraybuffer-isview-literal", "v8-perf", /\bArrayBuffer\.isView\s*\(\s*(?:null|undefined|\d+|true|false|['"][^'"\n]*['"])\s*\)/u, "`ArrayBuffer.isView()` on a primitive literal always returns `false`.", "code-with-strings"),
	defPass44Rule("no-math-hypot-empty-call", "v8-perf", /\bMath\.hypot\s*\(\s*\)/u, "`Math.hypot()` with no arguments always returns `0`.", "code", true),
	defPass44Rule("no-array-tospliced-empty-call", "v8-perf", /\[\s*\]\.toSpliced\s*\(\s*\)/u, "`[].toSpliced()` always returns `[]`.", "code", true),
	defPass44Rule("no-math-fround-zero-or-one", "v8-perf", /\bMath\.fround\s*\(\s*(?:0|1)\s*\)/u, "`Math.fround(0)` is `0` and `Math.fround(1)` is `1`; use the literal directly.", "code", true),
	defPass44Rule("no-math-abs-zero-literal", "v8-perf", /\bMath\.abs\s*\(\s*-?0\s*\)/u, "`Math.abs(0)` / `Math.abs(-0)` is always constant `0`.", "code", true),
	defPass44Rule("no-math-abs-negative-literal", "v8-perf", /\bMath\.abs\s*\(\s*-[1-9]\d*(?:\.\d+)?\s*\)/u, "Replace constant `Math.abs(-n)` with positive literal `n`.", "code", true),
	defPass44Rule("no-array-tostring-empty-literal", "v8-perf", /\[\s*\]\.toString\s*\(\s*\)/u, "`[].toString()` always returns `''`.", "code", true),
	defPass44Rule("no-number-isfinite-number-nan", "v8-perf", /\bNumber\.isFinite\s*\(\s*Number\.NaN\s*\)/u, "`Number.isFinite(Number.NaN)` always returns `false`.", "code", true),
	defPass44Rule("no-number-isnan-number-nan", "v8-perf", /\bNumber\.isNaN\s*\(\s*Number\.NaN\s*\)/u, "`Number.isNaN(Number.NaN)` always returns `true`.", "code", true),
	defPass44Rule("no-object-isfrozen-primitive-literal", "v8-perf", /\bObject\.is(?:Frozen|Sealed)\s*\(\s*(?:null|undefined|\d+|true|false|['"][^'"\n]*['"])\s*\)/u, "`Object.isFrozen`/`isSealed` on a primitive literal always returns `true`.", "code-with-strings"),
	defPass44Rule("no-object-isextensible-primitive-literal", "v8-perf", /\bObject\.isExtensible\s*\(\s*(?:null|undefined|\d+|true|false|['"][^'"\n]*['"])\s*\)/u, "`Object.isExtensible()` on a primitive literal always returns `false`.", "code-with-strings"),
	defPass44Rule("no-object-keys-null-proto-empty", "v8-perf", /\bObject\.(?:keys|values|entries)\s*\(\s*\{\s*__proto__\s*:\s*null\s*\}\s*\)/u, "`Object.keys/values/entries({ __proto__: null })` always returns `[]`.", "code", true),
	defPass44Rule("no-string-substring-empty-receiver", "v8-perf", /['"]['"]\.substring\s*\(/u, "`''.substring(...)` always returns `''`.", "code-with-strings", false, true),
	defPass44Rule("no-array-tolocalestring-empty-literal", "v8-perf", /\[\s*\]\.toLocaleString\s*\(\s*\)/u, "`[].toLocaleString()` always returns `''`.", "code", true),
	defPass44Rule("no-string-normalize-empty-receiver", "v8-perf", /['"]['"]\.normalize\s*\(/u, "`''.normalize(...)` always returns `''`.", "code-with-strings", false, true),
	defPass44Rule("no-string-localecompare-self-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)\.localeCompare\s*\(\s*\1\s*\)/u, "`s.localeCompare(s)` comparing a string with itself always returns `0`."),
	defPass44Rule("no-typed-array-empty-ctor-subarray", "v8-perf", /\bnew\s+(?:Uint8|Int32|Float64)Array\s*\(\s*0\s*\)\.subarray\s*\(/u, "Slicing a freshly constructed empty `new TypedArray(0).subarray(...)` always yields empty."),
	defPass44Rule("no-buffer-alloc-zero-method-noop", "v8-perf", /\bBuffer\.alloc\s*\(\s*0\s*\)\.(?:subarray|slice|toString)\s*\(/u, "Calling `.subarray()`/`.slice()`/`.toString()` on `Buffer.alloc(0)` is a constant empty no-op.")
];
const PASS44_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-extra-typed-array-of-empty": "Uses direct `new <Typed>Array(0)` instead of `<Typed>Array.of()`",
	"no-extra-typed-array-from-empty": "Eliminates throwaway `[]` in `<Typed>Array.from([])`",
	"no-arraybuffer-isview-literal": "Eliminates constant-false `ArrayBuffer.isView(<literal>)` checks",
	"no-math-hypot-empty-call": "Replaces constant `Math.hypot()` with `0`",
	"no-array-tospliced-empty-call": "Replaces `[].toSpliced()` with `[]`",
	"no-math-fround-zero-or-one": "Replaces constant `Math.fround(0|1)` with the literal value",
	"no-math-abs-zero-literal": "Replaces constant `Math.abs(0|-0)` with `0`",
	"no-math-abs-negative-literal": "Replaces constant `Math.abs(-n)` with positive literal `n`",
	"no-array-tostring-empty-literal": "Replaces `[].toString()` with `''`",
	"no-number-isfinite-number-nan": "Replaces constant `Number.isFinite(Number.NaN)` with `false`",
	"no-number-isnan-number-nan": "Replaces constant `Number.isNaN(Number.NaN)` with `true`",
	"no-object-isfrozen-primitive-literal": "Eliminates constant-true `Object.isFrozen`/`isSealed` on primitives",
	"no-object-isextensible-primitive-literal": "Eliminates constant-false `Object.isExtensible` on primitives",
	"no-object-keys-null-proto-empty": "Replaces `Object.keys/values/entries({ __proto__: null })` with `[]`",
	"no-string-substring-empty-receiver": "Eliminates no-op `''.substring(...)` calls",
	"no-array-tolocalestring-empty-literal": "Replaces `[].toLocaleString()` with `''`",
	"no-string-normalize-empty-receiver": "Eliminates no-op `''.normalize(...)` calls",
	"no-string-localecompare-self-ident": "Catches tautological `s.localeCompare(s)` self-comparisons",
	"no-typed-array-empty-ctor-subarray": "Eliminates dead `new TypedArray(0).subarray(...)` calls",
	"no-buffer-alloc-zero-method-noop": "Eliminates constant empty calls on `Buffer.alloc(0)`"
});

function defPass45Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS45_SOURCE_INVARIANT_RULES = [
	defPass45Rule("no-ts-omit-unknown-target", "type-safety", /\bOmit<\s*unknown\s*,/u, "`Omit<unknown, K>` targets `unknown`; specify a concrete object type."),
	defPass45Rule("no-ts-pick-unknown-target", "type-safety", /\bPick<\s*unknown\s*,/u, "`Pick<unknown, K>` targets `unknown`; specify a concrete object type."),
	defPass45Rule("no-ts-readonly-of-readonlyset", "type-safety", /\bReadonly<\s*ReadonlySet</u, "`ReadonlySet<T>` is already readonly; remove redundant `Readonly<...>` wrapper."),
	defPass45Rule("no-ts-readonly-of-readonlymap", "type-safety", /\bReadonly<\s*ReadonlyMap</u, "`ReadonlyMap<K, V>` is already readonly; remove redundant `Readonly<...>` wrapper."),
	defPass45Rule("no-ts-readonly-of-readonly-array-syntax", "type-safety", /\bReadonly<\s*readonly\s+/u, "`readonly T[]` is already readonly; remove redundant `Readonly<...>` wrapper."),
	defPass45Rule("no-ts-awaited-promise-never", "type-safety", /\bAwaited<\s*Promise<\s*never\s*>\s*>/u, "`Awaited<Promise<never>>` always evaluates to `never`.", "code", true),
	defPass45Rule("no-ts-nonnullable-null-undefined-union", "type-safety", /\bNonNullable<\s*(?:null\s*\|\s*undefined|undefined\s*\|\s*null)\s*>/u, "`NonNullable<null | undefined>` always evaluates to `never`.", "code", true),
	defPass45Rule("no-ts-exclude-disjoint-primitives", "type-safety", /\bExclude<\s*(?:string\s*,\s*(?:number|boolean)|number\s*,\s*(?:string|boolean)|boolean\s*,\s*(?:string|number))\s*>/u, "Excluding a disjoint primitive type is a no-op; use the first type directly.", "code", true),
	defPass45Rule("no-ts-keyof-unit-primitive", "type-safety", /\bkeyof\s+(?:null|undefined|void)\b/u, "`keyof null`, `keyof undefined`, and `keyof void` always evaluate to `never`.", "code", true),
	defPass45Rule("no-ts-extract-disjoint-primitives", "type-safety", /\bExtract<\s*(?:string\s*,\s*(?:number|boolean)|number\s*,\s*(?:string|boolean)|boolean\s*,\s*(?:string|number))\s*>/u, "Extracting between disjoint primitive types always evaluates to `never`.", "code", true),
	defPass45Rule("no-ts-awaited-promise-primitive", "type-safety", /\bAwaited<\s*Promise<\s*(?:string|number|boolean|null|undefined|void|symbol|bigint)\s*>\s*>/u, "`Awaited<Promise<primitive>>` simplifies directly to the inner primitive type.", "code", true),
	defPass45Rule("no-ts-partial-empty-object", "type-safety", /\bPartial<\s*\{\s*\}\s*>/u, "`Partial<{}>` is a no-op; use `{}` or a concrete interface.", "code", true),
	defPass45Rule("no-ts-required-empty-object", "type-safety", /\bRequired<\s*\{\s*\}\s*>/u, "`Required<{}>` is a no-op; use `{}` or a concrete interface.", "code", true),
	defPass45Rule("no-ts-readonly-empty-object", "type-safety", /\bReadonly<\s*\{\s*\}\s*>/u, "`Readonly<{}>` is a no-op; use `{}` or a concrete interface.", "code", true),
	defPass45Rule("no-const-number-lt-gt-self", "error-hygiene", /(?<![.\w$])(\d+)\s*(?:<=?|>=?)\s*\1(?![.\w$])/u, "Constant numeric self-comparison (`n < n` / `n <= n`) is always tautological."),
	defPass45Rule("no-const-instanceof-primitive-literal", "error-hygiene", /(?<![.\w$])(?:null|undefined|true|false|\d+)\s+instanceof\s+[A-Za-z_$][\w$]*/u, "Primitive literals are never instances of a constructor (`instanceof` is always `false`)."),
	defPass45Rule("no-const-boolean-equality-literal", "error-hygiene", /\b(?:true|false)\s*[!=]==\s*(?:true|false)\b/u, "Avoid constant boolean literal comparisons such as `true === false`."),
	defPass45Rule("no-const-null-undefined-strict-eq", "error-hygiene", /\b(?:null\s*[!=]==\s*undefined|undefined\s*[!=]==\s*null)\b/u, "`null === undefined` is always `false` (`null !== undefined` is always `true`)."),
	defPass45Rule("no-const-number-self-equality", "error-hygiene", /(?<![.\w$])(\d+)\s*[!=]==\s*\1(?![.\w$])/u, "Constant numeric self-equality (`0 === 0`, `1 !== 1`) is always tautological."),
	defPass45Rule("no-const-empty-string-equality", "error-hygiene", /['"]['"]\s*[!=]==\s*['"]['"]/u, "Constant empty-string equality (`'' === ''`) is always tautological.", "code-with-strings", false, true)
];
const PASS45_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-ts-omit-unknown-target": "Catches degenerate `Omit<unknown, K>` types",
	"no-ts-pick-unknown-target": "Catches degenerate `Pick<unknown, K>` types",
	"no-ts-readonly-of-readonlyset": "Removes redundant `Readonly<ReadonlySet<T>>` wrappers",
	"no-ts-readonly-of-readonlymap": "Removes redundant `Readonly<ReadonlyMap<K, V>>` wrappers",
	"no-ts-readonly-of-readonly-array-syntax": "Removes redundant `Readonly<readonly T[]>` wrappers",
	"no-ts-awaited-promise-never": "Simplifies `Awaited<Promise<never>>` to `never`",
	"no-ts-nonnullable-null-undefined-union": "Simplifies `NonNullable<null | undefined>` to `never`",
	"no-ts-exclude-disjoint-primitives": "Simplifies no-op disjoint `Exclude<A, B>` primitive types",
	"no-ts-keyof-unit-primitive": "Simplifies `keyof null|undefined|void` to `never`",
	"no-ts-extract-disjoint-primitives": "Simplifies disjoint `Extract<A, B>` primitive types to `never`",
	"no-ts-awaited-promise-primitive": "Simplifies `Awaited<Promise<primitive>>` directly to the primitive type",
	"no-ts-partial-empty-object": "Removes no-op `Partial<{}>` wrappers",
	"no-ts-required-empty-object": "Removes no-op `Required<{}>` wrappers",
	"no-ts-readonly-empty-object": "Removes no-op `Readonly<{}>` wrappers",
	"no-const-number-lt-gt-self": "Catches tautological numeric relational self-comparisons",
	"no-const-instanceof-primitive-literal": "Catches constant-false `literal instanceof Ctor` checks",
	"no-const-boolean-equality-literal": "Catches constant boolean literal equality expressions",
	"no-const-null-undefined-strict-eq": "Catches constant `null === undefined` / `null !== undefined` checks",
	"no-const-number-self-equality": "Catches tautological numeric equality self-comparisons",
	"no-const-empty-string-equality": "Catches tautological `'' === ''` constant comparisons"
});

function defPass46Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS46_SOURCE_INVARIANT_RULES = [
	defPass46Rule("no-promise-try-non-function-literal", "error-hygiene", /\bPromise\.try\s*\(\s*(?:null|undefined|\d+|true|false|['"][^'"\n]*['"])\s*[,)]/u, "`Promise.try()` requires a callable function; passing a literal always rejects with `TypeError`.", "code-with-strings"),
	defPass46Rule("no-queuemicrotask-non-function", "error-hygiene", /\bqueueMicrotask\s*\(\s*(?:null|undefined|\d+|['"][^'"\n]*['"])\s*\)/u, "`queueMicrotask()` requires a callback function (throws `TypeError` on literals).", "code-with-strings"),
	defPass46Rule("no-process-nexttick-non-function", "error-hygiene", /\bprocess\.nextTick\s*\(\s*(?:null|undefined|\d+|['"][^'"\n]*['"])\s*[,)]/u, "`process.nextTick()` requires a callback function (throws `TypeError` on literals).", "code-with-strings"),
	defPass46Rule("no-setimmediate-non-function", "error-hygiene", /\bsetImmediate\s*\(\s*(?:null|undefined|\d+|['"][^'"\n]*['"])\s*[,)]/u, "`setImmediate()` requires a callback function (throws `TypeError` on literals).", "code-with-strings"),
	defPass46Rule("no-json-stringify-nonfinite-literal", "v8-perf", /\bJSON\.stringify\s*\(\s*(?:NaN|-?Infinity)\s*\)/u, "`JSON.stringify(NaN)` / `JSON.stringify(Infinity)` always return `'null'`.", "code", true),
	defPass46Rule("no-json-parse-unclosed-bracket-literal", "error-hygiene", /\bJSON\.parse\s*\(\s*['"](?:\{|\[|\}|\])['"]\s*\)/u, "`JSON.parse('{')` / `JSON.parse('[')` always throws `SyntaxError`.", "code-with-strings"),
	defPass46Rule("no-regexp-escape-non-string-literal", "error-hygiene", /\bRegExp\.escape\s*\(\s*(?:null|undefined|\d+|true|false)\s*\)/u, "`RegExp.escape()` throws `TypeError` when passed a non-string literal."),
	defPass46Rule("no-error-iserror-new-error", "v8-perf", /\bError\.isError\s*\(\s*new\s+(?:Type|Range|Syntax|Reference)?Error\s*\(/u, "`Error.isError(new Error(...))` always returns `true`."),
	defPass46Rule("no-if-zero-literal-branch", "error-hygiene", /\bif\s*\(\s*0\s*\)\s*\{/u, "Remove unreachable `if (0) { ... }` dead code branch."),
	defPass46Rule("no-if-empty-string-literal-branch", "error-hygiene", /\bif\s*\(\s*['"]['"]\s*\)\s*\{/u, "Remove unreachable `if ('') { ... }` dead code branch.", "code-with-strings"),
	defPass46Rule("no-if-null-undefined-literal-branch", "error-hygiene", /\bif\s*\(\s*(?:null|undefined)\s*\)\s*\{/u, "Remove unreachable `if (null)` / `if (undefined)` dead code branch."),
	defPass46Rule("no-while-zero-literal-loop", "error-hygiene", /\bwhile\s*\(\s*0\s*\)\s*\{/u, "Remove unreachable `while (0) { ... }` dead loop."),
	defPass46Rule("no-while-null-undefined-loop", "error-hygiene", /\bwhile\s*\(\s*(?:null|undefined)\s*\)\s*\{/u, "Remove unreachable `while (null)` / `while (undefined)` dead loop."),
	defPass46Rule("no-throw-bigint-literal", "error-hygiene", /\bthrow\s+\d+n\b/u, "Do not throw a BigInt literal; throw an `Error` instance to preserve stack traces."),
	defPass46Rule("no-unused-new-headers-statement", "v8-perf", /^[ \t]*new\s+Headers\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new Headers()` allocation statement."),
	defPass46Rule("no-unused-new-urlsearchparams-stmt", "v8-perf", /^[ \t]*new\s+URLSearchParams\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new URLSearchParams()` allocation statement."),
	defPass46Rule("no-unused-new-formdata-statement", "v8-perf", /^[ \t]*new\s+FormData\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new FormData()` allocation statement."),
	defPass46Rule("no-unused-new-textencoder-statement", "v8-perf", /^[ \t]*new\s+TextEncoder\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new TextEncoder()` allocation statement."),
	defPass46Rule("no-unused-new-textdecoder-statement", "v8-perf", /^[ \t]*new\s+TextDecoder\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new TextDecoder()` allocation statement."),
	defPass46Rule("no-export-default-nan", "esm", /\bexport\s+default\s+NaN\b/u, "Avoid exporting `export default NaN`; export named symbols instead.")
];
const PASS46_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-promise-try-non-function-literal": "Prevents guaranteed `TypeError` rejection from `Promise.try(<literal>)`",
	"no-queuemicrotask-non-function": "Prevents `TypeError` from passing non-functions to `queueMicrotask()`",
	"no-process-nexttick-non-function": "Prevents `TypeError` from passing non-functions to `process.nextTick()`",
	"no-setimmediate-non-function": "Prevents `TypeError` from passing non-functions to `setImmediate()`",
	"no-json-stringify-nonfinite-literal": "Replaces constant `JSON.stringify(NaN|Infinity)` with `'null'`",
	"no-json-parse-unclosed-bracket-literal": "Prevents guaranteed `SyntaxError` from `JSON.parse('{'|'['|'}'|']')`",
	"no-regexp-escape-non-string-literal": "Prevents `TypeError` from non-string literals in `RegExp.escape()`",
	"no-error-iserror-new-error": "Eliminates tautological `Error.isError(new Error(...))` checks",
	"no-if-zero-literal-branch": "Eliminates dead `if (0)` branches",
	"no-if-empty-string-literal-branch": "Eliminates dead `if ('')` branches",
	"no-if-null-undefined-literal-branch": "Eliminates dead `if (null|undefined)` branches",
	"no-while-zero-literal-loop": "Eliminates dead `while (0)` loops",
	"no-while-null-undefined-loop": "Eliminates dead `while (null|undefined)` loops",
	"no-throw-bigint-literal": "Preserves stack traces by banning `throw <bigint>`",
	"no-unused-new-headers-statement": "Removes discarded `new Headers()` allocation statements",
	"no-unused-new-urlsearchparams-stmt": "Removes discarded `new URLSearchParams()` allocation statements",
	"no-unused-new-formdata-statement": "Removes discarded `new FormData()` allocation statements",
	"no-unused-new-textencoder-statement": "Removes discarded `new TextEncoder()` allocation statements",
	"no-unused-new-textdecoder-statement": "Removes discarded `new TextDecoder()` allocation statements",
	"no-export-default-nan": "Prevents meaningless `export default NaN` module exports"
});

function defPass47Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS47_SOURCE_INVARIANT_RULES = [
	defPass47Rule("no-url-createobjecturl-non-blob", "error-hygiene", /\bURL\.createObjectURL\s*\(\s*(?:null|undefined|\d+|['"][^'"\n]*['"])\s*\)/u, "`URL.createObjectURL()` requires a `Blob` or `MediaSource` (throws `TypeError` on literals).", "code-with-strings"),
	defPass47Rule("no-url-revokeobjecturl-empty", "v8-perf", /\bURL\.revokeObjectURL\s*\(\s*['"]['"]\s*\)/u, "`URL.revokeObjectURL('')` with an empty string is always a no-op.", "code-with-strings"),
	defPass47Rule("no-text-decoder-decode-empty-u8", "v8-perf", /\.decode\s*\(\s*new\s+Uint8Array\s*\(\s*0\s*\)\s*\)/u, "Avoid allocating `new Uint8Array(0)` just to pass to `TextDecoder.decode()`."),
	defPass47Rule("no-buffer-tojson-empty-alloc", "v8-perf", /\bBuffer\.alloc\s*\(\s*0\s*\)\.toJSON\s*\(\s*\)/u, "`Buffer.alloc(0).toJSON()` always returns `{ type: 'Buffer', data: [] }`."),
	defPass47Rule("no-buffer-from-empty-u8", "v8-perf", /\bBuffer\.from\s*\(\s*new\s+Uint8Array\s*\(\s*0\s*\)\s*\)/u, "Use `Buffer.alloc(0)` instead of `Buffer.from(new Uint8Array(0))`.", "code", true),
	defPass47Rule("no-buffer-from-empty-arraybuffer", "v8-perf", /\bBuffer\.from\s*\(\s*new\s+ArrayBuffer\s*\(\s*0\s*\)\s*\)/u, "Use `Buffer.alloc(0)` instead of `Buffer.from(new ArrayBuffer(0))`.", "code", true),
	defPass47Rule("no-fs-lchmod-empty-path", "error-hygiene", /\blchmod(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`lchmod('')` / `lchmodSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass47Rule("no-fs-lchown-empty-path", "error-hygiene", /\blchown(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`lchown('')` / `lchownSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass47Rule("no-fs-lutimes-empty-path", "error-hygiene", /\blutimes(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`lutimes('')` / `lutimesSync('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass47Rule("no-fs-symlink-empty-target", "error-hygiene", /\bsymlink(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`symlink('')` / `symlinkSync('')` with an empty target path is invalid.", "code-with-strings"),
	defPass47Rule("no-fs-realpath-native-empty", "error-hygiene", /\brealpath(?:Sync)?\.native\s*\(\s*['"]['"]\s*[,)]/u, "`realpathSync.native('')` always fails with `ENOENT`.", "code-with-strings"),
	defPass47Rule("no-fs-ftruncate-negative-len", "error-hygiene", /\bftruncate(?:Sync)?\s*\([^,\n]+,\s*-\d+\s*\)/u, "`ftruncate`/`ftruncateSync` with a negative length silently clamps to `0` bytes."),
	defPass47Rule("no-process-kill-nan-pid", "error-hygiene", /\bprocess\.kill\s*\(\s*NaN\b/u, "`process.kill(NaN)` throws or targets PID `0` (entire process group)."),
	defPass47Rule("no-process-dlopen-empty-path", "error-hygiene", /\bprocess\.dlopen\s*\([^,\n]+,\s*['"]['"]\s*[,)]/u, "`process.dlopen(module, '')` always fails to load an addon.", "code-with-strings"),
	defPass47Rule("no-util-format-empty-call", "v8-perf", /\butil\.format\s*\(\s*\)/u, "`util.format()` with no arguments always returns `''`.", "code", true),
	defPass47Rule("no-util-inspect-empty-call", "v8-perf", /\butil\.inspect\s*\(\s*\)/u, "`util.inspect()` with no arguments always returns `'undefined'`."),
	defPass47Rule("no-crypto-randomuuid-invalid-arg", "error-hygiene", /\brandomUUID\s*\(\s*(?:null|\d+|['"][^'"\n]*['"])\s*\)/u, "`randomUUID()` only accepts an optional options object (throws `ERR_INVALID_ARG_TYPE` on literals).", "code-with-strings"),
	defPass47Rule("no-crypto-getrandomvalues-empty-ta", "v8-perf", /\bgetRandomValues\s*\(\s*new\s+(?:Uint8|Uint16|Uint32|Int8|Int16|Int32)Array\s*\(\s*0\s*\)\s*\)/u, "Filling a zero-length TypedArray via `getRandomValues()` generates zero entropy."),
	defPass47Rule("no-path-tonamespacedpath-empty", "v8-perf", /\bpath\.(?:posix\.|win32\.)?toNamespacedPath\s*\(\s*['"]['"]\s*\)/u, "`path.toNamespacedPath('')` always returns `''`.", "code-with-strings", true),
	defPass47Rule("no-path-normalize-empty-string", "v8-perf", /\bpath\.(?:posix\.|win32\.)?normalize\s*\(\s*['"]['"]\s*\)/u, "`path.normalize('')` always returns `'.'`.", "code-with-strings", true)
];
const PASS47_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-url-createobjecturl-non-blob": "Prevents `TypeError` from non-Blob literals in `URL.createObjectURL()`",
	"no-url-revokeobjecturl-empty": "Removes no-op `URL.revokeObjectURL('')` calls",
	"no-text-decoder-decode-empty-u8": "Eliminates throwaway `new Uint8Array(0)` in `TextDecoder.decode()`",
	"no-buffer-tojson-empty-alloc": "Eliminates constant `Buffer.alloc(0).toJSON()` allocations",
	"no-buffer-from-empty-u8": "Replaces `Buffer.from(new Uint8Array(0))` with `Buffer.alloc(0)`",
	"no-buffer-from-empty-arraybuffer": "Replaces `Buffer.from(new ArrayBuffer(0))` with `Buffer.alloc(0)`",
	"no-fs-lchmod-empty-path": "Prevents guaranteed `ENOENT` from `lchmod('')`",
	"no-fs-lchown-empty-path": "Prevents guaranteed `ENOENT` from `lchown('')`",
	"no-fs-lutimes-empty-path": "Prevents guaranteed `ENOENT` from `lutimes('')`",
	"no-fs-symlink-empty-target": "Prevents invalid empty symlink target in `symlink('')`",
	"no-fs-realpath-native-empty": "Prevents guaranteed `ENOENT` from `realpathSync.native('')`",
	"no-fs-ftruncate-negative-len": "Prevents silent 0-byte truncation from negative `ftruncate()` lengths",
	"no-process-kill-nan-pid": "Prevents accidental process-group signals from `process.kill(NaN)`",
	"no-process-dlopen-empty-path": "Prevents guaranteed addon load failures from `process.dlopen(mod, '')`",
	"no-util-format-empty-call": "Replaces constant `util.format()` with `''`",
	"no-util-inspect-empty-call": "Eliminates constant `'undefined'` `util.inspect()` calls",
	"no-crypto-randomuuid-invalid-arg": "Prevents `ERR_INVALID_ARG_TYPE` from invalid `randomUUID()` arguments",
	"no-crypto-getrandomvalues-empty-ta": "Prevents zero-entropy `getRandomValues(new TypedArray(0))` calls",
	"no-path-tonamespacedpath-empty": "Replaces constant `path.toNamespacedPath('')` with `''`",
	"no-path-normalize-empty-string": "Replaces constant `path.normalize('')` with `'.'`"
});

function defPass48Rule(id, category, pattern, message, target = "code", allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS48_SOURCE_INVARIANT_RULES = [
	defPass48Rule("no-hardcoded-elevenlabs-api-key", "security", /['"]sk_[0-9a-f]{48}['"]/u, "Do not hardcode ElevenLabs API keys (`sk_*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-voyage-api-key", "security", /['"]pa-[A-Za-z0-9_-]{32,}['"]/u, "Do not hardcode Voyage AI API keys (`pa-*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-wandb-api-key", "security", /['"]wandb_v1_[A-Za-z0-9_-]{30,}['"]/u, "Do not hardcode Weights & Biases API tokens (`wandb_v1_*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-atlassian-api-token", "security", /['"]ATATT3xFfGF0[A-Za-z0-9_=-]{40,}['"]/u, "Do not hardcode Atlassian API tokens (`ATATT3xFfGF0*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-bitbucket-app-token", "security", /['"]ATBB[A-Za-z0-9_-]{30,}['"]/u, "Do not hardcode Bitbucket app passwords/tokens (`ATBB*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-asana-pat", "security", /['"]2\/\d{15,}\/\d{15,}:[0-9a-f]{32}['"]/u, "Do not hardcode Asana personal access tokens in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-airtable-pat", "security", /['"]pat[A-Za-z0-9]{14}\.[0-9a-f]{64}['"]/u, "Do not hardcode Airtable personal access tokens (`pat*.*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-postman-api-key", "security", /['"]PMAK-[0-9a-f]{24}-[0-9a-f]{34}['"]/u, "Do not hardcode Postman API keys (`PMAK-*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-hubspot-pat", "security", /['"]pat-(?:na1|eu1)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}['"]/u, "Do not hardcode HubSpot private app tokens (`pat-na1-*`/`pat-eu1-*`) in source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-intercom-token", "security", /['"]dG9r:[0-9a-f]{40,}['"]/u, "Do not hardcode Intercom access tokens (`dG9r:*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-clickup-token", "security", /['"]pk_\d{6,}_[A-Z0-9]{32}['"]/u, "Do not hardcode ClickUp personal tokens (`pk_*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-launchdarkly-sdk-key", "security", /['"]sdk-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}['"]/u, "Do not hardcode LaunchDarkly SDK keys (`sdk-*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-dropbox-access-token", "security", /['"]sl\.[A-Za-z0-9_-]{80,}['"]/u, "Do not hardcode Dropbox access tokens (`sl.*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-typeform-pat", "security", /['"]tfp_[A-Za-z0-9_-]{40,}['"]/u, "Do not hardcode Typeform personal access tokens (`tfp_*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-mapbox-secret-token", "security", /['"]sk\.eyJ[A-Za-z0-9_-]{40,}['"]/u, "Do not hardcode Mapbox secret tokens (`sk.eyJ*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-plaid-prod-token", "security", /['"]access-production-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}['"]/u, "Do not hardcode Plaid production access tokens (`access-production-*`) in source.", "code-with-strings", true),
	defPass48Rule("no-hardcoded-aws-bedrock-api-key", "security", /['"]ABSK[A-Za-z0-9+/=]{32,}['"]/u, "Do not hardcode AWS Bedrock API keys (`ABSK*`) in committed source.", "code-with-strings", true),
	defPass48Rule("no-aws-imds-ipv6-endpoint", "security", /['"]http:\/\/\[fd00:ec2::254\]/u, "Avoid hardcoding AWS EC2 IPv6 metadata SSRF endpoint `http://[fd00:ec2::254]`.", "code-with-strings", true),
	defPass48Rule("no-alibaba-metadata-http-endpoint", "security", /['"]http:\/\/100\.100\.100\.200\b/u, "Avoid hardcoding Alibaba Cloud metadata SSRF endpoint `http://100.100.100.200`.", "code-with-strings", true),
	defPass48Rule("no-plaintext-telnet-url", "security", /['"]telnet:\/\/[A-Za-z0-9.-]+/u, "Avoid insecure plaintext `telnet://` endpoints; use SSH or TLS.", "code-with-strings", true)
];
const PASS48_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-hardcoded-elevenlabs-api-key": "Blocks hardcoded ElevenLabs API keys from entering source",
	"no-hardcoded-voyage-api-key": "Blocks hardcoded Voyage AI API keys from entering source",
	"no-hardcoded-wandb-api-key": "Blocks hardcoded Weights & Biases API tokens from entering source",
	"no-hardcoded-atlassian-api-token": "Blocks hardcoded Atlassian API tokens from entering source",
	"no-hardcoded-bitbucket-app-token": "Blocks hardcoded Bitbucket tokens from entering source",
	"no-hardcoded-asana-pat": "Blocks hardcoded Asana PATs from entering source",
	"no-hardcoded-airtable-pat": "Blocks hardcoded Airtable PATs from entering source",
	"no-hardcoded-postman-api-key": "Blocks hardcoded Postman API keys from entering source",
	"no-hardcoded-hubspot-pat": "Blocks hardcoded HubSpot private app tokens from entering source",
	"no-hardcoded-intercom-token": "Blocks hardcoded Intercom access tokens from entering source",
	"no-hardcoded-clickup-token": "Blocks hardcoded ClickUp personal tokens from entering source",
	"no-hardcoded-launchdarkly-sdk-key": "Blocks hardcoded LaunchDarkly SDK keys from entering source",
	"no-hardcoded-dropbox-access-token": "Blocks hardcoded Dropbox access tokens from entering source",
	"no-hardcoded-typeform-pat": "Blocks hardcoded Typeform PATs from entering source",
	"no-hardcoded-mapbox-secret-token": "Blocks hardcoded Mapbox secret tokens from entering source",
	"no-hardcoded-plaid-prod-token": "Blocks hardcoded Plaid production tokens from entering source",
	"no-hardcoded-aws-bedrock-api-key": "Blocks hardcoded AWS Bedrock API keys from entering source",
	"no-aws-imds-ipv6-endpoint": "Blocks hardcoded AWS EC2 IPv6 IMDS SSRF URLs in source",
	"no-alibaba-metadata-http-endpoint": "Blocks hardcoded Alibaba Cloud IMDS SSRF URLs in source",
	"no-plaintext-telnet-url": "Blocks insecure plaintext `telnet://` endpoints in source"
});

function defPass49Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS49_SOURCE_INVARIANT_RULES = [
	defPass49Rule("no-array-from-empty-set", "v8-perf", /\bArray\.from\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/u, "`Array.from(new Set())` always allocates an empty `[]`.", "code", true),
	defPass49Rule("no-array-from-empty-map", "v8-perf", /\bArray\.from\s*\(\s*new\s+Map\s*\(\s*\)\s*\)/u, "`Array.from(new Map())` always allocates an empty `[]`.", "code", true),
	defPass49Rule("no-spread-empty-array-literal", "v8-perf", /\[\s*\.\.\.\s*\[\s*\]\s*\]/u, "Use `[]` instead of spreading a throwaway empty array `[...[]]`.", "code", true),
	defPass49Rule("no-spread-empty-object-literal", "v8-perf", /\{\s*\.\.\.\s*\{\s*\}\s*\}/u, "Use `{}` instead of spreading a throwaway empty object `{ ...{} }`.", "code", true),
	defPass49Rule("no-object-fromentries-empty-map", "v8-perf", /\bObject\.fromEntries\s*\(\s*new\s+Map\s*\(\s*\)\s*\)/u, "`Object.fromEntries(new Map())` always allocates an empty `{}`.", "code", true),
	defPass49Rule("no-new-set-from-empty-set", "v8-perf", /\bnew\s+Set\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/u, "Use `new Set()` instead of nesting `new Set(new Set())`.", "code", true),
	defPass49Rule("no-new-map-from-empty-map", "v8-perf", /\bnew\s+Map\s*\(\s*new\s+Map\s*\(\s*\)\s*\)/u, "Use `new Map()` instead of nesting `new Map(new Map())`.", "code", true),
	defPass49Rule("no-math-abs-positive-literal", "v8-perf", /\bMath\.abs\s*\(\s*[1-9]\d*(?:\.\d+)?\s*\)/u, "Replace constant `Math.abs(n)` on a positive literal with `n`.", "code", true),
	defPass49Rule("no-math-log-e-literal", "v8-perf", /\bMath\.log\s*\(\s*Math\.E\s*\)/u, "`Math.log(Math.E)` is always constant `1`.", "code", true),
	defPass49Rule("no-math-hypot-zero-zero", "v8-perf", /\bMath\.hypot\s*\(\s*0\s*,\s*0\s*\)/u, "`Math.hypot(0, 0)` is always constant `0`.", "code", true),
	defPass49Rule("no-math-atan2-zero-zero", "v8-perf", /\bMath\.atan2\s*\(\s*0\s*,\s*0\s*\)/u, "`Math.atan2(0, 0)` is always constant `0`.", "code", true),
	defPass49Rule("no-math-imul-one-arg", "v8-perf", /\bMath\.imul\s*\(\s*(?:1\s*,\s*[A-Za-z_$][\w$]*|[A-Za-z_$][\w$]*\s*,\s*1)\s*\)/u, "Avoid obscure `Math.imul(x, 1)` 32-bit identity multiplication."),
	defPass49Rule("no-math-log1p-neg-one", "error-hygiene", /\bMath\.log1p\s*\(\s*-1\s*\)/u, "`Math.log1p(-1)` always evaluates to `-Infinity`."),
	defPass49Rule("no-math-log-zero-literal", "error-hygiene", /\bMath\.(?:log|log2|log10)\s*\(\s*0\s*\)/u, "`Math.log(0)` / `log2(0)` / `log10(0)` always evaluate to `-Infinity`."),
	defPass49Rule("no-number-isinteger-number-nan", "v8-perf", /\bNumber\.(?:isInteger|isSafeInteger)\s*\(\s*Number\.NaN\s*\)/u, "`Number.isInteger(Number.NaN)` / `isSafeInteger(Number.NaN)` always return `false`.", "code", true),
	defPass49Rule("no-number-isfinite-number-infinity", "v8-perf", /\bNumber\.isFinite\s*\(\s*Number\.(?:POSITIVE|NEGATIVE)_INFINITY\s*\)/u, "`Number.isFinite(Number.POSITIVE_INFINITY|NEGATIVE_INFINITY)` always returns `false`.", "code", true),
	defPass49Rule("no-string-raw-empty-raw-array", "v8-perf", /\bString\.raw\s*\(\s*\{\s*raw\s*:\s*\[\s*\]\s*\}\s*\)/u, "`String.raw({ raw: [] })` always returns `''`.", "code", true),
	defPass49Rule("no-string-match-empty-receiver", "v8-perf", /['"]['"]\.match\s*\(/u, "Avoid calling `.match()` on constant empty string `''`.", "code-with-strings", false, true),
	defPass49Rule("no-string-search-empty-receiver", "v8-perf", /['"]['"]\.search\s*\(/u, "Avoid calling `.search()` on constant empty string `''`.", "code-with-strings", false, true),
	defPass49Rule("no-string-tolocalecase-empty-receiver", "v8-perf", /['"]['"]\.toLocale(?:Lower|Upper)Case\s*\(\s*\)/u, "Calling `.toLocaleLowerCase()`/`.toLocaleUpperCase()` on `''` is always a no-op.", "code-with-strings", false, true)
];
const PASS49_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-array-from-empty-set": "Replaces `Array.from(new Set())` with `[]`",
	"no-array-from-empty-map": "Replaces `Array.from(new Map())` with `[]`",
	"no-spread-empty-array-literal": "Replaces `[...[]]` with literal `[]`",
	"no-spread-empty-object-literal": "Replaces `{ ...{} }` with literal `{}`",
	"no-object-fromentries-empty-map": "Replaces `Object.fromEntries(new Map())` with `{}`",
	"no-new-set-from-empty-set": "Removes nested `new Set(new Set())` allocation",
	"no-new-map-from-empty-map": "Removes nested `new Map(new Map())` allocation",
	"no-math-abs-positive-literal": "Replaces constant `Math.abs(n)` with literal `n`",
	"no-math-log-e-literal": "Replaces constant `Math.log(Math.E)` with `1`",
	"no-math-hypot-zero-zero": "Replaces constant `Math.hypot(0, 0)` with `0`",
	"no-math-atan2-zero-zero": "Replaces constant `Math.atan2(0, 0)` with `0`",
	"no-math-imul-one-arg": "Removes obscure `Math.imul(x, 1)` identity multiplications",
	"no-math-log1p-neg-one": "Catches guaranteed `-Infinity` in `Math.log1p(-1)`",
	"no-math-log-zero-literal": "Catches guaranteed `-Infinity` in `Math.log(0)` / `log2(0)` / `log10(0)`",
	"no-number-isinteger-number-nan": "Replaces constant `Number.isInteger(Number.NaN)` with `false`",
	"no-number-isfinite-number-infinity": "Replaces constant `Number.isFinite(Number.*_INFINITY)` with `false`",
	"no-string-raw-empty-raw-array": "Replaces constant `String.raw({ raw: [] })` with `''`",
	"no-string-match-empty-receiver": "Eliminates trivial `.match()` calls on constant `''`",
	"no-string-search-empty-receiver": "Eliminates trivial `.search()` calls on constant `''`",
	"no-string-tolocalecase-empty-receiver": "Eliminates no-op locale case conversions on constant `''`"
});

function defPass50Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS50_SOURCE_INVARIANT_RULES = [
	defPass50Rule("no-ts-omit-empty-object", "type-safety", /\bOmit<\s*\{\s*\}\s*,/u, "`Omit<{}, K>` targets an empty object type; specify a concrete interface."),
	defPass50Rule("no-ts-pick-empty-object", "type-safety", /\bPick<\s*\{\s*\}\s*,/u, "`Pick<{}, K>` targets an empty object type; specify a concrete interface."),
	defPass50Rule("no-ts-nonnullable-empty-object", "type-safety", /\bNonNullable<\s*\{\s*\}\s*>/u, "`NonNullable<{}>` is a no-op; use `{}` or a concrete type.", "code", true),
	defPass50Rule("no-ts-awaited-empty-object", "type-safety", /\bAwaited<\s*\{\s*\}\s*>/u, "`Awaited<{}>` is a no-op; use `{}` directly.", "code", true),
	defPass50Rule("no-ts-noinfer-empty-object", "type-safety", /\bNoInfer<\s*\{\s*\}\s*>/u, "Remove redundant `NoInfer<{}>` wrapper around an empty object type."),
	defPass50Rule("no-ts-return-type-unknown", "type-safety", /\bReturnType<\s*unknown\s*>/u, "`ReturnType<unknown>` fails the function constraint; pass a concrete function type."),
	defPass50Rule("no-ts-parameters-unknown", "type-safety", /\bParameters<\s*unknown\s*>/u, "`Parameters<unknown>` fails the function constraint; pass a concrete function type."),
	defPass50Rule("no-ts-constructor-parameters-unknown", "type-safety", /\bConstructorParameters<\s*unknown\s*>/u, "`ConstructorParameters<unknown>` fails the constructor constraint; pass a concrete constructor type."),
	defPass50Rule("no-ts-instance-type-unknown", "type-safety", /\bInstanceType<\s*unknown\s*>/u, "`InstanceType<unknown>` fails the constructor constraint; pass a concrete constructor type."),
	defPass50Rule("no-ts-this-parameter-type-unknown", "type-safety", /\bThisParameterType<\s*unknown\s*>/u, "`ThisParameterType<unknown>` always evaluates to `unknown`.", "code", true),
	defPass50Rule("no-ts-omit-this-parameter-unknown", "type-safety", /\bOmitThisParameter<\s*unknown\s*>/u, "`OmitThisParameter<unknown>` always evaluates to `unknown`.", "code", true),
	defPass50Rule("no-ts-uppercase-unknown", "type-safety", /\bUppercase<\s*unknown\s*>/u, "`Uppercase<unknown>` fails the `string` constraint; pass a string type."),
	defPass50Rule("no-ts-lowercase-unknown", "type-safety", /\bLowercase<\s*unknown\s*>/u, "`Lowercase<unknown>` fails the `string` constraint; pass a string type."),
	defPass50Rule("no-ts-capitalize-unknown", "type-safety", /\bCapitalize<\s*unknown\s*>/u, "`Capitalize<unknown>` fails the `string` constraint; pass a string type."),
	defPass50Rule("no-ts-uncapitalize-unknown", "type-safety", /\bUncapitalize<\s*unknown\s*>/u, "`Uncapitalize<unknown>` fails the `string` constraint; pass a string type."),
	defPass50Rule("no-ts-awaited-unknown", "type-safety", /\bAwaited<\s*unknown\s*>/u, "`Awaited<unknown>` always evaluates to `unknown`.", "code", true),
	defPass50Rule("no-ts-readonlyarray-of-void", "type-safety", /\bReadonlyArray<\s*void\s*>/u, "Avoid `ReadonlyArray<void>`; model explicit element types or omit the array."),
	defPass50Rule("no-const-bigint-self-equality", "error-hygiene", /(?<![.\w$])(\d+n)\s*[!=]==\s*\1(?![.\w$])/u, "Constant BigInt self-equality (`0n === 0n`) is always tautological."),
	defPass50Rule("no-const-bigint-lt-gt-self", "error-hygiene", /(?<![.\w$])(\d+n)\s*(?:<=?|>=?)\s*\1(?![.\w$])/u, "Constant BigInt relational self-comparison (`0n < 0n`) is always tautological."),
	defPass50Rule("no-in-operator-primitive-rhs", "error-hygiene", /['"][^'"\n]+['"]\s+in\s+(?:null|undefined|\d+|true|false)\b/u, "Using the `in` operator on a primitive literal (`'k' in null`) always throws `TypeError`.", "code-with-strings", false, true)
];
const PASS50_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-ts-omit-empty-object": "Catches degenerate `Omit<{}, K>` types",
	"no-ts-pick-empty-object": "Catches degenerate `Pick<{}, K>` types",
	"no-ts-nonnullable-empty-object": "Removes no-op `NonNullable<{}>` wrappers",
	"no-ts-awaited-empty-object": "Removes no-op `Awaited<{}>` wrappers",
	"no-ts-noinfer-empty-object": "Removes redundant `NoInfer<{}>` wrappers",
	"no-ts-return-type-unknown": "Catches invalid `ReturnType<unknown>` constraint errors",
	"no-ts-parameters-unknown": "Catches invalid `Parameters<unknown>` constraint errors",
	"no-ts-constructor-parameters-unknown": "Catches invalid `ConstructorParameters<unknown>` constraint errors",
	"no-ts-instance-type-unknown": "Catches invalid `InstanceType<unknown>` constraint errors",
	"no-ts-this-parameter-type-unknown": "Simplifies `ThisParameterType<unknown>` to `unknown`",
	"no-ts-omit-this-parameter-unknown": "Simplifies `OmitThisParameter<unknown>` to `unknown`",
	"no-ts-uppercase-unknown": "Catches invalid `Uppercase<unknown>` constraint errors",
	"no-ts-lowercase-unknown": "Catches invalid `Lowercase<unknown>` constraint errors",
	"no-ts-capitalize-unknown": "Catches invalid `Capitalize<unknown>` constraint errors",
	"no-ts-uncapitalize-unknown": "Catches invalid `Uncapitalize<unknown>` constraint errors",
	"no-ts-awaited-unknown": "Simplifies `Awaited<unknown>` to `unknown`",
	"no-ts-readonlyarray-of-void": "Flags meaningless `ReadonlyArray<void>` types",
	"no-const-bigint-self-equality": "Catches tautological BigInt self-equality checks",
	"no-const-bigint-lt-gt-self": "Catches tautological BigInt relational self-comparisons",
	"no-in-operator-primitive-rhs": "Prevents guaranteed `TypeError` from `in` operator on primitive literals"
});

function defPass51Rule(id, category, pattern, message, target = "code") {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS51_SOURCE_INVARIANT_RULES = [
	defPass51Rule("no-iterator-from-empty-string", "v8-perf", /\bIterator\.from\s*\(\s*['"]['"]\s*\)/u, "Avoid allocating a dead empty iterator via `Iterator.from('')`.", "code-with-strings"),
	defPass51Rule("no-iterator-from-empty-set", "v8-perf", /\bIterator\.from\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/u, "Avoid allocating a dead empty iterator via `Iterator.from(new Set())`."),
	defPass51Rule("no-iterator-from-empty-map", "v8-perf", /\bIterator\.from\s*\(\s*new\s+Map\s*\(\s*\)\s*\)/u, "Avoid allocating a dead empty iterator via `Iterator.from(new Map())`."),
	defPass51Rule("no-set-issubsetof-self-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)\.isSubsetOf\s*\(\s*\1\s*\)/u, "`s.isSubsetOf(s)` comparing a Set to itself always returns `true`."),
	defPass51Rule("no-set-issupersetof-self-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)\.isSupersetOf\s*\(\s*\1\s*\)/u, "`s.isSupersetOf(s)` comparing a Set to itself always returns `true`."),
	defPass51Rule("no-set-difference-self-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)\.(?:difference|symmetricDifference)\s*\(\s*\1\s*\)/u, "`s.difference(s)` and `s.symmetricDifference(s)` always yield an empty Set."),
	defPass51Rule("no-set-union-intersection-self-ident", "v8-perf", /(?<![.\w$])([A-Za-z_$][\w$]*)\.(?:union|intersection)\s*\(\s*\1\s*\)/u, "`s.union(s)` / `s.intersection(s)` with identical operands is a redundant copy."),
	defPass51Rule("no-set-isdisjointfrom-self-ident", "error-hygiene", /(?<![.\w$])([A-Za-z_$][\w$]*)\.isDisjointFrom\s*\(\s*\1\s*\)/u, "`s.isDisjointFrom(s)` is equivalent to `s.size === 0`."),
	defPass51Rule("no-array-from-async-empty-set", "v8-perf", /\bArray\.fromAsync\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/u, "`Array.fromAsync(new Set())` always resolves to `[]`."),
	defPass51Rule("no-array-from-async-empty-map", "v8-perf", /\bArray\.fromAsync\s*\(\s*new\s+Map\s*\(\s*\)\s*\)/u, "`Array.fromAsync(new Map())` always resolves to `[]`."),
	defPass51Rule("no-object-groupby-empty-string", "v8-perf", /\bObject\.groupBy\s*\(\s*['"]['"]\s*,/u, "`Object.groupBy('', fn)` always returns `{ __proto__: null }`.", "code-with-strings"),
	defPass51Rule("no-map-groupby-empty-string", "v8-perf", /\bMap\.groupBy\s*\(\s*['"]['"]\s*,/u, "`Map.groupBy('', fn)` always returns an empty `Map`.", "code-with-strings"),
	defPass51Rule("no-object-groupby-empty-set", "v8-perf", /\bObject\.groupBy\s*\(\s*new\s+Set\s*\(\s*\)\s*,/u, "`Object.groupBy(new Set(), fn)` always returns `{ __proto__: null }`."),
	defPass51Rule("no-map-groupby-empty-set", "v8-perf", /\bMap\.groupBy\s*\(\s*new\s+Set\s*\(\s*\)\s*,/u, "`Map.groupBy(new Set(), fn)` always returns an empty `Map`."),
	defPass51Rule("no-unused-new-blob-statement", "v8-perf", /^[ \t]*new\s+Blob\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new Blob()` allocation statement."),
	defPass51Rule("no-unused-new-readable-stream-stmt", "v8-perf", /^[ \t]*new\s+ReadableStream\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new ReadableStream()` allocation statement."),
	defPass51Rule("no-unused-new-writable-stream-stmt", "v8-perf", /^[ \t]*new\s+WritableStream\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new WritableStream()` allocation statement."),
	defPass51Rule("no-unused-new-transform-stream-stmt", "v8-perf", /^[ \t]*new\s+TransformStream\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new TransformStream()` allocation statement."),
	defPass51Rule("no-unused-new-event-target-stmt", "v8-perf", /^[ \t]*new\s+EventTarget\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new EventTarget()` allocation statement."),
	defPass51Rule("no-export-default-infinity", "esm", /\bexport\s+default\s+-?Infinity\b/u, "Avoid exporting `export default Infinity`; export named symbols instead.")
];
const PASS51_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-iterator-from-empty-string": "Eliminates dead `Iterator.from('')` empty iterator allocations",
	"no-iterator-from-empty-set": "Eliminates dead `Iterator.from(new Set())` empty iterator allocations",
	"no-iterator-from-empty-map": "Eliminates dead `Iterator.from(new Map())` empty iterator allocations",
	"no-set-issubsetof-self-ident": "Catches tautological `s.isSubsetOf(s)` self-checks",
	"no-set-issupersetof-self-ident": "Catches tautological `s.isSupersetOf(s)` self-checks",
	"no-set-difference-self-ident": "Catches always-empty `s.difference(s)` / `symmetricDifference(s)` calls",
	"no-set-union-intersection-self-ident": "Eliminates redundant `s.union(s)` / `s.intersection(s)` self-copies",
	"no-set-isdisjointfrom-self-ident": "Simplifies obscure `s.isDisjointFrom(s)` to `s.size === 0`",
	"no-array-from-async-empty-set": "Eliminates dead `Array.fromAsync(new Set())` allocations",
	"no-array-from-async-empty-map": "Eliminates dead `Array.fromAsync(new Map())` allocations",
	"no-object-groupby-empty-string": "Eliminates dead `Object.groupBy('', fn)` calls",
	"no-map-groupby-empty-string": "Eliminates dead `Map.groupBy('', fn)` calls",
	"no-object-groupby-empty-set": "Eliminates dead `Object.groupBy(new Set(), fn)` calls",
	"no-map-groupby-empty-set": "Eliminates dead `Map.groupBy(new Set(), fn)` calls",
	"no-unused-new-blob-statement": "Removes discarded `new Blob()` allocation statements",
	"no-unused-new-readable-stream-stmt": "Removes discarded `new ReadableStream()` allocation statements",
	"no-unused-new-writable-stream-stmt": "Removes discarded `new WritableStream()` allocation statements",
	"no-unused-new-transform-stream-stmt": "Removes discarded `new TransformStream()` allocation statements",
	"no-unused-new-event-target-stmt": "Removes discarded `new EventTarget()` allocation statements",
	"no-export-default-infinity": "Prevents meaningless `export default Infinity` module exports"
});

function defPass52Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS52_SOURCE_INVARIANT_RULES = [
	defPass52Rule("no-buffer-from-empty-buffer-alloc", "v8-perf", /\bBuffer\.from\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\)/u, "Use `Buffer.alloc(0)` directly instead of copying `Buffer.from(Buffer.alloc(0))`.", "code", true),
	defPass52Rule("no-buffer-alloc-zero-search", "v8-perf", /\bBuffer\.alloc\s*\(\s*0\s*\)\.(?:indexOf|lastIndexOf|includes)\s*\(/u, "Searching an empty `Buffer.alloc(0)` always returns `-1` or `false`."),
	defPass52Rule("no-buffer-alloc-zero-swap", "v8-perf", /\bBuffer\.alloc\s*\(\s*0\s*\)\.swap(?:16|32|64)\s*\(\s*\)/u, "Calling `.swap16()`/`.swap32()`/`.swap64()` on `Buffer.alloc(0)` is always a no-op."),
	defPass52Rule("no-buffer-alloc-zero-copy", "v8-perf", /\bBuffer\.alloc\s*\(\s*0\s*\)\.copy\s*\(/u, "Calling `.copy()` on `Buffer.alloc(0)` always copies `0` bytes."),
	defPass52Rule("no-fs-negative-fd-ops", "error-hygiene", /\b(?:fstat|fsync|fdatasync|fchmod|fchown|futimes|close)(?:Sync)?\s*\(\s*-\d+\s*[,)]/u, "Passing a negative file descriptor literal always fails with `EBADF` or `ERR_OUT_OF_RANGE`."),
	defPass52Rule("no-url-searchparams-empty-tostring", "v8-perf", /\bnew\s+URLSearchParams\s*\(\s*\)\.toString\s*\(\s*\)/u, "`new URLSearchParams().toString()` always evaluates to `''`.", "code", true),
	defPass52Rule("no-url-searchparams-empty-lookup", "v8-perf", /\bnew\s+URLSearchParams\s*\(\s*\)\.(?:get|has|getAll)\s*\(/u, "Querying a freshly allocated empty `new URLSearchParams()` always misses."),
	defPass52Rule("no-path-relative-empty-empty", "v8-perf", /\bpath\.(?:posix\.|win32\.)?relative\s*\(\s*['"]['"]\s*,\s*['"]['"]\s*\)/u, "`path.relative('', '')` always evaluates to `''`.", "code-with-strings", true),
	defPass52Rule("no-zlib-crc32-empty-buffer", "v8-perf", /\bcrc32\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\)/u, "`crc32(Buffer.alloc(0))` always evaluates to `0`.", "code", true),
	defPass52Rule("no-crypto-oneshot-hash-empty-algo", "error-hygiene", /\bcrypto\.hash\s*\(\s*['"]['"]\s*,/u, "`crypto.hash('', data)` with an empty algorithm always throws.", "code-with-strings"),
	defPass52Rule("no-util-isdeepstrictequal-self-ident", "error-hygiene", /\bisDeepStrictEqual\s*\(\s*([A-Za-z_$][\w$]*)\s*,\s*\1\s*\)/u, "`isDeepStrictEqual(x, x)` comparing an identifier to itself is always `true`."),
	defPass52Rule("no-util-types-check-primitive-lit", "error-hygiene", /\butil\.types\.is(?:Date|RegExp|Promise|Map|Set|Uint8Array|ArrayBuffer|DataView|Proxy|WeakMap|WeakSet)\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*\)/u, "`util.types.is*()` on a primitive literal is always `false`.", "code-with-strings"),
	defPass52Rule("no-events-geteventlisteners-non-emitter", "error-hygiene", /\bgetEventListeners\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`getEventListeners()` requires an `EventEmitter` or `EventTarget` (throws on primitives).", "code-with-strings"),
	defPass52Rule("no-events-once-empty-event-name", "error-hygiene", /\bevents\.once\s*\([^,\n]+,\s*['"]['"]\s*[,)]/u, "Avoid awaiting `events.once(emitter, '')` with an empty event name.", "code-with-strings"),
	defPass52Rule("no-events-on-empty-event-name", "error-hygiene", /\bevents\.on\s*\([^,\n]+,\s*['"]['"]\s*[,)]/u, "Avoid iterating `events.on(emitter, '')` with an empty event name.", "code-with-strings"),
	defPass52Rule("no-zlib-sync-empty-buffer-alloc", "v8-perf", /\b(?:gzip|gunzip|deflate|inflate|brotliCompress|brotliDecompress)Sync\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\)/u, "Avoid running synchronous zlib compression/decompression on a constant empty `Buffer.alloc(0)`."),
	defPass52Rule("no-process-hrtime-bigint-negative-cmp", "error-hygiene", /\bprocess\.hrtime\.bigint\s*\(\s*\)\s*<\s*0n\b/u, "`process.hrtime.bigint() < 0n` is always `false` for monotonic nanosecond timestamps."),
	defPass52Rule("no-performance-now-negative-cmp", "error-hygiene", /\bperformance\.now\s*\(\s*\)\s*<\s*0(?![.\d])/u, "`performance.now() < 0` is always `false` for monotonic millisecond timestamps."),
	defPass52Rule("no-date-now-negative-cmp", "error-hygiene", /\bDate\.now\s*\(\s*\)\s*<\s*0(?![.\d])/u, "`Date.now() < 0` is always `false` on post-1970 wall clocks."),
	defPass52Rule("no-os-uptime-memory-negative-cmp", "error-hygiene", /\bos\.(?:uptime|freemem|totalmem)\s*\(\s*\)\s*<\s*0(?![.\d])/u, "`os.uptime()` / `os.freemem()` / `os.totalmem()` are never negative.")
];
const PASS52_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-buffer-from-empty-buffer-alloc": "Replaces redundant `Buffer.from(Buffer.alloc(0))` with `Buffer.alloc(0)`",
	"no-buffer-alloc-zero-search": "Eliminates guaranteed-miss searches on `Buffer.alloc(0)`",
	"no-buffer-alloc-zero-swap": "Eliminates no-op byte swaps on `Buffer.alloc(0)`",
	"no-buffer-alloc-zero-copy": "Eliminates zero-byte copies from `Buffer.alloc(0)`",
	"no-fs-negative-fd-ops": "Prevents guaranteed `EBADF` from negative file descriptors",
	"no-url-searchparams-empty-tostring": "Replaces constant `new URLSearchParams().toString()` with `''`",
	"no-url-searchparams-empty-lookup": "Eliminates guaranteed-miss lookups on empty `new URLSearchParams()`",
	"no-path-relative-empty-empty": "Replaces constant `path.relative('', '')` with `''`",
	"no-zlib-crc32-empty-buffer": "Replaces constant `crc32(Buffer.alloc(0))` with `0`",
	"no-crypto-oneshot-hash-empty-algo": "Prevents guaranteed errors from `crypto.hash('', data)`",
	"no-util-isdeepstrictequal-self-ident": "Catches tautological `isDeepStrictEqual(x, x)` self-checks",
	"no-util-types-check-primitive-lit": "Catches always-false `util.types.is*()` checks on primitive literals",
	"no-events-geteventlisteners-non-emitter": "Prevents `TypeError` from primitive targets in `getEventListeners()`",
	"no-events-once-empty-event-name": "Prevents dead `events.once(emitter, '')` listeners",
	"no-events-on-empty-event-name": "Prevents dead `events.on(emitter, '')` async iterators",
	"no-zlib-sync-empty-buffer-alloc": "Avoids synchronous zlib calls on constant `Buffer.alloc(0)`",
	"no-process-hrtime-bigint-negative-cmp": "Catches impossible `process.hrtime.bigint() < 0n` comparisons",
	"no-performance-now-negative-cmp": "Catches impossible `performance.now() < 0` comparisons",
	"no-date-now-negative-cmp": "Catches impossible `Date.now() < 0` comparisons",
	"no-os-uptime-memory-negative-cmp": "Catches impossible negative comparisons on `os.uptime`/`freemem`/`totalmem`"
});

function defPass53Rule(id, category, pattern, message, target = "code", allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS53_SOURCE_INVARIANT_RULES = [
	defPass53Rule("no-hardcoded-brevo-api-key", "security", /['"]xkeysib-[0-9a-f]{64}-[A-Za-z0-9]{16}['"]/u, "Do not hardcode Brevo/Sendinblue API keys (`xkeysib-*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-linear-oauth-token", "security", /['"]lin_oauth_[0-9a-f]{64}['"]/u, "Do not hardcode Linear OAuth tokens (`lin_oauth_*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-nuget-api-key", "security", /['"]oy2[a-z0-9]{43}['"]/u, "Do not hardcode NuGet API keys (`oy2*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-crates-io-token", "security", /['"]cio[A-Za-z0-9]{32}['"]/u, "Do not hardcode Crates.io registry tokens (`cio*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-clojars-deploy-token", "security", /['"]CLOJARS_[0-9a-f]{60}['"]/u, "Do not hardcode Clojars deploy tokens (`CLOJARS_*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-fly-io-token", "security", /['"](?:fo1_[A-Za-z0-9_-]{40,}|fm1[ar]_[A-Za-z0-9+/=]{40,})['"]/u, "Do not hardcode Fly.io API/macaroon tokens (`fo1_*`/`fm1*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-vercel-blob-rw-token", "security", /['"]vercel_blob_rw_[A-Za-z0-9]{8,}_[A-Za-z0-9]{20,}['"]/u, "Do not hardcode Vercel Blob read-write tokens (`vercel_blob_rw_*`) in source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-sonarqube-token", "security", /['"]sq[upa]_[0-9a-f]{40}['"]/u, "Do not hardcode SonarQube/SonarCloud tokens (`squ_*`/`sqp_*`/`sqa_*`) in source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-readme-api-key", "security", /['"]rdme_[a-z0-9]{70}['"]/u, "Do not hardcode ReadMe API keys (`rdme_*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-contentful-cma-token", "security", /['"]CFPAT-[A-Za-z0-9_-]{43}['"]/u, "Do not hardcode Contentful CMA tokens (`CFPAT-*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-honeycomb-ingest-key", "security", /['"]hcaik_01[A-Za-z0-9]{50,}['"]/u, "Do not hardcode Honeycomb ingest keys (`hcaik_01*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-axiom-api-token", "security", /['"]xaat-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}['"]/u, "Do not hardcode Axiom API tokens (`xaat-*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-inngest-signing-key", "security", /['"]signkey-prod-[0-9a-f]{64}['"]/u, "Do not hardcode Inngest production signing keys (`signkey-prod-*`) in source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-trigger-dev-secret-key", "security", /['"]tr_prod_[A-Za-z0-9]{20,}['"]/u, "Do not hardcode Trigger.dev production secret keys (`tr_prod_*`) in source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-prefect-api-key", "security", /['"]pnu_[A-Za-z0-9]{36}['"]/u, "Do not hardcode Prefect Cloud API keys (`pnu_*`) in committed source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-1password-sa-token", "security", /['"]ops_eyJ[A-Za-z0-9+/=_-]{80,}['"]/u, "Do not hardcode 1Password Service Account tokens (`ops_eyJ*`) in source.", "code-with-strings", true),
	defPass53Rule("no-hardcoded-azure-storage-conn-str", "security", /['"]DefaultEndpointsProtocol=https?;AccountName=[^;'"\n]+;AccountKey=[A-Za-z0-9+/=]{40,}/u, "Do not hardcode Azure Storage connection strings with `AccountKey` in source.", "code-with-strings", true),
	defPass53Rule("no-oracle-legacy-metadata-http-endpoint", "security", /['"]http:\/\/192\.0\.0\.192\b/u, "Avoid hardcoding legacy cloud IMDS SSRF endpoint `http://192.0.0.192`.", "code-with-strings", true),
	defPass53Rule("no-tencent-metadata-http-endpoint", "security", /['"]http:\/\/metadata\.tencentyun\.com\b/u, "Avoid hardcoding Tencent Cloud metadata SSRF endpoint `http://metadata.tencentyun.com`.", "code-with-strings", true),
	defPass53Rule("no-ssrf-gopher-or-tftp-url", "security", /['"](?:gopher|tftp):\/\/[A-Za-z0-9.-]+/u, "Avoid SSRF-prone plaintext `gopher://` / `tftp://` URLs in committed source.", "code-with-strings", true)
];
const PASS53_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-hardcoded-brevo-api-key": "Blocks hardcoded Brevo API keys from entering source",
	"no-hardcoded-linear-oauth-token": "Blocks hardcoded Linear OAuth tokens from entering source",
	"no-hardcoded-nuget-api-key": "Blocks hardcoded NuGet API keys from entering source",
	"no-hardcoded-crates-io-token": "Blocks hardcoded Crates.io registry tokens from entering source",
	"no-hardcoded-clojars-deploy-token": "Blocks hardcoded Clojars deploy tokens from entering source",
	"no-hardcoded-fly-io-token": "Blocks hardcoded Fly.io tokens from entering source",
	"no-hardcoded-vercel-blob-rw-token": "Blocks hardcoded Vercel Blob RW tokens from entering source",
	"no-hardcoded-sonarqube-token": "Blocks hardcoded SonarQube/SonarCloud tokens from entering source",
	"no-hardcoded-readme-api-key": "Blocks hardcoded ReadMe API keys from entering source",
	"no-hardcoded-contentful-cma-token": "Blocks hardcoded Contentful CMA tokens from entering source",
	"no-hardcoded-honeycomb-ingest-key": "Blocks hardcoded Honeycomb ingest keys from entering source",
	"no-hardcoded-axiom-api-token": "Blocks hardcoded Axiom API tokens from entering source",
	"no-hardcoded-inngest-signing-key": "Blocks hardcoded Inngest signing keys from entering source",
	"no-hardcoded-trigger-dev-secret-key": "Blocks hardcoded Trigger.dev secret keys from entering source",
	"no-hardcoded-prefect-api-key": "Blocks hardcoded Prefect Cloud API keys from entering source",
	"no-hardcoded-1password-sa-token": "Blocks hardcoded 1Password Service Account tokens from entering source",
	"no-hardcoded-azure-storage-conn-str": "Blocks hardcoded Azure Storage connection strings from entering source",
	"no-oracle-legacy-metadata-http-endpoint": "Blocks legacy `http://192.0.0.192` cloud IMDS SSRF URLs",
	"no-tencent-metadata-http-endpoint": "Blocks Tencent Cloud IMDS SSRF URLs in source",
	"no-ssrf-gopher-or-tftp-url": "Blocks SSRF-prone `gopher://` and `tftp://` endpoints in source"
});

function defPass54Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS54_SOURCE_INVARIANT_RULES = [
	defPass54Rule("no-float16-array-of-empty", "v8-perf", /\bFloat16Array\.of\s*\(\s*\)/u, "Use `new Float16Array(0)` instead of `Float16Array.of()`.", "code", true),
	defPass54Rule("no-float16-array-from-empty", "v8-perf", /\bFloat16Array\.from\s*\(\s*\[\s*\]\s*\)/u, "Use `new Float16Array(0)` instead of `Float16Array.from([])`.", "code", true),
	defPass54Rule("no-math-f16round-zero-or-one", "v8-perf", /\bMath\.f16round\s*\(\s*(?:0|1)\s*\)/u, "`Math.f16round(0)` / `Math.f16round(1)` are constant `0` / `1`.", "code", true),
	defPass54Rule("no-uint8array-from-base64-empty", "v8-perf", /\bUint8Array\.fromBase64\s*\(\s*['"]['"]\s*\)/u, "Use `new Uint8Array(0)` instead of `Uint8Array.fromBase64('')`.", "code-with-strings", true),
	defPass54Rule("no-uint8array-from-hex-empty", "v8-perf", /\bUint8Array\.fromHex\s*\(\s*['"]['"]\s*\)/u, "Use `new Uint8Array(0)` instead of `Uint8Array.fromHex('')`.", "code-with-strings", true),
	defPass54Rule("no-uint8array-empty-tobase64", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.toBase64\s*\(\s*\)/u, "`new Uint8Array(0).toBase64()` always returns `''`.", "code", true),
	defPass54Rule("no-uint8array-empty-tohex", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.toHex\s*\(\s*\)/u, "`new Uint8Array(0).toHex()` always returns `''`.", "code", true),
	defPass54Rule("no-uint8array-set-from-base64-empty", "v8-perf", /\.setFromBase64\s*\(\s*['"]['"]\s*\)/u, "`.setFromBase64('')` always reads and writes `0` bytes.", "code-with-strings"),
	defPass54Rule("no-uint8array-set-from-hex-empty", "v8-perf", /\.setFromHex\s*\(\s*['"]['"]\s*\)/u, "`.setFromHex('')` always reads and writes `0` bytes.", "code-with-strings"),
	defPass54Rule("no-new-urlsearchparams-empty-size", "v8-perf", /\bnew\s+URLSearchParams\s*\(\s*\)\.size\b/u, "`new URLSearchParams().size` is always constant `0`.", "code", true),
	defPass54Rule("no-new-arraybuffer-zero-bytelength", "v8-perf", /\bnew\s+ArrayBuffer\s*\(\s*0\s*\)\.byteLength\b/u, "`new ArrayBuffer(0).byteLength` is always constant `0`.", "code", true),
	defPass54Rule("no-new-uint8array-zero-bytelength", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.byteLength\b/u, "`new Uint8Array(0).byteLength` is always constant `0`.", "code", true),
	defPass54Rule("no-new-dataview-empty-bytelength", "v8-perf", /\bnew\s+DataView\s*\(\s*new\s+ArrayBuffer\s*\(\s*0\s*\)\s*\)\.byteLength\b/u, "`new DataView(new ArrayBuffer(0)).byteLength` is always constant `0`.", "code", true),
	defPass54Rule("no-new-headers-empty-lookup", "v8-perf", /\bnew\s+Headers\s*\(\s*\)\.(?:get|has)\s*\(/u, "Querying a freshly allocated empty `new Headers()` always misses."),
	defPass54Rule("no-new-formdata-empty-lookup", "v8-perf", /\bnew\s+FormData\s*\(\s*\)\.(?:get|has|getAll)\s*\(/u, "Querying a freshly allocated empty `new FormData()` always misses."),
	defPass54Rule("no-math-random-out-of-range-cmp", "error-hygiene", /\bMath\.random\s*\(\s*\)\s*(?:<\s*0(?![.\d])|>=\s*1(?![.\d])|>\s*1(?![.\d]))/u, "`Math.random()` returns values in `[0, 1)`; comparing `< 0` or `>= 1` is always `false`."),
	defPass54Rule("no-math-sumprecise-empty-array", "v8-perf", /\bMath\.sumPrecise\s*\(\s*\[\s*\]\s*\)/u, "Avoid dead `Math.sumPrecise([])` on an empty array literal."),
	defPass54Rule("no-uint8array-from-empty-set", "v8-perf", /\bUint8Array\.from\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/u, "Use `new Uint8Array(0)` instead of `Uint8Array.from(new Set())`.", "code", true),
	defPass54Rule("no-new-set-empty-string", "v8-perf", /\bnew\s+Set\s*\(\s*['"]['"]\s*\)/u, "Use `new Set()` instead of `new Set('')`.", "code-with-strings", true),
	defPass54Rule("no-atomics-islockfree-zero", "v8-perf", /\bAtomics\.isLockFree\s*\(\s*0\s*\)/u, "`Atomics.isLockFree(0)` always returns `false`.", "code", true)
];
const PASS54_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-float16-array-of-empty": "Replaces `Float16Array.of()` with `new Float16Array(0)`",
	"no-float16-array-from-empty": "Replaces `Float16Array.from([])` with `new Float16Array(0)`",
	"no-math-f16round-zero-or-one": "Folds constant `Math.f16round(0|1)` to literal `0`/`1`",
	"no-uint8array-from-base64-empty": "Replaces `Uint8Array.fromBase64('')` with `new Uint8Array(0)`",
	"no-uint8array-from-hex-empty": "Replaces `Uint8Array.fromHex('')` with `new Uint8Array(0)`",
	"no-uint8array-empty-tobase64": "Replaces constant `new Uint8Array(0).toBase64()` with `''`",
	"no-uint8array-empty-tohex": "Replaces constant `new Uint8Array(0).toHex()` with `''`",
	"no-uint8array-set-from-base64-empty": "Eliminates no-op `.setFromBase64('')` calls",
	"no-uint8array-set-from-hex-empty": "Eliminates no-op `.setFromHex('')` calls",
	"no-new-urlsearchparams-empty-size": "Replaces constant `new URLSearchParams().size` with `0`",
	"no-new-arraybuffer-zero-bytelength": "Replaces constant `new ArrayBuffer(0).byteLength` with `0`",
	"no-new-uint8array-zero-bytelength": "Replaces constant `new Uint8Array(0).byteLength` with `0`",
	"no-new-dataview-empty-bytelength": "Replaces constant `new DataView(new ArrayBuffer(0)).byteLength` with `0`",
	"no-new-headers-empty-lookup": "Eliminates guaranteed-miss lookups on empty `new Headers()`",
	"no-new-formdata-empty-lookup": "Eliminates guaranteed-miss lookups on empty `new FormData()`",
	"no-math-random-out-of-range-cmp": "Catches impossible `Math.random() < 0` / `>= 1` range checks",
	"no-math-sumprecise-empty-array": "Eliminates dead `Math.sumPrecise([])` calls",
	"no-uint8array-from-empty-set": "Replaces `Uint8Array.from(new Set())` with `new Uint8Array(0)`",
	"no-new-set-empty-string": "Replaces `new Set('')` with `new Set()`",
	"no-atomics-islockfree-zero": "Replaces constant `Atomics.isLockFree(0)` with `false`"
});

function defPass55Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS55_SOURCE_INVARIANT_RULES = [
	defPass55Rule("no-ts-noinfer-unknown", "type-safety", /\bNoInfer<\s*unknown\s*>/u, "`NoInfer<unknown>` is a no-op; use `unknown` directly.", "code", true),
	defPass55Rule("no-ts-nonnullable-unknown", "type-safety", /\bNonNullable<\s*unknown\s*>/u, "Avoid obscure `NonNullable<unknown>`; declare a concrete structural type."),
	defPass55Rule("no-ts-this-parameter-type-unit", "type-safety", /\bThisParameterType<\s*(?:void|null|undefined)\s*>/u, "`ThisParameterType<void|null|undefined>` always evaluates to `unknown`.", "code", true),
	defPass55Rule("no-ts-omit-this-parameter-unit", "type-safety", /\bOmitThisParameter<\s*(?:void|null|undefined)\s*>/u, "`OmitThisParameter<void|null|undefined>` is a no-op on non-function unit types.", "code", true),
	defPass55Rule("no-ts-awaited-promise-unknown", "type-safety", /\bAwaited<\s*Promise<\s*unknown\s*>\s*>/u, "`Awaited<Promise<unknown>>` always evaluates to `unknown`.", "code", true),
	defPass55Rule("no-ts-awaited-promise-empty-object", "type-safety", /\bAwaited<\s*Promise<\s*\{\s*\}\s*>\s*>/u, "`Awaited<Promise<{}>>` always evaluates to `{}`.", "code", true),
	defPass55Rule("no-ts-record-unit-primitive-key", "type-safety", /\bRecord<\s*(?:void|null|undefined)\s*,/u, "`Record<void|null|undefined, V>` fails the `PropertyKey` constraint."),
	defPass55Rule("no-ts-exclude-disjoint-units", "type-safety", /\bExclude<\s*(?:null\s*,\s*undefined|undefined\s*,\s*null|void\s*,\s*null)\s*>/u, "`Exclude` across disjoint unit types (`null`/`undefined`/`void`) is a no-op.", "code", true),
	defPass55Rule("no-ts-extract-disjoint-units", "type-safety", /\bExtract<\s*(?:null\s*,\s*undefined|undefined\s*,\s*null|void\s*,\s*null)\s*>/u, "`Extract` across disjoint unit types (`null`/`undefined`/`void`) always evaluates to `never`.", "code", true),
	defPass55Rule("no-ts-omit-unit-primitive", "type-safety", /\bOmit<\s*(?:void|null|undefined)\s*,/u, "`Omit<void|null|undefined, K>` targets a non-object unit type."),
	defPass55Rule("no-ts-pick-unit-primitive", "type-safety", /\bPick<\s*(?:void|null|undefined)\s*,/u, "`Pick<void|null|undefined, K>` targets a non-object unit type."),
	defPass55Rule("no-ts-return-type-unit-primitive", "type-safety", /\bReturnType<\s*(?:void|null|undefined)\s*>/u, "`ReturnType<void|null|undefined>` fails the function constraint."),
	defPass55Rule("no-ts-parameters-unit-primitive", "type-safety", /\bParameters<\s*(?:void|null|undefined)\s*>/u, "`Parameters<void|null|undefined>` fails the function constraint."),
	defPass55Rule("no-ts-constructor-params-unit-primitive", "type-safety", /\bConstructorParameters<\s*(?:void|null|undefined)\s*>/u, "`ConstructorParameters<void|null|undefined>` fails the constructor constraint."),
	defPass55Rule("no-ts-instance-type-unit-primitive", "type-safety", /\bInstanceType<\s*(?:void|null|undefined)\s*>/u, "`InstanceType<void|null|undefined>` fails the constructor constraint."),
	defPass55Rule("no-ts-uppercase-unit-primitive", "type-safety", /\bUppercase<\s*(?:void|null|undefined)\s*>/u, "`Uppercase<void|null|undefined>` fails the `string` constraint."),
	defPass55Rule("no-ts-lowercase-unit-primitive", "type-safety", /\bLowercase<\s*(?:void|null|undefined)\s*>/u, "`Lowercase<void|null|undefined>` fails the `string` constraint."),
	defPass55Rule("no-ts-capitalize-unit-primitive", "type-safety", /\bCapitalize<\s*(?:void|null|undefined)\s*>/u, "`Capitalize<void|null|undefined>` fails the `string` constraint."),
	defPass55Rule("no-ts-uncapitalize-unit-primitive", "type-safety", /\bUncapitalize<\s*(?:void|null|undefined)\s*>/u, "`Uncapitalize<void|null|undefined>` fails the `string` constraint."),
	defPass55Rule("no-ts-readonly-set-map-void", "type-safety", /\b(?:ReadonlySet<\s*void\s*>|ReadonlyMap<\s*void\s*,)/u, "Avoid meaningless `ReadonlySet<void>` / `ReadonlyMap<void, V>` collection types.")
];
const PASS55_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-ts-noinfer-unknown": "Simplifies `NoInfer<unknown>` to `unknown`",
	"no-ts-nonnullable-unknown": "Replaces obscure `NonNullable<unknown>` with concrete types",
	"no-ts-this-parameter-type-unit": "Simplifies `ThisParameterType<void|null|undefined>` to `unknown`",
	"no-ts-omit-this-parameter-unit": "Unwraps no-op `OmitThisParameter<void|null|undefined>`",
	"no-ts-awaited-promise-unknown": "Simplifies `Awaited<Promise<unknown>>` to `unknown`",
	"no-ts-awaited-promise-empty-object": "Simplifies `Awaited<Promise<{}>>` to `{}`",
	"no-ts-record-unit-primitive-key": "Catches invalid `Record<void|null|undefined, V>` key constraints",
	"no-ts-exclude-disjoint-units": "Simplifies no-op `Exclude` over disjoint unit types",
	"no-ts-extract-disjoint-units": "Simplifies disjoint unit-type `Extract` to `never`",
	"no-ts-omit-unit-primitive": "Catches degenerate `Omit<void|null|undefined, K>` types",
	"no-ts-pick-unit-primitive": "Catches degenerate `Pick<void|null|undefined, K>` types",
	"no-ts-return-type-unit-primitive": "Catches invalid `ReturnType<void|null|undefined>` constraints",
	"no-ts-parameters-unit-primitive": "Catches invalid `Parameters<void|null|undefined>` constraints",
	"no-ts-constructor-params-unit-primitive": "Catches invalid `ConstructorParameters<void|null|undefined>` constraints",
	"no-ts-instance-type-unit-primitive": "Catches invalid `InstanceType<void|null|undefined>` constraints",
	"no-ts-uppercase-unit-primitive": "Catches invalid `Uppercase<void|null|undefined>` constraints",
	"no-ts-lowercase-unit-primitive": "Catches invalid `Lowercase<void|null|undefined>` constraints",
	"no-ts-capitalize-unit-primitive": "Catches invalid `Capitalize<void|null|undefined>` constraints",
	"no-ts-uncapitalize-unit-primitive": "Catches invalid `Uncapitalize<void|null|undefined>` constraints",
	"no-ts-readonly-set-map-void": "Flags meaningless `ReadonlySet<void>` / `ReadonlyMap<void, V>` types"
});

function defPass56Rule(id, category, pattern, message, target = "code") {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS56_SOURCE_INVARIANT_RULES = [
	defPass56Rule("no-new-weakref-primitive", "error-hygiene", /\bnew\s+WeakRef\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*\)/u, "`new WeakRef()` requires an object or unregistered symbol (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-new-finalization-registry-non-fn", "error-hygiene", /\bnew\s+FinalizationRegistry\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*\)/u, "`new FinalizationRegistry()` requires a callable cleanup callback (throws `TypeError`).", "code-with-strings"),
	defPass56Rule("no-new-proxy-primitive-target", "error-hygiene", /\bnew\s+Proxy\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`new Proxy()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-new-proxy-primitive-handler", "error-hygiene", /\bnew\s+Proxy\s*\([^,\n]+,\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*\)/u, "`new Proxy()` handler must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-proxy-revocable-primitive-target", "error-hygiene", /\bProxy\.revocable\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`Proxy.revocable()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-reflect-get-primitive-target", "error-hygiene", /\bReflect\.get\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`Reflect.get()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-reflect-set-primitive-target", "error-hygiene", /\bReflect\.set\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`Reflect.set()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-reflect-has-primitive-target", "error-hygiene", /\bReflect\.has\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`Reflect.has()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-reflect-ownkeys-primitive-target", "error-hygiene", /\bReflect\.ownKeys\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*\)/u, "`Reflect.ownKeys()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-reflect-getprototypeof-primitive", "error-hygiene", /\bReflect\.getPrototypeOf\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*\)/u, "`Reflect.getPrototypeOf()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-reflect-construct-non-fn", "error-hygiene", /\bReflect\.construct\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`Reflect.construct()` target must be a constructor (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-reflect-defineproperty-primitive", "error-hygiene", /\bReflect\.defineProperty\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`Reflect.defineProperty()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-reflect-getownpropdesc-primitive", "error-hygiene", /\bReflect\.getOwnPropertyDescriptor\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`Reflect.getOwnPropertyDescriptor()` target must be an object (throws `TypeError`).", "code-with-strings"),
	defPass56Rule("no-reflect-isextensible-primitive", "error-hygiene", /\bReflect\.isExtensible\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*\)/u, "`Reflect.isExtensible()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-reflect-preventextensions-primitive", "error-hygiene", /\bReflect\.preventExtensions\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*\)/u, "`Reflect.preventExtensions()` target must be an object (throws `TypeError`).", "code-with-strings"),
	defPass56Rule("no-object-defineproperty-primitive", "error-hygiene", /\bObject\.defineProperty\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`Object.defineProperty()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-object-defineproperties-primitive", "error-hygiene", /\bObject\.defineProperties\s*\(\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`Object.defineProperties()` target must be an object (throws `TypeError` on primitives).", "code-with-strings"),
	defPass56Rule("no-unused-new-weakref-stmt", "v8-perf", /^[ \t]*new\s+WeakRef\s*\([^)\n]+\)\s*;?[ \t]*$/mu, "Remove discarded `new WeakRef()` allocation statement."),
	defPass56Rule("no-unused-new-finalization-registry-stmt", "v8-perf", /^[ \t]*new\s+FinalizationRegistry\s*\([^)\n]+\)\s*;?[ \t]*$/mu, "Remove discarded `new FinalizationRegistry()` allocation statement."),
	defPass56Rule("no-unused-new-dom-exception-stmt", "v8-perf", /^[ \t]*new\s+DOMException\s*\(\s*\)\s*;?[ \t]*$/mu, "Remove discarded `new DOMException()` allocation statement (did you mean `throw`?).")
];
const PASS56_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-new-weakref-primitive": "Prevents `TypeError` from primitive targets in `new WeakRef()`",
	"no-new-finalization-registry-non-fn": "Prevents `TypeError` from non-callable callbacks in `new FinalizationRegistry()`",
	"no-new-proxy-primitive-target": "Prevents `TypeError` from primitive targets in `new Proxy()`",
	"no-new-proxy-primitive-handler": "Prevents `TypeError` from primitive handlers in `new Proxy()`",
	"no-proxy-revocable-primitive-target": "Prevents `TypeError` from primitive targets in `Proxy.revocable()`",
	"no-reflect-get-primitive-target": "Prevents `TypeError` from primitive targets in `Reflect.get()`",
	"no-reflect-set-primitive-target": "Prevents `TypeError` from primitive targets in `Reflect.set()`",
	"no-reflect-has-primitive-target": "Prevents `TypeError` from primitive targets in `Reflect.has()`",
	"no-reflect-ownkeys-primitive-target": "Prevents `TypeError` from primitive targets in `Reflect.ownKeys()`",
	"no-reflect-getprototypeof-primitive": "Prevents `TypeError` from primitive targets in `Reflect.getPrototypeOf()`",
	"no-reflect-construct-non-fn": "Prevents `TypeError` from primitive constructors in `Reflect.construct()`",
	"no-reflect-defineproperty-primitive": "Prevents `TypeError` from primitive targets in `Reflect.defineProperty()`",
	"no-reflect-getownpropdesc-primitive": "Prevents `TypeError` from primitive targets in `Reflect.getOwnPropertyDescriptor()`",
	"no-reflect-isextensible-primitive": "Prevents `TypeError` from primitive targets in `Reflect.isExtensible()`",
	"no-reflect-preventextensions-primitive": "Prevents `TypeError` from primitive targets in `Reflect.preventExtensions()`",
	"no-object-defineproperty-primitive": "Prevents `TypeError` from primitive targets in `Object.defineProperty()`",
	"no-object-defineproperties-primitive": "Prevents `TypeError` from primitive targets in `Object.defineProperties()`",
	"no-unused-new-weakref-stmt": "Removes discarded `new WeakRef()` allocation statements",
	"no-unused-new-finalization-registry-stmt": "Removes discarded `new FinalizationRegistry()` allocation statements",
	"no-unused-new-dom-exception-stmt": "Catches discarded `new DOMException()` missing `throw`"
});

function defPass57Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS57_SOURCE_INVARIANT_RULES = [
	defPass57Rule("no-crypto-createcipheriv-empty-algo", "error-hygiene", /\bcreate(?:De)?[Cc]ipheriv\s*\(\s*['"]['"]\s*,/u, "`createCipheriv('', ...)` / `createDecipheriv('', ...)` always throws.", "code-with-strings"),
	defPass57Rule("no-crypto-createhmac-empty-key", "security", /\bcreateHmac\s*\([^,\n]+,\s*['"]['"]\s*\)/u, "Avoid using an empty string key in `createHmac()` (zero key entropy).", "code-with-strings"),
	defPass57Rule("no-crypto-createsign-empty-algo", "error-hygiene", /\bcreate(?:Sign|Verify)\s*\(\s*['"]['"]\s*\)/u, "`createSign('')` / `createVerify('')` with an empty algorithm always throws.", "code-with-strings"),
	defPass57Rule("no-crypto-pbkdf2-zero-iterations", "error-hygiene", /\bpbkdf2(?:Sync)?\s*\([^,\n]+,[^,\n]+,\s*0\s*,/u, "`pbkdf2` / `pbkdf2Sync` with `0` iterations throws `ERR_OUT_OF_RANGE`."),
	defPass57Rule("no-crypto-pbkdf2-empty-digest", "error-hygiene", /\bpbkdf2(?:Sync)?\s*\([^,\n]+,[^,\n]+,[^,\n]+,[^,\n]+,\s*['"]['"]\s*[,)]/u, "`pbkdf2` / `pbkdf2Sync` with an empty digest string `''` always throws.", "code-with-strings"),
	defPass57Rule("no-crypto-randombytes-negative-size", "error-hygiene", /\brandomBytes\s*\(\s*-\d+\s*\)/u, "`randomBytes()` with a negative length throws `ERR_OUT_OF_RANGE`."),
	defPass57Rule("no-crypto-createcipheriv-empty-key", "security", /\bcreate(?:De)?[Cc]ipheriv\s*\([^,\n]+,\s*['"]['"]\s*,/u, "Avoid an empty key in `createCipheriv()` / `createDecipheriv()`.", "code-with-strings"),
	defPass57Rule("no-crypto-randomfill-empty-buf", "v8-perf", /\brandomFill(?:Sync)?\s*\(\s*(?:Buffer\.alloc\s*\(\s*0\s*\)|new\s+Uint8Array\s*\(\s*0\s*\))\s*[,)]/u, "Filling a zero-length Buffer/TypedArray with `randomFill()` generates zero entropy."),
	defPass57Rule("no-crypto-scrypt-empty-salt", "security", /\bscrypt(?:Sync)?\s*\([^,\n]+,\s*['"]['"]\s*,/u, "Avoid an empty salt in `scrypt()` / `scryptSync()`; use random per-secret salt bytes.", "code-with-strings"),
	defPass57Rule("no-crypto-pbkdf2-empty-salt", "security", /\bpbkdf2(?:Sync)?\s*\([^,\n]+,\s*['"]['"]\s*,/u, "Avoid an empty salt in `pbkdf2()` / `pbkdf2Sync()`; use random per-secret salt bytes.", "code-with-strings"),
	defPass57Rule("no-crypto-hkdf-empty-algo", "error-hygiene", /\bhkdf(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`hkdf('', ...)` / `hkdfSync('', ...)` with an empty digest always throws.", "code-with-strings"),
	defPass57Rule("no-crypto-generatekey-empty-type", "error-hygiene", /\bgenerateKey(?:Pair)?(?:Sync)?\s*\(\s*['"]['"]\s*,/u, "`generateKey('')` / `generateKeyPair('')` with an empty key type always throws.", "code-with-strings"),
	defPass57Rule("no-buffer-alloc-zero-equals-empty", "v8-perf", /\bBuffer\.alloc\s*\(\s*0\s*\)\.equals\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\)/u, "`Buffer.alloc(0).equals(Buffer.alloc(0))` is always constant `true`.", "code", true),
	defPass57Rule("no-buffer-compare-empty-empty", "v8-perf", /\bBuffer\.compare\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*,\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\)/u, "`Buffer.compare(Buffer.alloc(0), Buffer.alloc(0))` is always constant `0`.", "code", true),
	defPass57Rule("no-buffer-concat-single-empty-alloc", "v8-perf", /\bBuffer\.concat\s*\(\s*\[\s*Buffer\.alloc\s*\(\s*0\s*\)\s*\]\s*\)/u, "Use `Buffer.alloc(0)` directly instead of `Buffer.concat([Buffer.alloc(0)])`.", "code", true),
	defPass57Rule("no-array-from-empty-urlsearchparams", "v8-perf", /\bArray\.from\s*\(\s*new\s+URLSearchParams\s*\(\s*\)\s*\)/u, "`Array.from(new URLSearchParams())` always allocates an empty `[]`.", "code", true),
	defPass57Rule("no-array-from-empty-headers", "v8-perf", /\bArray\.from\s*\(\s*new\s+Headers\s*\(\s*\)\s*\)/u, "`Array.from(new Headers())` always allocates an empty `[]`.", "code", true),
	defPass57Rule("no-scheduler-wait-negative-delay", "error-hygiene", /\bscheduler\.wait\s*\(\s*-\d+\s*[,)]/u, "`scheduler.wait()` with a negative delay rejects with `ERR_OUT_OF_RANGE`."),
	defPass57Rule("no-crypto-timing-safe-equal-empty", "error-hygiene", /\btimingSafeEqual\s*\(\s*Buffer\.alloc\s*\(\s*0\s*\)\s*,/u, "`timingSafeEqual(Buffer.alloc(0), x)` throws `ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH` for non-empty `x`."),
	defPass57Rule("no-dns-setservers-empty-entry", "error-hygiene", /\bdns\.setServers\s*\(\s*\[\s*['"]['"]\s*\]\s*\)/u, "`dns.setServers([''])` throws `ERR_INVALID_IP_ADDRESS`.", "code-with-strings")
];
const PASS57_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-crypto-createcipheriv-empty-algo": "Prevents guaranteed errors from `createCipheriv('', ...)`",
	"no-crypto-createhmac-empty-key": "Blocks zero-entropy empty keys in `createHmac()`",
	"no-crypto-createsign-empty-algo": "Prevents guaranteed errors from `createSign('')` / `createVerify('')`",
	"no-crypto-pbkdf2-zero-iterations": "Prevents `ERR_OUT_OF_RANGE` from zero-iteration `pbkdf2()`",
	"no-crypto-pbkdf2-empty-digest": "Prevents guaranteed errors from empty digest in `pbkdf2()`",
	"no-crypto-randombytes-negative-size": "Prevents `ERR_OUT_OF_RANGE` from negative `randomBytes()` lengths",
	"no-crypto-createcipheriv-empty-key": "Blocks empty cipher keys in `createCipheriv()`",
	"no-crypto-randomfill-empty-buf": "Prevents zero-entropy `randomFill()` calls on empty buffers",
	"no-crypto-scrypt-empty-salt": "Blocks empty KDF salts in `scrypt()` / `scryptSync()`",
	"no-crypto-pbkdf2-empty-salt": "Blocks empty KDF salts in `pbkdf2()` / `pbkdf2Sync()`",
	"no-crypto-hkdf-empty-algo": "Prevents guaranteed errors from empty digest in `hkdf()`",
	"no-crypto-generatekey-empty-type": "Prevents guaranteed errors from empty key type in `generateKey()`",
	"no-buffer-alloc-zero-equals-empty": "Replaces constant `Buffer.alloc(0).equals(Buffer.alloc(0))` with `true`",
	"no-buffer-compare-empty-empty": "Replaces constant `Buffer.compare(Buffer.alloc(0), Buffer.alloc(0))` with `0`",
	"no-buffer-concat-single-empty-alloc": "Replaces `Buffer.concat([Buffer.alloc(0)])` with `Buffer.alloc(0)`",
	"no-array-from-empty-urlsearchparams": "Replaces `Array.from(new URLSearchParams())` with `[]`",
	"no-array-from-empty-headers": "Replaces `Array.from(new Headers())` with `[]`",
	"no-scheduler-wait-negative-delay": "Prevents rejected negative delays in `scheduler.wait()`",
	"no-crypto-timing-safe-equal-empty": "Prevents length-mismatch errors in `timingSafeEqual(Buffer.alloc(0), x)`",
	"no-dns-setservers-empty-entry": "Prevents `ERR_INVALID_IP_ADDRESS` from `dns.setServers([''])`"
});

function defPass58Rule(id, category, pattern, message, target = "code", allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS58_SOURCE_INVARIANT_RULES = [
	defPass58Rule("no-hardcoded-fastmail-api-token", "security", /['"]fmu1-[0-9a-f]{8}-[0-9a-f]{32}-0-[0-9a-f]{32}['"]/u, "Do not hardcode Fastmail JMAP API tokens (`fmu1-*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-gitlab-feed-trigger-token", "security", /['"]gl(?:ft|ptt|imt)-[A-Za-z0-9_-]{20,}['"]/u, "Do not hardcode GitLab feed/pipeline-trigger/incoming-mail tokens in source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-jfrog-api-key", "security", /['"]AKCp[A-Za-z0-9]{65,}['"]/u, "Do not hardcode JFrog Artifactory API keys (`AKCp*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-jfrog-identity-token", "security", /['"]cmVmdGtuOjAx:[A-Za-z0-9+/=]{50,}['"]/u, "Do not hardcode JFrog reference/identity tokens (`cmVmdGtuOjAx:*`) in source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-terraform-cloud-token", "security", /['"][A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9_-]{60,}['"]/u, "Do not hardcode Terraform Cloud/Enterprise API tokens (`*.atlasv1.*`) in source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-harness-pat", "security", /['"]pat\.[A-Za-z0-9]{22}\.[0-9a-f]{24}\.[A-Za-z0-9]{20}['"]/u, "Do not hardcode Harness personal access tokens (`pat.*.*.*`) in source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-infisical-service-token", "security", /['"]st\.[0-9a-f]{24}\.[0-9a-f]{32}\.[0-9a-f]{32}['"]/u, "Do not hardcode Infisical service tokens (`st.*.*.*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-databricks-oauth-secret", "security", /['"]dose[0-9a-f]{32}['"]/u, "Do not hardcode Databricks OAuth client secrets (`dose*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-telegram-bot-token", "security", /['"]\d{8,10}:AA[A-Za-z0-9_-]{33}['"]/u, "Do not hardcode Telegram bot API tokens (`<id>:AA*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-cloudflare-origin-ca-key", "security", /['"]v1\.0-[0-9a-f]{24}-[0-9a-f]{100,}['"]/u, "Do not hardcode Cloudflare Origin CA keys (`v1.0-*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-easypost-api-key", "security", /['"]EZAK[A-Za-z0-9]{54}['"]/u, "Do not hardcode EasyPost production API keys (`EZAK*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-duffel-live-token", "security", /['"]duffel_live_[A-Za-z0-9_-]{40,}['"]/u, "Do not hardcode Duffel live API tokens (`duffel_live_*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-calcom-live-api-key", "security", /['"]cal_live_[0-9a-f]{32}['"]/u, "Do not hardcode Cal.com live API keys (`cal_live_*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-together-ai-api-key", "security", /['"]tgp_v1_[A-Za-z0-9_-]{40,}['"]/u, "Do not hardcode Together AI API keys (`tgp_v1_*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-jina-ai-api-key", "security", /['"]jina_[0-9a-f]{32}[A-Za-z0-9_-]{10,}['"]/u, "Do not hardcode Jina AI API keys (`jina_*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-browserbase-live-key", "security", /['"]bb_live_[A-Za-z0-9_-]{24,}['"]/u, "Do not hardcode Browserbase live API keys (`bb_live_*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-hardcoded-stytch-live-secret", "security", /['"]secret-live-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}['"]/u, "Do not hardcode Stytch live secrets (`secret-live-*`) in committed source.", "code-with-strings", true),
	defPass58Rule("no-aws-ecs-metadata-http-endpoint", "security", /['"]http:\/\/169\.254\.170\.2\b/u, "Avoid hardcoding AWS ECS container credential SSRF endpoint `http://169.254.170.2`.", "code-with-strings", true),
	defPass58Rule("no-unencrypted-docker-tcp-socket", "security", /['"]tcp:\/\/(?:0\.0\.0\.0|127\.0\.0\.1|localhost):2375\b/u, "Avoid unencrypted Docker daemon TCP socket `:2375`; use TLS `:2376` or a local Unix socket.", "code-with-strings", true),
	defPass58Rule("no-ssrf-dict-or-rsh-url", "security", /['"](?:dict|rsh):\/\/[A-Za-z0-9.-]+/u, "Avoid SSRF-prone plaintext `dict://` / `rsh://` endpoints in committed source.", "code-with-strings", true)
];
const PASS58_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-hardcoded-fastmail-api-token": "Blocks hardcoded Fastmail API tokens from entering source",
	"no-hardcoded-gitlab-feed-trigger-token": "Blocks hardcoded GitLab feed/trigger/mail tokens from entering source",
	"no-hardcoded-jfrog-api-key": "Blocks hardcoded JFrog API keys from entering source",
	"no-hardcoded-jfrog-identity-token": "Blocks hardcoded JFrog identity tokens from entering source",
	"no-hardcoded-terraform-cloud-token": "Blocks hardcoded Terraform Cloud API tokens from entering source",
	"no-hardcoded-harness-pat": "Blocks hardcoded Harness PATs from entering source",
	"no-hardcoded-infisical-service-token": "Blocks hardcoded Infisical service tokens from entering source",
	"no-hardcoded-databricks-oauth-secret": "Blocks hardcoded Databricks OAuth secrets from entering source",
	"no-hardcoded-telegram-bot-token": "Blocks hardcoded Telegram bot tokens from entering source",
	"no-hardcoded-cloudflare-origin-ca-key": "Blocks hardcoded Cloudflare Origin CA keys from entering source",
	"no-hardcoded-easypost-api-key": "Blocks hardcoded EasyPost API keys from entering source",
	"no-hardcoded-duffel-live-token": "Blocks hardcoded Duffel live tokens from entering source",
	"no-hardcoded-calcom-live-api-key": "Blocks hardcoded Cal.com live API keys from entering source",
	"no-hardcoded-together-ai-api-key": "Blocks hardcoded Together AI API keys from entering source",
	"no-hardcoded-jina-ai-api-key": "Blocks hardcoded Jina AI API keys from entering source",
	"no-hardcoded-browserbase-live-key": "Blocks hardcoded Browserbase live keys from entering source",
	"no-hardcoded-stytch-live-secret": "Blocks hardcoded Stytch live secrets from entering source",
	"no-aws-ecs-metadata-http-endpoint": "Blocks AWS ECS metadata SSRF URLs in source",
	"no-unencrypted-docker-tcp-socket": "Blocks unencrypted Docker daemon TCP port 2375 URLs",
	"no-ssrf-dict-or-rsh-url": "Blocks SSRF-prone `dict://` and `rsh://` URLs in source"
});

function defPass59Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS59_SOURCE_INVARIANT_RULES = [
	defPass59Rule("no-uint8array-empty-every-some", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.(?:every|some)\s*\(/u, "Calling `.every()` / `.some()` on empty `new Uint8Array(0)` is vacuously constant."),
	defPass59Rule("no-uint8array-empty-slice", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.slice\s*\(\s*\)/u, "Use `new Uint8Array(0)` directly instead of `new Uint8Array(0).slice()`.", "code", true),
	defPass59Rule("no-uint8array-empty-join", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.join\s*\(\s*\)/u, "`new Uint8Array(0).join()` always returns `''`.", "code", true),
	defPass59Rule("no-uint8array-empty-tostring", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.toString\s*\(\s*\)/u, "`new Uint8Array(0).toString()` always returns `''`.", "code", true),
	defPass59Rule("no-uint8array-empty-length", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.length\b/u, "`new Uint8Array(0).length` is always constant `0`.", "code", true),
	defPass59Rule("no-uint8array-empty-byteoffset", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.byteOffset\b/u, "`new Uint8Array(0).byteOffset` is always constant `0`.", "code", true),
	defPass59Rule("no-uint8array-empty-find", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.(?:find|findIndex|findLast|findLastIndex)\s*\(/u, "Searching empty `new Uint8Array(0)` always returns `undefined` or `-1`."),
	defPass59Rule("no-uint8array-empty-filter-map", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.(?:filter|map)\s*\(/u, "Mapping or filtering empty `new Uint8Array(0)` runs zero iterations."),
	defPass59Rule("no-string-empty-charcodeat", "error-hygiene", /['"]['"]\.charCodeAt\s*\(\s*\d+\s*\)/u, "`''.charCodeAt(n)` always evaluates to `NaN`.", "code-with-strings", false, true),
	defPass59Rule("no-uint8array-empty-search", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.(?:indexOf|lastIndexOf|includes)\s*\(/u, "Searching empty `new Uint8Array(0)` always returns `-1` or `false`."),
	defPass59Rule("no-uint8array-empty-reorder", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.(?:toReversed|toSorted)\s*\(\s*\)/u, "Use `new Uint8Array(0)` directly instead of `.toReversed()` / `.toSorted()` on an empty view.", "code", true),
	defPass59Rule("no-uint8array-empty-fill", "v8-perf", /\bnew\s+Uint8Array\s*\(\s*0\s*\)\.fill\s*\(/u, "Calling `.fill()` on empty `new Uint8Array(0)` is always a no-op."),
	defPass59Rule("no-string-empty-localecompare-self", "v8-perf", /['"]['"]\.localeCompare\s*\(\s*['"]['"]\s*\)/u, "`''.localeCompare('')` always returns `0`.", "code-with-strings", true, true),
	defPass59Rule("no-string-empty-iswellformed", "v8-perf", /['"]['"]\.isWellFormed\s*\(\s*\)/u, "`''.isWellFormed()` always returns `true`.", "code-with-strings", true, true),
	defPass59Rule("no-string-empty-towellformed", "v8-perf", /['"]['"]\.toWellFormed\s*\(\s*\)/u, "`''.toWellFormed()` always returns `''`.", "code-with-strings", true, true),
	defPass59Rule("no-new-map-from-empty-set", "v8-perf", /\bnew\s+Map\s*\(\s*new\s+Set\s*\(\s*\)\s*\)/u, "Use `new Map()` instead of `new Map(new Set())`.", "code", true),
	defPass59Rule("no-array-from-empty-u8", "v8-perf", /\bArray\.from\s*\(\s*new\s+Uint8Array\s*\(\s*0\s*\)\s*\)/u, "`Array.from(new Uint8Array(0))` always allocates an empty `[]`.", "code", true),
	defPass59Rule("no-new-set-from-empty-map", "v8-perf", /\bnew\s+Set\s*\(\s*new\s+Map\s*\(\s*\)\s*\)/u, "Use `new Set()` instead of `new Set(new Map())`.", "code", true),
	defPass59Rule("no-new-set-from-empty-u8", "v8-perf", /\bnew\s+Set\s*\(\s*new\s+Uint8Array\s*\(\s*0\s*\)\s*\)/u, "Use `new Set()` instead of `new Set(new Uint8Array(0))`.", "code", true),
	defPass59Rule("no-number-isinteger-number-infinity", "v8-perf", /\bNumber\.(?:isInteger|isSafeInteger)\s*\(\s*Number\.(?:POSITIVE|NEGATIVE)_INFINITY\s*\)/u, "`Number.isInteger`/`isSafeInteger(Number.*_INFINITY)` always returns `false`.", "code", true)
];
const PASS59_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-uint8array-empty-every-some": "Eliminates vacuously constant `.every()`/`.some()` on `new Uint8Array(0)`",
	"no-uint8array-empty-slice": "Replaces `new Uint8Array(0).slice()` with `new Uint8Array(0)`",
	"no-uint8array-empty-join": "Replaces constant `new Uint8Array(0).join()` with `''`",
	"no-uint8array-empty-tostring": "Replaces constant `new Uint8Array(0).toString()` with `''`",
	"no-uint8array-empty-length": "Replaces constant `new Uint8Array(0).length` with `0`",
	"no-uint8array-empty-byteoffset": "Replaces constant `new Uint8Array(0).byteOffset` with `0`",
	"no-uint8array-empty-find": "Eliminates guaranteed-miss `.find*()` calls on `new Uint8Array(0)`",
	"no-uint8array-empty-filter-map": "Eliminates zero-iteration `.filter()`/`.map()` on `new Uint8Array(0)`",
	"no-string-empty-charcodeat": "Catches guaranteed `NaN` from `''.charCodeAt(n)`",
	"no-uint8array-empty-search": "Eliminates guaranteed-miss searches on `new Uint8Array(0)`",
	"no-uint8array-empty-reorder": "Replaces `new Uint8Array(0).toReversed()`/`.toSorted()` with `new Uint8Array(0)`",
	"no-uint8array-empty-fill": "Eliminates no-op `.fill()` calls on `new Uint8Array(0)`",
	"no-string-empty-localecompare-self": "Replaces constant `''.localeCompare('')` with `0`",
	"no-string-empty-iswellformed": "Replaces constant `''.isWellFormed()` with `true`",
	"no-string-empty-towellformed": "Replaces constant `''.toWellFormed()` with `''`",
	"no-new-map-from-empty-set": "Replaces `new Map(new Set())` with `new Map()`",
	"no-array-from-empty-u8": "Replaces `Array.from(new Uint8Array(0))` with `[]`",
	"no-new-set-from-empty-map": "Replaces `new Set(new Map())` with `new Set()`",
	"no-new-set-from-empty-u8": "Replaces `new Set(new Uint8Array(0))` with `new Set()`",
	"no-number-isinteger-number-infinity": "Replaces constant `Number.isInteger(Number.*_INFINITY)` with `false`"
});

function defPass60Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS60_SOURCE_INVARIANT_RULES = [
	defPass60Rule("no-ts-this-parameter-type-prim", "type-safety", /\bThisParameterType<\s*(?:string|number|boolean|symbol|bigint)\s*>/u, "`ThisParameterType` on a primitive type always evaluates to `unknown`.", "code", true),
	defPass60Rule("no-ts-omit-this-parameter-prim", "type-safety", /\bOmitThisParameter<\s*(?:string|number|boolean|symbol|bigint)\s*>/u, "`OmitThisParameter` on a primitive type is a no-op.", "code", true),
	defPass60Rule("no-ts-return-type-prim", "type-safety", /\bReturnType<\s*(?:string|number|boolean|symbol|bigint)\s*>/u, "`ReturnType` on a primitive type fails the function constraint."),
	defPass60Rule("no-ts-parameters-prim", "type-safety", /\bParameters<\s*(?:string|number|boolean|symbol|bigint)\s*>/u, "`Parameters` on a primitive type fails the function constraint."),
	defPass60Rule("no-ts-constructor-params-prim", "type-safety", /\bConstructorParameters<\s*(?:string|number|boolean|symbol|bigint)\s*>/u, "`ConstructorParameters` on a primitive type fails the constructor constraint."),
	defPass60Rule("no-ts-instance-type-prim", "type-safety", /\bInstanceType<\s*(?:string|number|boolean|symbol|bigint)\s*>/u, "`InstanceType` on a primitive type fails the constructor constraint."),
	defPass60Rule("no-ts-uppercase-non-string-prim", "type-safety", /\bUppercase<\s*(?:number|boolean|symbol|bigint)\s*>/u, "`Uppercase` on a non-string primitive fails the `string` constraint."),
	defPass60Rule("no-ts-lowercase-non-string-prim", "type-safety", /\bLowercase<\s*(?:number|boolean|symbol|bigint)\s*>/u, "`Lowercase` on a non-string primitive fails the `string` constraint."),
	defPass60Rule("no-ts-capitalize-non-string-prim", "type-safety", /\bCapitalize<\s*(?:number|boolean|symbol|bigint)\s*>/u, "`Capitalize` on a non-string primitive fails the `string` constraint."),
	defPass60Rule("no-ts-uncapitalize-non-string-prim", "type-safety", /\bUncapitalize<\s*(?:number|boolean|symbol|bigint)\s*>/u, "`Uncapitalize` on a non-string primitive fails the `string` constraint."),
	defPass60Rule("no-ts-record-boolean-or-bigint-key", "type-safety", /\bRecord<\s*(?:boolean|bigint)\s*,/u, "`Record<boolean|bigint, V>` fails the `PropertyKey` constraint."),
	defPass60Rule("no-ts-exclude-bigint-symbol-disjoint", "type-safety", /\bExclude<\s*(?:bigint\s*,\s*(?:string|number|boolean|symbol)|symbol\s*,\s*(?:string|number|boolean|bigint))\s*>/u, "`Exclude` across disjoint `bigint`/`symbol` primitives is a no-op.", "code", true),
	defPass60Rule("no-ts-extract-bigint-symbol-disjoint", "type-safety", /\bExtract<\s*(?:bigint\s*,\s*(?:string|number|boolean|symbol)|symbol\s*,\s*(?:string|number|boolean|bigint))\s*>/u, "`Extract` across disjoint `bigint`/`symbol` primitives always evaluates to `never`.", "code", true),
	defPass60Rule("no-ts-nonnullable-empty-tuple", "type-safety", /\bNonNullable<\s*\[\s*\]\s*>/u, "`NonNullable<[]>` is a no-op; use `[]` directly.", "code", true),
	defPass60Rule("no-ts-awaited-empty-tuple", "type-safety", /\bAwaited<\s*\[\s*\]\s*>/u, "`Awaited<[]>` is a no-op; use `[]` directly.", "code", true),
	defPass60Rule("no-ts-omit-pick-empty-tuple", "type-safety", /\b(?:Omit|Pick)<\s*\[\s*\]\s*,/u, "Avoid `Omit<[], K>` / `Pick<[], K>` on an empty tuple type."),
	defPass60Rule("no-ts-required-empty-tuple", "type-safety", /\bRequired<\s*\[\s*\]\s*>/u, "`Required<[]>` is a no-op; use `[]` directly.", "code", true),
	defPass60Rule("no-ts-partial-empty-tuple", "type-safety", /\bPartial<\s*\[\s*\]\s*>/u, "`Partial<[]>` is a no-op; use `[]` directly.", "code", true),
	defPass60Rule("no-ts-readonly-empty-tuple", "type-safety", /\bReadonly<\s*\[\s*\]\s*>/u, "Prefer `readonly []` over `Readonly<[]>`.", "code", true),
	defPass60Rule("no-ts-noinfer-empty-tuple", "type-safety", /\bNoInfer<\s*\[\s*\]\s*>/u, "`NoInfer<[]>` is a no-op; use `[]` directly.", "code", true)
];
const PASS60_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-ts-this-parameter-type-prim": "Simplifies `ThisParameterType` on primitives to `unknown`",
	"no-ts-omit-this-parameter-prim": "Unwraps no-op `OmitThisParameter` on primitives",
	"no-ts-return-type-prim": "Catches invalid `ReturnType` on primitive types",
	"no-ts-parameters-prim": "Catches invalid `Parameters` on primitive types",
	"no-ts-constructor-params-prim": "Catches invalid `ConstructorParameters` on primitive types",
	"no-ts-instance-type-prim": "Catches invalid `InstanceType` on primitive types",
	"no-ts-uppercase-non-string-prim": "Catches invalid `Uppercase` on non-string primitives",
	"no-ts-lowercase-non-string-prim": "Catches invalid `Lowercase` on non-string primitives",
	"no-ts-capitalize-non-string-prim": "Catches invalid `Capitalize` on non-string primitives",
	"no-ts-uncapitalize-non-string-prim": "Catches invalid `Uncapitalize` on non-string primitives",
	"no-ts-record-boolean-or-bigint-key": "Catches invalid `Record<boolean|bigint, V>` key constraints",
	"no-ts-exclude-bigint-symbol-disjoint": "Simplifies no-op `Exclude` over disjoint `bigint`/`symbol` types",
	"no-ts-extract-bigint-symbol-disjoint": "Simplifies disjoint `bigint`/`symbol` `Extract` to `never`",
	"no-ts-nonnullable-empty-tuple": "Removes no-op `NonNullable<[]>` wrappers",
	"no-ts-awaited-empty-tuple": "Removes no-op `Awaited<[]>` wrappers",
	"no-ts-omit-pick-empty-tuple": "Catches degenerate `Omit<[], K>` / `Pick<[], K>` types",
	"no-ts-required-empty-tuple": "Removes no-op `Required<[]>` wrappers",
	"no-ts-partial-empty-tuple": "Removes no-op `Partial<[]>` wrappers",
	"no-ts-readonly-empty-tuple": "Replaces `Readonly<[]>` with `readonly []`",
	"no-ts-noinfer-empty-tuple": "Removes no-op `NoInfer<[]>` wrappers"
});

function defPass61Rule(id, category, pattern, message, target = "code") {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable: false,
		fileFilter: void 0
	};
}
const PASS61_SOURCE_INVARIANT_RULES = [
	defPass61Rule("no-new-weakset-primitive-elem", "error-hygiene", /\bnew\s+WeakSet\s*\(\s*\[\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*[,\]]/u, "`new WeakSet()` values must be objects or unregistered symbols (throws `TypeError`).", "code-with-strings"),
	defPass61Rule("no-new-weakmap-primitive-key", "error-hygiene", /\bnew\s+WeakMap\s*\(\s*\[\s*\[\s*(?:null|undefined|true|false|\d+|['"][^'"\n]*['"])\s*,/u, "`new WeakMap()` keys must be objects or unregistered symbols (throws `TypeError`).", "code-with-strings"),
	defPass61Rule("no-object-getownpropdesc-null-undef", "error-hygiene", /\bObject\.getOwnPropertyDescriptor\s*\(\s*(?:null|undefined)\s*,/u, "`Object.getOwnPropertyDescriptor(null|undefined, k)` always throws `TypeError`."),
	defPass61Rule("no-object-getownpropnames-null-undef", "error-hygiene", /\bObject\.getOwnPropertyNames\s*\(\s*(?:null|undefined)\s*\)/u, "`Object.getOwnPropertyNames(null|undefined)` always throws `TypeError`."),
	defPass61Rule("no-object-getownpropsymbols-null-undef", "error-hygiene", /\bObject\.getOwnPropertySymbols\s*\(\s*(?:null|undefined)\s*\)/u, "`Object.getOwnPropertySymbols(null|undefined)` always throws `TypeError`."),
	defPass61Rule("no-object-getownpropdescs-null-undef", "error-hygiene", /\bObject\.getOwnPropertyDescriptors\s*\(\s*(?:null|undefined)\s*\)/u, "`Object.getOwnPropertyDescriptors(null|undefined)` always throws `TypeError`."),
	defPass61Rule("no-object-getprototypeof-null-undef", "error-hygiene", /\bObject\.getPrototypeOf\s*\(\s*(?:null|undefined)\s*\)/u, "`Object.getPrototypeOf(null|undefined)` always throws `TypeError`."),
	defPass61Rule("no-object-hasown-null-undef", "error-hygiene", /\bObject\.hasOwn\s*\(\s*(?:null|undefined)\s*,/u, "`Object.hasOwn(null|undefined, k)` always throws `TypeError`."),
	defPass61Rule("no-object-keys-null-undef", "error-hygiene", /\bObject\.(?:keys|values|entries)\s*\(\s*(?:null|undefined)\s*\)/u, "`Object.keys/values/entries(null|undefined)` always throws `TypeError`."),
	defPass61Rule("no-object-fromentries-primitive", "error-hygiene", /\bObject\.fromEntries\s*\(\s*(?:null|undefined|true|false|\d+)\s*\)/u, "`Object.fromEntries()` requires an iterable of pairs (throws `TypeError` on primitives)."),
	defPass61Rule("no-object-assign-null-undef-target", "error-hygiene", /\bObject\.assign\s*\(\s*(?:null|undefined)\s*[,)]/u, "`Object.assign(null|undefined, ...)` always throws `TypeError`."),
	defPass61Rule("no-object-create-primitive-proto", "error-hygiene", /\bObject\.create\s*\(\s*(?:undefined|true|false|\d+|['"][^'"\n]*['"])\s*[,)]/u, "`Object.create()` prototype must be an object or `null` (throws `TypeError`).", "code-with-strings"),
	defPass61Rule("no-object-groupby-null-undef", "error-hygiene", /\bObject\.groupBy\s*\(\s*(?:null|undefined)\s*,/u, "`Object.groupBy(null|undefined, fn)` always throws `TypeError`."),
	defPass61Rule("no-map-groupby-null-undef", "error-hygiene", /\bMap\.groupBy\s*\(\s*(?:null|undefined)\s*,/u, "`Map.groupBy(null|undefined, fn)` always throws `TypeError`."),
	defPass61Rule("no-array-from-null-undef", "error-hygiene", /\bArray\.from\s*\(\s*(?:null|undefined)\s*[,)]/u, "`Array.from(null|undefined)` always throws `TypeError`."),
	defPass61Rule("no-array-from-async-null-undef", "error-hygiene", /\bArray\.fromAsync\s*\(\s*(?:null|undefined)\s*[,)]/u, "`Array.fromAsync(null|undefined)` always rejects with `TypeError`."),
	defPass61Rule("no-iterator-from-null-undef", "error-hygiene", /\bIterator\.from\s*\(\s*(?:null|undefined)\s*\)/u, "`Iterator.from(null|undefined)` always throws `TypeError`."),
	defPass61Rule("no-unused-new-url-pattern-stmt", "v8-perf", /^[ \t]*new\s+URLPattern\s*\([^)\n]*\)\s*;?[ \t]*$/mu, "Remove discarded `new URLPattern()` allocation statement."),
	defPass61Rule("no-unused-new-compression-stream-stmt", "v8-perf", /^[ \t]*new\s+(?:Compression|Decompression)Stream\s*\([^)\n]+\)\s*;?[ \t]*$/mu, "Remove discarded `new CompressionStream()` / `DecompressionStream()` statement."),
	defPass61Rule("no-unused-new-broadcast-channel-stmt", "v8-perf", /^[ \t]*new\s+BroadcastChannel\s*\([^)\n]+\)\s*;?[ \t]*$/mu, "Remove discarded `new BroadcastChannel()` allocation statement.")
];
const PASS61_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-new-weakset-primitive-elem": "Prevents `TypeError` from primitive elements in `new WeakSet()`",
	"no-new-weakmap-primitive-key": "Prevents `TypeError` from primitive keys in `new WeakMap()`",
	"no-object-getownpropdesc-null-undef": "Prevents `TypeError` from nullish targets in `Object.getOwnPropertyDescriptor()`",
	"no-object-getownpropnames-null-undef": "Prevents `TypeError` from nullish targets in `Object.getOwnPropertyNames()`",
	"no-object-getownpropsymbols-null-undef": "Prevents `TypeError` from nullish targets in `Object.getOwnPropertySymbols()`",
	"no-object-getownpropdescs-null-undef": "Prevents `TypeError` from nullish targets in `Object.getOwnPropertyDescriptors()`",
	"no-object-getprototypeof-null-undef": "Prevents `TypeError` from nullish targets in `Object.getPrototypeOf()`",
	"no-object-hasown-null-undef": "Prevents `TypeError` from nullish targets in `Object.hasOwn()`",
	"no-object-keys-null-undef": "Prevents `TypeError` from nullish targets in `Object.keys/values/entries()`",
	"no-object-fromentries-primitive": "Prevents `TypeError` from non-iterable primitives in `Object.fromEntries()`",
	"no-object-assign-null-undef-target": "Prevents `TypeError` from nullish targets in `Object.assign()`",
	"no-object-create-primitive-proto": "Prevents `TypeError` from invalid primitive prototypes in `Object.create()`",
	"no-object-groupby-null-undef": "Prevents `TypeError` from nullish iterables in `Object.groupBy()`",
	"no-map-groupby-null-undef": "Prevents `TypeError` from nullish iterables in `Map.groupBy()`",
	"no-array-from-null-undef": "Prevents `TypeError` from nullish sources in `Array.from()`",
	"no-array-from-async-null-undef": "Prevents `TypeError` rejections from nullish sources in `Array.fromAsync()`",
	"no-iterator-from-null-undef": "Prevents `TypeError` from nullish inputs in `Iterator.from()`",
	"no-unused-new-url-pattern-stmt": "Removes discarded `new URLPattern()` allocation statements",
	"no-unused-new-compression-stream-stmt": "Removes discarded `new CompressionStream()` / `DecompressionStream()` statements",
	"no-unused-new-broadcast-channel-stmt": "Removes discarded `new BroadcastChannel()` allocation statements"
});

const EXTENDED_SOURCE_INVARIANT_RULES = [
	...PASS12_SOURCE_INVARIANT_RULES,
	...PASS13_SOURCE_INVARIANT_RULES,
	...PASS14_SOURCE_INVARIANT_RULES,
	...PASS15_SOURCE_INVARIANT_RULES,
	...PASS16_SOURCE_INVARIANT_RULES,
	...PASS17_SOURCE_INVARIANT_RULES,
	...PASS18_SOURCE_INVARIANT_RULES,
	...PASS19_SOURCE_INVARIANT_RULES,
	...PASS20_SOURCE_INVARIANT_RULES,
	...PASS21_SOURCE_INVARIANT_RULES,
	...PASS22_SOURCE_INVARIANT_RULES,
	...PASS23_SOURCE_INVARIANT_RULES,
	...PASS24_SOURCE_INVARIANT_RULES,
	...PASS25_SOURCE_INVARIANT_RULES,
	...PASS26_SOURCE_INVARIANT_RULES,
	...PASS27_SOURCE_INVARIANT_RULES,
	...PASS28_SOURCE_INVARIANT_RULES,
	...PASS29_SOURCE_INVARIANT_RULES,
	...PASS30_SOURCE_INVARIANT_RULES,
	...PASS31_SOURCE_INVARIANT_RULES,
	...PASS32_SOURCE_INVARIANT_RULES,
	...PASS33_SOURCE_INVARIANT_RULES,
	...PASS34_SOURCE_INVARIANT_RULES,
	...PASS35_SOURCE_INVARIANT_RULES,
	...PASS36_SOURCE_INVARIANT_RULES,
	...PASS37_SOURCE_INVARIANT_RULES,
	...PASS38_SOURCE_INVARIANT_RULES,
	...PASS39_SOURCE_INVARIANT_RULES,
	...PASS40_SOURCE_INVARIANT_RULES,
	...PASS41_SOURCE_INVARIANT_RULES,
	...PASS42_SOURCE_INVARIANT_RULES,
	...PASS43_SOURCE_INVARIANT_RULES,
	...PASS44_SOURCE_INVARIANT_RULES,
	...PASS45_SOURCE_INVARIANT_RULES,
	...PASS46_SOURCE_INVARIANT_RULES,
	...PASS47_SOURCE_INVARIANT_RULES,
	...PASS48_SOURCE_INVARIANT_RULES,
	...PASS49_SOURCE_INVARIANT_RULES,
	...PASS50_SOURCE_INVARIANT_RULES,
	...PASS51_SOURCE_INVARIANT_RULES,
	...PASS52_SOURCE_INVARIANT_RULES,
	...PASS53_SOURCE_INVARIANT_RULES,
	...PASS54_SOURCE_INVARIANT_RULES,
	...PASS55_SOURCE_INVARIANT_RULES,
	...PASS56_SOURCE_INVARIANT_RULES,
	...PASS57_SOURCE_INVARIANT_RULES,
	...PASS58_SOURCE_INVARIANT_RULES,
	...PASS59_SOURCE_INVARIANT_RULES,
	...PASS60_SOURCE_INVARIANT_RULES,
	...PASS61_SOURCE_INVARIANT_RULES
];
const EXTENDED_SOURCE_INVARIANT_WINS = Object.freeze({
	...PASS12_SOURCE_INVARIANT_WINS,
	...PASS13_SOURCE_INVARIANT_WINS,
	...PASS14_SOURCE_INVARIANT_WINS,
	...PASS15_SOURCE_INVARIANT_WINS,
	...PASS16_SOURCE_INVARIANT_WINS,
	...PASS17_SOURCE_INVARIANT_WINS,
	...PASS18_SOURCE_INVARIANT_WINS,
	...PASS19_SOURCE_INVARIANT_WINS,
	...PASS20_SOURCE_INVARIANT_WINS,
	...PASS21_SOURCE_INVARIANT_WINS,
	...PASS22_SOURCE_INVARIANT_WINS,
	...PASS23_SOURCE_INVARIANT_WINS,
	...PASS24_SOURCE_INVARIANT_WINS,
	...PASS25_SOURCE_INVARIANT_WINS,
	...PASS26_SOURCE_INVARIANT_WINS,
	...PASS27_SOURCE_INVARIANT_WINS,
	...PASS28_SOURCE_INVARIANT_WINS,
	...PASS29_SOURCE_INVARIANT_WINS,
	...PASS30_SOURCE_INVARIANT_WINS,
	...PASS31_SOURCE_INVARIANT_WINS,
	...PASS32_SOURCE_INVARIANT_WINS,
	...PASS33_SOURCE_INVARIANT_WINS,
	...PASS34_SOURCE_INVARIANT_WINS,
	...PASS35_SOURCE_INVARIANT_WINS,
	...PASS36_SOURCE_INVARIANT_WINS,
	...PASS37_SOURCE_INVARIANT_WINS,
	...PASS38_SOURCE_INVARIANT_WINS,
	...PASS39_SOURCE_INVARIANT_WINS,
	...PASS40_SOURCE_INVARIANT_WINS,
	...PASS41_SOURCE_INVARIANT_WINS,
	...PASS42_SOURCE_INVARIANT_WINS,
	...PASS43_SOURCE_INVARIANT_WINS,
	...PASS44_SOURCE_INVARIANT_WINS,
	...PASS45_SOURCE_INVARIANT_WINS,
	...PASS46_SOURCE_INVARIANT_WINS,
	...PASS47_SOURCE_INVARIANT_WINS,
	...PASS48_SOURCE_INVARIANT_WINS,
	...PASS49_SOURCE_INVARIANT_WINS,
	...PASS50_SOURCE_INVARIANT_WINS,
	...PASS51_SOURCE_INVARIANT_WINS,
	...PASS52_SOURCE_INVARIANT_WINS,
	...PASS53_SOURCE_INVARIANT_WINS,
	...PASS54_SOURCE_INVARIANT_WINS,
	...PASS55_SOURCE_INVARIANT_WINS,
	...PASS56_SOURCE_INVARIANT_WINS,
	...PASS57_SOURCE_INVARIANT_WINS,
	...PASS58_SOURCE_INVARIANT_WINS,
	...PASS59_SOURCE_INVARIANT_WINS,
	...PASS60_SOURCE_INVARIANT_WINS,
	...PASS61_SOURCE_INVARIANT_WINS
});

function defExtraRule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const EXTRA_SOURCE_INVARIANT_RULES = [
	defExtraRule("no-uncached-for-length", "v8-perf", /\bfor\s*\(\s*let\s+([A-Za-z_$][\w$]*)\s*=\s*[^;]+;\s*\1\s*<\s*[A-Za-z_$][\w$.[\]'"]*\.length\s*;/u, "Cache `.length` in the `for` loop head (`for (let i = 0, { length } = arr; i < length; i += 1)`).", "code", true),
	defExtraRule("no-increment-decrement-operator", "modern-node", /(?:[A-Za-z0-9_$\])]\s*(?:\+\+|--)|(?:\+\+|--)\s*[A-Za-z_$])/u, "Use explicit `+= 1` / `-= 1` instead of `++` / `--` to avoid postfix-return off-by-one bugs.", "code", true),
	defExtraRule("no-loose-equality", "type-safety", /(?:^|[^!=<>])==(?!=)|(?:^|[^!])!=(?!=)/u, "Use strict equality (`===` / `!==`) instead of coercive `==` / `!=`."),
	defExtraRule("no-slow-null-prototype", "v8-perf", /\bObject\.create\s*\(\s*null\s*\)/u, "Prefer `{ __proto__: null }` over `Object.create(null)` for faster V8 null-prototype allocation.", "code", true),
	defExtraRule("no-indexof-boolean", "modern-node", /\.indexOf\s*\([^)]+\)\s*(?:[!=]==\s*-1|<\s*0|>=\s*0)/u, "Use `.includes()` instead of `.indexOf(...) !== -1` / `=== -1` / `>= 0` / `< 0` for membership checks."),
	defExtraRule("no-new-regexp-static-literal", "v8-perf", /\bnew\s+RegExp\s*\(\s*['"][^'"]*['"](?:\s*,\s*['"][^'"]*['"])?\s*\)/u, "Use a regex literal `/.../` instead of `new RegExp(\"...\")` for static patterns.", "code-with-strings"),
	defExtraRule("no-math-pow", "modern-node", /\bMath\.pow\s*\(/u, "Use the `**` exponentiation operator instead of `Math.pow()`."),
	defExtraRule("no-array-concat-empty", "v8-perf", /\[\s*\]\.concat\s*\(/u, "Use array spread (`[...arr]`) instead of `[].concat(...)`."),
	defExtraRule("no-apply-spread", "v8-perf", /\.apply\s*\(\s*(?:null|undefined|Math)\s*,/u, "Use spread arguments (`fn(...args)`) instead of `.apply(null/undefined/Math, args)`."),
	defExtraRule("no-void-zero", "modern-node", /\bvoid\s+0\b/u, "Use `undefined` instead of minifier-style `void 0`.", "code", true),
	defExtraRule("no-legacy-global-identifier", "modern-node", /(?:^|[^\w.$])global\.[A-Za-z_$]/u, "Use standard `globalThis` instead of Node-legacy `global`.", "code", true),
	defExtraRule("no-with-statement", "v8-perf", /\bwith\s*\(/u, "Avoid `with (...)` statements (SyntaxError in strict mode and severe V8 scope deopt)."),
	defExtraRule("no-timer-string-eval", "security", /\bset(?:Timeout|Interval)\s*\(\s*['"`]/u, "Avoid passing string code to `setTimeout`/`setInterval` (implicit `eval`); pass a function.", "code-with-strings"),
	defExtraRule("no-console-debug-trace", "tooling", /\bconsole\.(?:debug|trace|dir|table|time|timeEnd)\s*\(/u, "Remove stray `console.debug`/`trace`/`dir`/`table`/`time` diagnostics from authored source."),
	defExtraRule("no-os-platform-arch-call", "v8-perf", /\bos\.(?:platform|arch)\s*\(\s*\)/u, "Read cached `process.platform` / `process.arch` instead of calling `os.platform()` / `os.arch()`.", "code", true),
	defExtraRule("no-deprecated-string-trim-aliases", "modern-node", /\.trim(?:Left|Right)\s*\(\s*\)/u, "Use `.trimStart()` / `.trimEnd()` instead of deprecated Annex B `.trimLeft()` / `.trimRight()`.", "code", true),
	defExtraRule("no-deprecated-date-methods", "modern-node", /\.(?:getYear|setYear|toGMTString)\s*\(/u, "Use `.getFullYear()` / `.setFullYear()` / `.toUTCString()` instead of deprecated Y2K-era Date methods."),
	defExtraRule("no-deprecated-proto-accessors", "security", /\.(?:__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__)\s*\(|\barguments\.(?:callee|caller)\b/u, "Avoid deprecated Annex B prototype accessors and `arguments.callee`/`caller`."),
	defExtraRule("no-promise-reject-literal", "error-hygiene", /\b(?:Promise\.)?reject\s*\(\s*(?:['"`]|\d+|true|false|null|undefined)\b/u, "Reject promises with an `Error` instance instead of a primitive literal to preserve stack traces.", "code-with-strings"),
	defExtraRule("no-deprecated-node-internals", "security", /\bprocess\.(?:_linkedBinding|binding)\s*\(|\brequire\.cache\b|\bpseudoRandomBytes\s*\(|\butil\.is(?:Array|Object|String|Number|Function|Null|RegExp|Date|Error)\s*\(/u, "Avoid undocumented/removed Node internals (`process.binding`, `require.cache`, `pseudoRandomBytes`, `util.is*`).")
];
const EXTRA_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-uncached-for-length": "Caches loop bounds in `{ length } = arr` for predictable V8 tight loops",
	"no-increment-decrement-operator": "Eliminates postfix-return off-by-one hazards with explicit `+= 1` / `-= 1`",
	"no-loose-equality": "Eliminates implicit JS type coercion bugs via `===` / `!==`",
	"no-slow-null-prototype": "Uses fast V8 `{ __proto__: null }` literals instead of `Object.create(null)`",
	"no-indexof-boolean": "Clarifies membership checks with `.includes()` instead of `-1` index sentinels",
	"no-new-regexp-static-literal": "Compiles static regex patterns ahead of time as `/.../` literals",
	"no-math-pow": "Uses native `**` exponentiation instead of `Math.pow()`",
	"no-array-concat-empty": "Replaces `[].concat(...)` with concise `[...arr]` array spread",
	"no-apply-spread": "Eliminates `.apply(null/Math, args)` frame overhead via spread calls",
	"no-void-zero": "Uses readable `undefined` instead of minifier `void 0`",
	"no-legacy-global-identifier": "Uses cross-runtime standard `globalThis` instead of Node-legacy `global`",
	"no-with-statement": "Blocks scope-deoptimizing `with (...)` statements forbidden in strict mode",
	"no-timer-string-eval": "Blocks implicit `eval` via string callbacks in `setTimeout`/`setInterval`",
	"no-console-debug-trace": "Keeps stray `console.debug`/`trace`/`dir`/`time` calls out of production source",
	"no-os-platform-arch-call": "Reads cached `process.platform`/`process.arch` instead of C++ `os` calls",
	"no-deprecated-string-trim-aliases": "Replaces Annex B `.trimLeft()`/`.trimRight()` with `.trimStart()`/`.trimEnd()`",
	"no-deprecated-date-methods": "Blocks Y2K-era `.getYear()`/`.setYear()`/`.toGMTString()` Date methods",
	"no-deprecated-proto-accessors": "Blocks deprecated `__defineGetter__`/`__lookupGetter__` and `arguments.callee`",
	"no-promise-reject-literal": "Preserves async Error stack traces by rejecting with `Error` instances",
	"no-deprecated-node-internals": "Blocks private/removed `process.binding`, `require.cache`, and `util.is*` APIs"
});

const isNotCodifyRuleFile = (rel) => !rel.startsWith("packages/check/codify/");
function defPass4Rule(id, category, pattern, message, target = "code", autoFixable = false, fileFilter) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter
	};
}
const PASS4_SOURCE_INVARIANT_RULES = [
	defPass4Rule("no-npx-dlx-in-source", "security", /(?:\[\s*['"](?:npx|bunx)['"]|\b(?:npx\s+-y|pnpm\s+dlx|yarn\s+dlx)\b)/u, "Avoid unpinned `npx`/`bunx`/`pnpm dlx`/`yarn dlx` execution in source; invoke pinned local binaries directly.", "code-with-strings", false, isNotCodifyRuleFile),
	defPass4Rule("no-object-assign-json-parse", "security", /\bObject\.assign\s*\([^,\n]+,\s*JSON\.parse\s*\(/u, "Avoid `Object.assign(target, JSON.parse(...))` (prototype-pollution risk on `\"__proto__\"`); copy own safe keys explicitly."),
	defPass4Rule("no-set-prototype-of", "v8-perf", /\b(?:Object|Reflect)\.setPrototypeOf\s*\(/u, "Avoid `Object.setPrototypeOf()`/`Reflect.setPrototypeOf()` (severe V8 prototype-chain deopt); construct with the final prototype."),
	defPass4Rule("no-compare-nan", "type-safety", /[!=]==\s*NaN\b|\bNaN\s*[!=]==/u, "Direct comparison with `NaN` is always false/true; use `Number.isNaN()`.", "code", true),
	defPass4Rule("no-compare-neg-zero", "type-safety", /[!=]==\s*-0(?![.\d])/u, "In JavaScript `0 === -0` is true; use `Object.is(x, -0)` to distinguish negative zero."),
	defPass4Rule("no-new-symbol-bigint", "type-safety", /\bnew\s+(?:Symbol|BigInt)\s*\(/u, "`Symbol` and `BigInt` are not constructors and throw `TypeError` with `new`; call them directly."),
	defPass4Rule("no-negated-instanceof-in", "type-safety", /(?:^|[^\w$])![A-Za-z_$][\w$.]*\s+(?:instanceof|in)\b/u, "Negated left-hand side of `instanceof`/`in` binds tightly (`(!x) instanceof T`); wrap as `!(x instanceof T)` or `!(k in obj)`."),
	defPass4Rule("no-empty-destructuring", "error-hygiene", /\b(?:const|let)\s+(?:\{\s*\}|\[\s*\])\s*=/u, "Avoid empty destructuring patterns (`const {} = ...` / `const [] = ...`)."),
	defPass4Rule("no-empty-else-finally", "error-hygiene", /\b(?:else|finally)\s*\{\s*\}/u, "Remove empty `else {}` / `finally {}` blocks."),
	defPass4Rule("no-filter-length-existence", "v8-perf", /\.filter\s*\((?:[^()\n]|\([^()\n]*\))+\)\.length\s*(?:[!=]==\s*0|>\s*0)/u, "Avoid allocating an intermediate array with `.filter(...).length > 0`/`=== 0`; use `.some(...)`."),
	defPass4Rule("no-map-flat-one", "v8-perf", /\.map\s*\((?:[^()\n]|\([^()\n]*\))+\)\.flat\s*\(\s*1?\s*\)/u, "Use single-pass `.flatMap(...)` instead of `.map(...).flat()`."),
	defPass4Rule("no-redundant-slice-zero", "modern-node", /\.slice\s*\(\s*0\s*\)/u, "Avoid redundant `.slice(0)`; use `[...arr]` for shallow array copies or remove no-op string `.slice(0)`."),
	defPass4Rule("no-deprecated-string-html", "modern-node", /\.(?:anchor|big|blink|bold|fixed|fontcolor|fontsize|italics|link|small|strike|sub|sup)\s*\(/u, "Avoid deprecated Annex B HTML string wrapper methods (`.bold()`, `.link()`, etc.)."),
	defPass4Rule("no-weak-hmac-digest", "security", /\bcreateHmac\s*\(\s*['"](?:md5|sha1)['"]\s*,/u, "Avoid weak `md5`/`sha1` HMAC digests; use `sha256` or `sha512`.", "code-with-strings"),
	defPass4Rule("no-deprecated-querystring", "modern-node", /\bfrom\s+['"](?:node:)?querystring['"]/u, "Avoid legacy `node:querystring` module; use WHATWG `URLSearchParams`.", "code-with-strings"),
	defPass4Rule("no-deprecated-util-legacy", "modern-node", /\butil\.(?:_extend|log|print|puts|debug|error)\s*\(/u, "Avoid removed/deprecated Node `util._extend`/`util.log`/`util.print` helpers."),
	defPass4Rule("no-process-umask-no-arg", "modern-node", /\bprocess\.umask\s*\(\s*\)/u, "Zero-argument `process.umask()` is deprecated and fails in Worker threads."),
	defPass4Rule("no-string-octal-fs-mode", "modern-node", /\bmode\s*:\s*['"]0?[0-7]{3,4}['"]/u, "Use numeric octal literals (`mode: 0o600`, `mode: 0o755`) instead of quoted mode strings.", "code-with-strings", true),
	defPass4Rule("no-console-assert", "error-hygiene", /\bconsole\.assert\s*\(/u, "`console.assert()` logs without throwing; use `node:assert/strict` or throw an `Error`."),
	defPass4Rule("no-indirect-eval", "security", /\(\s*0\s*,\s*eval\s*\)|\b(?:globalThis|window)\.eval\s*\(/u, "Indirect `eval` (`(0, eval)()` / `globalThis.eval()`) is forbidden in committed source.")
];
const PASS4_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-npx-dlx-in-source": "Blocks unpinned runtime package downloads via `npx`/`dlx` in source",
	"no-object-assign-json-parse": "Prevents `__proto__` prototype pollution when merging parsed JSON objects",
	"no-set-prototype-of": "Avoids hidden-class deoptimizations from runtime prototype mutation",
	"no-compare-nan": "Prevents always-false `=== NaN` bugs via `Number.isNaN()`",
	"no-compare-neg-zero": "Prevents `0 === -0` equality traps via `Object.is(x, -0)`",
	"no-new-symbol-bigint": "Prevents runtime `TypeError` from calling `new Symbol()` / `new BigInt()`",
	"no-negated-instanceof-in": "Prevents `!x instanceof T` / `!k in obj` operator-precedence bugs",
	"no-empty-destructuring": "Catches accidental no-op `const {} = ...` / `const [] = ...` bindings",
	"no-empty-else-finally": "Removes dead empty `else {}` / `finally {}` blocks",
	"no-filter-length-existence": "Eliminates intermediate array allocations via `.some()` existence checks",
	"no-map-flat-one": "Eliminates double array allocation via single-pass `.flatMap()`",
	"no-redundant-slice-zero": "Removes redundant `.slice(0)` calls in favor of `[...arr]`",
	"no-deprecated-string-html": "Blocks deprecated Annex B HTML string wrapper methods",
	"no-weak-hmac-digest": "Enforces SHA-256+ digests on HMAC authentication tags",
	"no-deprecated-querystring": "Migrates legacy `node:querystring` imports to WHATWG `URLSearchParams`",
	"no-deprecated-util-legacy": "Blocks removed Node `util._extend`/`util.log`/`util.print` helpers",
	"no-process-umask-no-arg": "Prevents Worker-thread crashes from deprecated zero-arg `process.umask()`",
	"no-string-octal-fs-mode": "Enforces explicit numeric octal file permissions (`0o600`, `0o755`)",
	"no-console-assert": "Prevents silent assertion failures from non-throwing `console.assert()`",
	"no-indirect-eval": "Blocks indirect `eval` bypasses (`(0, eval)()`, `globalThis.eval()`)"
});

function defPass5Rule(id, category, pattern, message, target = "code", autoFixable = false, fileFilter) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: target === "comments",
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter
	};
}
const PASS5_SOURCE_INVARIANT_RULES = [
	defPass5Rule("no-throw-error-without-new", "error-hygiene", /\bthrow\s+(?:Type|Range|Syntax|Reference|URI|Eval|Aggregate)?Error\s*\(/u, "Construct thrown errors explicitly with `new` (`throw new Error(...)`).", "code", true),
	defPass5Rule("no-direct-eval", "security", /(?<![\w.$])eval\s*\(/u, "Avoid direct `eval()` calls (code injection risk and V8 scope deoptimization)."),
	defPass5Rule("no-new-function", "security", /\bnew\s+Function\s*\(/u, "Avoid `new Function(...)` dynamic code generation in committed source."),
	defPass5Rule("no-debugger-statement", "tooling", /^[ \t]*debugger\s*;?[ \t]*$/mu, "Remove committed `debugger` statements.", "code", true),
	defPass5Rule("no-ts-ignore-nocheck", "type-safety", /@ts-(?:ignore|nocheck)\b/u, "Avoid `@ts-ignore`/`@ts-nocheck`; use `@ts-expect-error` with an explanation or fix the type.", "comments"),
	defPass5Rule("no-const-enum", "type-safety", /\bconst\s+enum\b/u, "Avoid `const enum` (incompatible with native Node type-stripping); use `as const` objects."),
	defPass5Rule("no-ts-namespace", "type-safety", /^[ \t]*(?:export\s+)?namespace\s+[A-Za-z_$]/mu, "Avoid TypeScript `namespace` blocks (incompatible with native Node type-stripping); use ES modules."),
	defPass5Rule("no-triple-slash-ref", "esm", /\/\/\/\s*<reference\b/u, "Avoid legacy triple-slash `/// <reference>` directives; use explicit ESM imports.", "comments"),
	defPass5Rule("no-unprefixed-node-builtin", "modern-node", /\bfrom\s+['"](?:(?:fs|path|os|crypto|child_process|url|util|stream|http|https|net|tls|dns|zlib|events|buffer|timers|worker_threads|perf_hooks|readline|module|v8|vm|tty|inspector|async_hooks)(?:\/[a-z]+)?|assert\/strict)['"]/u, "Prefix Node built-in imports with `node:` (e.g. `node:fs`, `node:path`) to prevent package shadowing.", "code-with-strings", true),
	defPass5Rule("no-non-strict-assert-import", "error-hygiene", /\bfrom\s+['"](?:node:)?assert['"]/u, "Import `node:assert/strict` instead of legacy non-strict `node:assert`.", "code-with-strings", true),
	defPass5Rule("no-fs-promises-dot", "modern-node", /\bfs\.promises\b/u, "Import async filesystem helpers directly from `node:fs/promises` instead of `fs.promises`."),
	defPass5Rule("no-tls-reject-unauthorized-false", "security", /\brejectUnauthorized\s*:\s*false\b|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0/u, "Do not disable TLS certificate verification (`rejectUnauthorized: false` or `NODE_TLS_REJECT_UNAUTHORIZED=0`).", "code-with-strings"),
	defPass5Rule("no-buffer-binary-encoding", "modern-node", /\.(?:toString|write|from)\s*\([^)\n]*['"]binary['"]/u, "Avoid deprecated `'binary'` Buffer encoding alias; use `'latin1'`.", "code-with-strings"),
	defPass5Rule("no-deprecated-url-resolve-format", "security", /\burl\.(?:resolve|format)\s*\(/u, "Avoid legacy `url.resolve()`/`url.format()`; use the WHATWG `new URL()` API."),
	defPass5Rule("no-regexp-static-props", "v8-perf", /\bRegExp\.(?:\$[1-9&`'+]|input|lastMatch|lastParen|leftContext|rightContext)\b/u, "Avoid deprecated global mutable `RegExp.$1..$9` / `RegExp.lastMatch` static properties; read the match array directly."),
	defPass5Rule("no-array-from-map", "v8-perf", /\bArray\.from\s*\([^)\n]+\)\.map\s*\(/u, "Avoid double allocation in `Array.from(iter).map(fn)`; pass `fn` as the second argument `Array.from(iter, fn)` or use a pre-sized loop."),
	defPass5Rule("no-findindex-boolean", "modern-node", /\.findIndex\s*\((?:[^()\n]|\([^()\n]*\))+\)\s*(?:[!=]==\s*-1|>=\s*0|<\s*0)/u, "Use `.some(...)` instead of `.findIndex(...) !== -1` / `=== -1` / `>= 0` / `< 0`."),
	defPass5Rule("no-bitwise-not-indexof", "modern-node", /~[A-Za-z_$][\w$.]*\.indexOf\s*\(/u, "Replace cryptic bitwise `~x.indexOf(...)` membership checks with `.includes(...)`."),
	defPass5Rule("no-charat-zero-or-slice-neg1", "modern-node", /\.charAt\s*\(\s*0\s*\)|\.slice\s*\(\s*-1\s*\)\s*\[\s*0\s*\]/u, "Use `str[0]` instead of `.charAt(0)` and `.at(-1)` instead of `.slice(-1)[0]`."),
	defPass5Rule("no-unsafe-finally-or-rethrow", "error-hygiene", /\bfinally\s*\{[^}]*\b(?:return|throw|break|continue)\b|\bcatch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{\s*throw\s+\1\s*;?\s*\}/u, "Avoid `return`/`throw`/`break`/`continue` inside `finally` blocks and redundant `catch (e) { throw e }` wrappers.")
];
const PASS5_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-throw-error-without-new": "Enforces explicit `new` construction on all thrown Error instances",
	"no-direct-eval": "Blocks arbitrary code execution and scope deoptimization from `eval()`",
	"no-new-function": "Blocks dynamic runtime code compilation via `new Function()`",
	"no-debugger-statement": "Prevents stray `debugger` breakpoints from halting execution or CI",
	"no-ts-ignore-nocheck": "Replaces blanket `@ts-ignore`/`@ts-nocheck` with checked `@ts-expect-error`",
	"no-const-enum": "Preserves native Node type-stripping compatibility by banning `const enum`",
	"no-ts-namespace": "Preserves native Node type-stripping compatibility by banning `namespace`",
	"no-triple-slash-ref": "Eliminates legacy `/// <reference>` directives in favor of ESM imports",
	"no-unprefixed-node-builtin": "Prevents npm package shadowing via explicit `node:` built-in specifiers",
	"no-non-strict-assert-import": "Enforces strict equality assertions via `node:assert/strict`",
	"no-fs-promises-dot": "Imports async filesystem APIs directly from `node:fs/promises`",
	"no-tls-reject-unauthorized-false": "Prevents disabling TLS certificate validation in network clients",
	"no-buffer-binary-encoding": "Replaces deprecated `'binary'` Buffer encoding with `'latin1'`",
	"no-deprecated-url-resolve-format": "Migrates legacy `url.resolve`/`url.format` calls to WHATWG `new URL()`",
	"no-regexp-static-props": "Eliminates global mutable `RegExp.$1..$9` state leaks and slow paths",
	"no-array-from-map": "Eliminates double array allocations in `Array.from(...).map(...)`",
	"no-findindex-boolean": "Simplifies `.findIndex(...) !== -1` existence checks to `.some(...)`",
	"no-bitwise-not-indexof": "Replaces cryptic `~x.indexOf(...)` truthiness hacks with `.includes()`",
	"no-charat-zero-or-slice-neg1": "Uses direct `[0]` / `.at(-1)` indexing over `.charAt(0)` and `.slice(-1)[0]`",
	"no-unsafe-finally-or-rethrow": "Prevents control-flow hijacking in `finally` and redundant `catch` rethrows"
});

function defPass6Rule(id, category, pattern, message, target = "code", autoFixable = false, allowStringStart = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS6_SOURCE_INVARIANT_RULES = [
	defPass6Rule("no-duplicate-value-import", "esm", /^[ \t]*import\s+(?!type\b)[^;\n]*?\bfrom\s+(['"][^'"]+['"])(?:[ \t]*;?\r?\n(?:[ \t]*(?:import|export)[^\n]*\r?\n){0,8})[ \t]*import\s+(?!type\b)[^;\n]*?\bfrom\s+\1/mu, "Merge duplicate value `import` statements from the same module specifier into a single import.", "code-with-strings"),
	defPass6Rule("no-new-non-constructor", "type-safety", /\bnew\s+(?:Math|JSON|Reflect|Atomics)\s*\(/u, "`Math`, `JSON`, `Reflect`, and `Atomics` are namespace objects and throw `TypeError` with `new`."),
	defPass6Rule("no-prototype-mutation", "security", /\b(?:Array|Object|String|Number|Boolean|Function|RegExp|Date|Promise|Map|Set)\.prototype\.[A-Za-z_$][\w$]*\s*=(?!=)/u, "Do not mutate built-in prototypes (global pollution and severe V8 IC invalidation)."),
	defPass6Rule("no-innerhtml-or-document-write", "security", /\.(?:innerHTML|outerHTML)\s*=(?!=)|\bdocument\.write(?:ln)?\s*\(/u, "Avoid DOM XSS sinks (`innerHTML`, `outerHTML`, `document.write`); use `textContent` or safe DOM builders."),
	defPass6Rule("no-typeof-invalid-tag", "type-safety", /\btypeof\s+[A-Za-z_$][\w$.[\]]*\s*[!=]==\s*['"](?!undefined|object|boolean|number|string|function|symbol|bigint)[a-zA-Z]+['"]/u, "Invalid `typeof` comparison tag (valid results are `undefined`, `object`, `boolean`, `number`, `string`, `function`, `symbol`, `bigint`).", "code-with-strings"),
	defPass6Rule("no-instanceof-primitive", "type-safety", /\binstanceof\s+(?:String|Number|Boolean|Symbol|BigInt)\b/u, "Primitive values fail `instanceof String/Number/Boolean/Symbol/BigInt`; check with `typeof`."),
	defPass6Rule("no-array-fill-mutable-literal", "immutability", /\.fill\s*\(\s*(?:\{\s*\}|\[\s*\])\s*\)/u, "`.fill({})`/`.fill([])` aliases the same mutable object across every slot; use `Array.from({ length }, () => ({}))`."),
	defPass6Rule("no-replace-all-regex-missing-g", "error-hygiene", /\.replaceAll\s*\(\s*\/[^/\n]+\/(?![a-z]*g)[a-z]*\s*,/u, "`.replaceAll()` with a regex missing the `/g` flag throws `TypeError` at runtime.", "source"),
	defPass6Rule("no-fs-readfile-tostring-utf8", "v8-perf", /\breadFileSync\s*\(\s*[^,)\n]+\s*\)\.toString\s*\(\s*(?:['"]utf-?8['"])?\s*\)/u, "Pass `'utf8'` directly to `readFileSync(path, 'utf8')` instead of allocating a `Buffer` and calling `.toString()`.", "code-with-strings", true),
	defPass6Rule("no-buffer-from-byte-length", "v8-perf", /\bBuffer\.from\s*\([^,)\n]+\)\.(?:length|byteLength)\b/u, "Use `Buffer.byteLength(value)` instead of allocating `Buffer.from(value).length`.", "code", true),
	defPass6Rule("no-new-date-now-redundant", "v8-perf", /\bnew\s+Date\s*\(\s*Date\.now\s*\(\s*\)\s*\)/u, "Use `new Date()` directly instead of redundant `new Date(Date.now())`.", "code", true),
	defPass6Rule("no-deprecated-fs-access-constants", "modern-node", /\bfs\.(?:F_OK|R_OK|W_OK|X_OK)\b/u, "Use `fs.constants.F_OK`/`R_OK`/`W_OK`/`X_OK` instead of deprecated top-level `fs.F_OK` constants."),
	defPass6Rule("no-deprecated-os-tmpdir-camel", "modern-node", /\bos\.tmpDir\s*\(/u, "Removed `os.tmpDir()` throws at runtime; use lowercase `os.tmpdir()`."),
	defPass6Rule("no-deprecated-eventemitter-listenercount", "modern-node", /\bEventEmitter\.listenerCount\s*\(/u, "Deprecated `EventEmitter.listenerCount(emitter, event)`; call `emitter.listenerCount(event)`."),
	defPass6Rule("no-deprecated-crypto-fips-or-sign", "security", /\bcrypto\.fips\b|\bsetFips\s*\(|\bcreateSign\s*\(\s*['"](?:RSA-|rsa-)?(?:MD5|md5|SHA1|sha1)['"]/u, "Avoid deprecated `crypto.fips` and weak MD5/SHA1 `createSign()` algorithms; use SHA-256+.", "code-with-strings"),
	defPass6Rule("no-weak-tls-protocol-version", "security", /['"](?:SSLv2|SSLv3|TLSv1(?:\.0|\.1|_0|_1)?)(?:_method)?['"]/u, "Avoid obsolete SSLv2/SSLv3/TLS 1.0/1.1 protocol strings; enforce TLSv1.2+.", "code-with-strings", false, true),
	defPass6Rule("no-insecure-http-fetch", "security", /\bfetch\s*\(\s*['"]http:\/\/(?!localhost|127\.0\.0\.1|0\.0\.0\.0)/u, "Avoid cleartext `http://` remote `fetch()` requests; use `https://`.", "code-with-strings"),
	defPass6Rule("no-process-abort-call", "error-hygiene", /\bprocess\.abort\s*\(/u, "Avoid `process.abort()` (dumps core and skips cleanup handlers); throw an `Error` or set `process.exitCode`."),
	defPass6Rule("no-array-at-zero-or-substring-zero", "modern-node", /\.at\s*\(\s*0\s*\)|\.substring\s*\(\s*0\s*\)/u, "Use direct `[0]` indexing instead of `.at(0)` and remove no-op `.substring(0)`."),
	defPass6Rule("no-redundant-object-assign-single", "v8-perf", /\bObject\.assign\s*\(\s*[^,)\n]+\s*\)|\bPromise\.all\s*\(\s*\[\s*\]\s*\)/u, "Remove no-op single-argument `Object.assign(x)` and empty `Promise.all([])` calls.")
];
const PASS6_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-duplicate-value-import": "Consolidates duplicate module imports into a single declaration",
	"no-new-non-constructor": "Prevents `TypeError` crashes from calling `new` on `Math`/`JSON`/`Reflect`/`Atomics`",
	"no-prototype-mutation": "Blocks built-in prototype monkey-patching and global IC invalidation",
	"no-innerhtml-or-document-write": "Eliminates DOM XSS sinks (`innerHTML`, `outerHTML`, `document.write`)",
	"no-typeof-invalid-tag": "Catches always-false `typeof` comparisons against invalid type names",
	"no-instanceof-primitive": "Prevents always-false `instanceof String`/`Number`/`Boolean` checks",
	"no-array-fill-mutable-literal": "Prevents shared-reference aliasing bugs from `.fill({})`/`.fill([])`",
	"no-replace-all-regex-missing-g": "Prevents runtime `TypeError` from `.replaceAll()` regexes without `/g`",
	"no-fs-readfile-tostring-utf8": "Avoids intermediate Buffer allocations via `readFileSync(path, 'utf8')`",
	"no-buffer-from-byte-length": "Measures UTF-8 byte lengths allocation-free via `Buffer.byteLength()`",
	"no-new-date-now-redundant": "Removes redundant `Date.now()` calls inside `new Date()`",
	"no-deprecated-fs-access-constants": "Uses `fs.constants.*` instead of deprecated top-level `fs.F_OK` constants",
	"no-deprecated-os-tmpdir-camel": "Prevents crashes from removed `os.tmpDir()` via `os.tmpdir()`",
	"no-deprecated-eventemitter-listenercount": "Uses `emitter.listenerCount()` over deprecated `EventEmitter.listenerCount()`",
	"no-deprecated-crypto-fips-or-sign": "Blocks deprecated `crypto.fips` and weak MD5/SHA1 signing digests",
	"no-weak-tls-protocol-version": "Blocks obsolete SSLv2/SSLv3/TLS 1.0/1.1 protocol configurations",
	"no-insecure-http-fetch": "Enforces encrypted `https://` transport on remote `fetch()` calls",
	"no-process-abort-call": "Prevents ungraceful core-dump crashes from `process.abort()`",
	"no-array-at-zero-or-substring-zero": "Uses direct `[0]` indexing and removes no-op `.substring(0)` calls",
	"no-redundant-object-assign-single": "Removes no-op single-arg `Object.assign(x)` and empty `Promise.all([])`"
});

function defPass7Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS7_SOURCE_INVARIANT_RULES = [
	defPass7Rule("no-generic-new-array", "v8-perf", /\bnew\s+Array\s*<[^>\n]+>\s*\(/u, "Avoid holey `new Array<T>(n)` constructors; use `Array.from({ length: n })` or a typed array literal.", "code", true),
	defPass7Rule("no-filter-index-zero", "v8-perf", /\.filter\s*\((?:[^()\n]|\([^()\n]*\))+\)\s*\[\s*0\s*\]/u, "Avoid allocating a full filtered array with `.filter(...)[0]`; use `.find(...)`."),
	defPass7Rule("no-match-in-if-condition", "v8-perf", /\bif\s*\(\s*!?[A-Za-z_$][\w$.]*\.match\s*\(\s*\/[^/\n]+\/[a-z]*\s*\)\s*\)/u, "Avoid allocating a match array in `if (str.match(/.../))`; use `/.../.test(str)`.", "source"),
	defPass7Rule("no-string-search-boolean", "v8-perf", /\.search\s*\((?:[^()\n]|\([^()\n]*\))+\)\s*(?:[!=]==\s*-1|>=\s*0|<\s*0)/u, "Use `/re/.test(str)` or `str.includes(...)` instead of `.search(...) !== -1` / `>= 0` / `< 0`.", "source"),
	defPass7Rule("no-boolean-call-in-condition", "modern-node", /\b(?:if|while)\s*\(\s*Boolean\s*\(/u, "Remove redundant `Boolean(...)` cast inside `if`/`while` boolean conditions."),
	defPass7Rule("no-await-promise-resolve", "v8-perf", /\bawait\s+Promise\.resolve\s*\(/u, "Avoid redundant `await Promise.resolve(x)`; use `x` directly or `await x`."),
	defPass7Rule("no-self-comparison", "type-safety", /(?<![.\w$])([A-Za-z_$][\w$]*)\s*(?:===|!==|<=?|>=?)\s*\1(?![.\w$(])/u, "Self-comparison (`x === x` / `x !== x` / `x < x`) is always constant or a NaN bug; use `Number.isNaN()`."),
	defPass7Rule("no-self-assignment", "error-hygiene", /^[ \t]*([A-Za-z_$][\w$]*)\s*=\s*\1\s*;?[ \t]*$/mu, "Remove no-op self-assignment (`x = x`)."),
	defPass7Rule("no-util-inherits", "modern-node", /\butil\.inherits\s*\(/u, "Avoid legacy `util.inherits()` prototype mutation; use ES `class ... extends ...`."),
	defPass7Rule("no-deprecated-http-create-client", "modern-node", /\bhttps?\.createClient\s*\(|\.writeHeader\s*\(/u, "Avoid removed `http.createClient()` and deprecated `.writeHeader()`; use `fetch()`, `http.request()`, or `.writeHead()`."),
	defPass7Rule("no-deprecated-tls-secure-pair", "security", /\btls\.createSecurePair\s*\(/u, "Avoid removed `tls.createSecurePair()`; use `new tls.TLSSocket()`."),
	defPass7Rule("no-deprecated-zlib-constants", "modern-node", /\bzlib\.Z_(?:NO_FLUSH|SYNC_FLUSH|FULL_FLUSH|FINISH|OK|BEST_SPEED|BEST_COMPRESSION|DEFAULT_COMPRESSION)\b/u, "Use `zlib.constants.Z_*` instead of deprecated top-level `zlib.Z_*` constants.", "code", true),
	defPass7Rule("no-deprecated-os-network-interfaces", "modern-node", /\bos\.getNetworkInterfaces\s*\(/u, "Removed `os.getNetworkInterfaces()` throws at runtime; use `os.networkInterfaces()`.", "code", true),
	defPass7Rule("no-deprecated-process-legacy", "modern-node", /\bprocess\.(?:assert|openStdin|reallyExit)\s*\(|\bprocess\.EventEmitter\b/u, "Avoid removed legacy `process.assert`/`openStdin`/`reallyExit`/`EventEmitter` APIs."),
	defPass7Rule("no-deprecated-crypto-legacy", "security", /\bcrypto\.(?:createCredentials|prng|rng)\s*\(|\bcrypto\.DEFAULT_ENCODING\b/u, "Avoid deprecated `crypto.createCredentials`/`prng`/`rng`/`DEFAULT_ENCODING`; use `tls.createSecureContext` / `randomBytes`."),
	defPass7Rule("no-deprecated-slow-buffer", "security", /\b(?:new\s+|Buffer\.)?SlowBuffer\s*\(/u, "Avoid deprecated `SlowBuffer` (uninitialized memory exposure); use `Buffer.alloc()`."),
	defPass7Rule("no-deprecated-timers-enroll", "modern-node", /\btimers\.(?:enroll|unenroll|active)\s*\(/u, "Avoid removed internal `timers.enroll`/`unenroll`/`active` APIs; use standard `setTimeout`/`clearTimeout`."),
	defPass7Rule("no-empty-buffer-concat", "v8-perf", /\bBuffer\.concat\s*\(\s*\[\s*\]\s*\)/u, "Use `Buffer.alloc(0)` instead of `Buffer.concat([])`."),
	defPass7Rule("no-zero-delay-setinterval", "v8-perf", /\bsetInterval\s*\([^,\n]+,\s*0\s*\)/u, "Avoid busy-loop `setInterval(fn, 0)` CPU spin; use an explicit delay or event-driven scheduling."),
	defPass7Rule("no-legacy-numeric-octal-or-push-apply", "modern-node", /(?<![\w.$])0[0-7]{2,}\b|\.push\.apply\s*\(|\bPromise\.reject\s*\(\s*\)/u, "Avoid legacy octal literals (`0755`), `.push.apply(...)`, and reasonless `Promise.reject()`.")
];
const PASS7_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-generic-new-array": "Eliminates holey `new Array<T>(n)` allocations via `Array.from({ length })`",
	"no-filter-index-zero": "Eliminates full array allocations in `.filter(...)[0]` via `.find(...)`",
	"no-match-in-if-condition": "Eliminates `RegExpMatchArray` allocations in `if (s.match(/.../))` via `.test()`",
	"no-string-search-boolean": "Replaces `.search(...) !== -1` with direct `.test()` / `.includes()` checks",
	"no-boolean-call-in-condition": "Removes redundant `Boolean(...)` wrappers inside `if`/`while` conditions",
	"no-await-promise-resolve": "Eliminates extra microtask and Promise allocation from `await Promise.resolve()`",
	"no-self-comparison": "Catches tautological or NaN-masking `x === x` self-comparison bugs",
	"no-self-assignment": "Catches accidental no-op `x = x` self-assignments",
	"no-util-inherits": "Uses native ES `class ... extends` over prototype-mutating `util.inherits()`",
	"no-deprecated-http-create-client": "Blocks removed `http.createClient()` and deprecated `.writeHeader()` calls",
	"no-deprecated-tls-secure-pair": "Blocks removed `tls.createSecurePair()` in favor of `tls.TLSSocket`",
	"no-deprecated-zlib-constants": "Migrates deprecated top-level `zlib.Z_*` constants to `zlib.constants.*`",
	"no-deprecated-os-network-interfaces": "Prevents runtime errors from removed `os.getNetworkInterfaces()`",
	"no-deprecated-process-legacy": "Blocks removed `process.assert`, `process.openStdin`, and `process.reallyExit`",
	"no-deprecated-crypto-legacy": "Blocks deprecated `crypto.createCredentials`, `prng`, `rng`, and `DEFAULT_ENCODING`",
	"no-deprecated-slow-buffer": "Eliminates uninitialized memory exposure from deprecated `SlowBuffer`",
	"no-deprecated-timers-enroll": "Blocks removed internal `timers.enroll`/`unenroll`/`active` helpers",
	"no-empty-buffer-concat": "Replaces `Buffer.concat([])` overhead with `Buffer.alloc(0)`",
	"no-zero-delay-setinterval": "Prevents CPU-spinning busy loops from `setInterval(fn, 0)`",
	"no-legacy-numeric-octal-or-push-apply": "Blocks legacy octal literals, `.push.apply()`, and reasonless `Promise.reject()`"
});

function defPass8Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS8_SOURCE_INVARIANT_RULES = [
	defPass8Rule("no-array-type-non-simple-brackets", "type-safety", /\b(?:Promise|Record|Readonly|Partial|Required|Omit|Pick|Map|Set)<[^>\n]+>\[\]/u, "Use `Array<T>` instead of `T[]` for generic or complex element types (e.g. `Array<Promise<void>>`).", "code", true),
	defPass8Rule("no-instanceof-buffer", "type-safety", /\binstanceof\s+Buffer\b/u, "Avoid `instanceof Buffer` (fails across realms/VM contexts); use `Buffer.isBuffer()`.", "code", true),
	defPass8Rule("no-deprecated-ucs2-encoding", "modern-node", /\.(?:toString|write|from)\s*\([^)\n]*['"]ucs-?2['"]/u, "Avoid legacy `'ucs2'`/`'ucs-2'` Buffer encoding alias; use `'utf16le'`.", "code-with-strings", true),
	defPass8Rule("no-weak-cipher-mode", "security", /\bcreateCipheriv\s*\(\s*['"][^'"\n]*(?:ecb|des|rc4|bf)[^'"\n]*['"]/iu, "Avoid insecure ECB/DES/RC4/Blowfish symmetric ciphers; use authenticated `aes-256-gcm`.", "code-with-strings"),
	defPass8Rule("no-dot-promises-namespace", "modern-node", /\b(?:dns|timers|stream|readline)\.promises\b/u, "Import directly from `node:dns/promises`, `node:timers/promises`, `node:stream/promises`, or `node:readline/promises`."),
	defPass8Rule("no-undocumented-process-internals", "security", /\bprocess\.(?:_debugProcess|_debugEnd|_startProfilerIdleNotifier|_stopProfilerIdleNotifier|_getActiveHandles|_getActiveRequests|_rawDebug)\s*\(/u, "Avoid private undocumented Node `process._*` internal methods."),
	defPass8Rule("no-object-entries-from-entries-noop", "v8-perf", /\bObject\.fromEntries\s*\(\s*Object\.entries\s*\([^()\n]+\)\s*\)/u, "Avoid allocating entries in `Object.fromEntries(Object.entries(obj))`; use `{ ...obj }`."),
	defPass8Rule("no-redundant-map-identity", "v8-perf", /\.map\s*\(\s*([A-Za-z_$][\w$]*)\s*=>\s*\1\s*\)/u, "Avoid redundant identity `.map(x => x)`; use `[...arr]` to clone."),
	defPass8Rule("no-redundant-filter-always-true", "v8-perf", /\.filter\s*\(\s*\(?[^()\n]*\)?\s*=>\s*true\s*\)/u, "Avoid no-op `.filter(() => true)`; use `[...arr]` to clone."),
	defPass8Rule("no-new-regexp-empty", "v8-perf", /\bnew\s+RegExp\s*\(\s*['"]['"]\s*\)/u, "Avoid empty `new RegExp(\"\")`; use `/(?:)/` if an always-matching regex is intentional.", "code-with-strings"),
	defPass8Rule("no-empty-switch-or-try", "error-hygiene", /\bswitch\s*\([^)\n]+\)\s*\{\s*\}|\btry\s*\{\s*\}/u, "Remove empty `switch (...) {}` and `try {}` blocks."),
	defPass8Rule("no-duplicate-object-spread", "error-hygiene", /\{\s*\.\.\.([A-Za-z_$][\w$]*)\s*,\s*\.\.\.\1\s*\}/u, "Remove duplicate object spread (`{ ...a, ...a }`)."),
	defPass8Rule("no-impossible-negative-length-or-abs", "type-safety", /\.length\s*<\s*0\b|\bMath\.abs\s*\([^)\n]+\)\s*<\s*0\b/u, "`.length < 0` and `Math.abs(x) < 0` are impossible and always false."),
	defPass8Rule("no-string-split-limit-zero", "error-hygiene", /\.split\s*\([^,\n]+,\s*0\s*\)/u, "`.split(sep, 0)` always returns an empty array `[]`."),
	defPass8Rule("no-array-slice-same-bounds", "error-hygiene", /\.slice\s*\(\s*(\d+)\s*,\s*\1\s*\)/u, "`.slice(n, n)` with identical bounds always returns an empty value."),
	defPass8Rule("no-nested-new-error", "error-hygiene", /\bnew\s+(?:Type|Range|Syntax|Reference)?Error\s*\(\s*new\s+(?:Type|Range|Syntax|Reference)?Error\s*\(/u, "Avoid `new Error(new Error(...))` (coerces inner error to string); pass `{ cause }` instead."),
	defPass8Rule("no-redundant-promise-ctor-wrap", "v8-perf", /\bnew\s+Promise\s*\(\s*(?:\(\s*resolve\s*\)|resolve)\s*=>\s*resolve\s*\(|\bnew\s+Promise\s*\(\s*\(\s*_\s*,\s*reject\s*\)\s*=>\s*reject\s*\(/u, "Use `Promise.resolve(...)` / `Promise.reject(...)` instead of a trivial `new Promise(...)` wrapper."),
	defPass8Rule("no-redundant-primitive-literal-cast", "modern-node", /\bString\s*\(\s*['"][^'"\n]*['"]\s*\)|\bNumber\s*\(\s*\d+(?:\.\d+)?\s*\)/u, "Remove redundant `String(\"...\")` / `Number(123)` wrapper around primitive literals.", "code-with-strings"),
	defPass8Rule("no-array-flat-zero-or-double-case", "v8-perf", /\.flat\s*\(\s*0\s*\)|\.toLowerCase\s*\(\s*\)\.toLowerCase\s*\(\s*\)|\.toUpperCase\s*\(\s*\)\.toUpperCase\s*\(\s*\)/u, "Remove no-op `.flat(0)` and duplicate `.toLowerCase().toLowerCase()` / `.toUpperCase().toUpperCase()` calls."),
	defPass8Rule("no-promise-then-null-onfulfilled", "error-hygiene", /\.then\s*\(\s*(?:null|undefined)\s*,/u, "Use `.catch(onRejected)` instead of `.then(null, onRejected)` / `.then(undefined, onRejected)`.")
];
const PASS8_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-array-type-non-simple-brackets": "Enforces readable `Array<T>` syntax for generic and complex element types",
	"no-instanceof-buffer": "Ensures cross-realm Buffer checks via `Buffer.isBuffer()`",
	"no-deprecated-ucs2-encoding": "Migrates legacy `'ucs2'`/`'ucs-2'` Buffer encodings to `'utf16le'`",
	"no-weak-cipher-mode": "Blocks insecure ECB/DES/RC4/Blowfish ciphers in `createCipheriv()`",
	"no-dot-promises-namespace": "Imports async Node modules directly from `node:*/promises` subpaths",
	"no-undocumented-process-internals": "Blocks private undocumented Node `process._*` internal calls",
	"no-object-entries-from-entries-noop": "Eliminates redundant `Object.fromEntries(Object.entries(x))` allocations",
	"no-redundant-map-identity": "Eliminates no-op `.map(x => x)` closure iterations",
	"no-redundant-filter-always-true": "Eliminates no-op `.filter(() => true)` array passes",
	"no-new-regexp-empty": "Blocks ambiguous empty `new RegExp(\"\")` constructor calls",
	"no-empty-switch-or-try": "Removes dead empty `switch (...) {}` and `try {}` blocks",
	"no-duplicate-object-spread": "Catches accidental duplicate `{ ...a, ...a }` object spreads",
	"no-impossible-negative-length-or-abs": "Catches always-false `.length < 0` and `Math.abs(x) < 0` checks",
	"no-string-split-limit-zero": "Catches always-empty `.split(sep, 0)` calls",
	"no-array-slice-same-bounds": "Catches always-empty `.slice(n, n)` calls with identical bounds",
	"no-nested-new-error": "Preserves structured error causes instead of `new Error(new Error(...))`",
	"no-redundant-promise-ctor-wrap": "Replaces trivial `new Promise(r => r(x))` wrappers with `Promise.resolve(x)`",
	"no-redundant-primitive-literal-cast": "Removes redundant `String(\"...\")` and `Number(123)` literal wrappers",
	"no-array-flat-zero-or-double-case": "Removes no-op `.flat(0)` and duplicate `.toLowerCase()`/`.toUpperCase()` chains",
	"no-promise-then-null-onfulfilled": "Clarifies rejection handling with `.catch()` over `.then(null, fn)`"
});

function defPass9Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS9_SOURCE_INVARIANT_RULES = [
	defPass9Rule("no-array-type-union-brackets", "type-safety", /\([^()\n|]+\|[^()\n]+\)\[\]/u, "Use `Array<A | B>` instead of `(A | B)[]` for union element array types.", "code-with-strings", true),
	defPass9Rule("no-parseint-missing-radix", "type-safety", /\bNumber\.parseInt\s*\(\s*[^(),\n]+\s*\)/u, "Always pass an explicit radix to `Number.parseInt(value, 10)`.", "code", true),
	defPass9Rule("no-double-semicolon", "tooling", /;;[ \t]*$/mu, "Remove stray double semicolon (`;;`).", "code", true),
	defPass9Rule("no-as-const-then-as", "type-safety", /\bas\s+const\s+as\b/u, "Avoid contradictory `as const as T` chained type assertions."),
	defPass9Rule("no-ts-as-never", "type-safety", /\bas\s+never\b/u, "Avoid `as never` type-system bypass assertions; narrow types properly."),
	defPass9Rule("no-optional-chain-non-null-assert", "type-safety", /\?\.[A-Za-z_$][\w$]*!(?!=)/u, "Avoid `obj?.prop!` (contradicts optional chaining and fails when `obj` is nullish)."),
	defPass9Rule("no-empty-interface-decl", "type-safety", /\binterface\s+[A-Za-z_$][\w$]*\s*\{\s*\}/u, "Empty `interface {}` matches any non-nullish value in TypeScript; use `Record<string, never>` or a concrete type."),
	defPass9Rule("no-useless-promise-catch-rethrow", "error-hygiene", /\.catch\s*\(\s*([A-Za-z_$][\w$]*)\s*=>\s*\{\s*throw\s+\1\s*;?\s*\}\s*\)/u, "Remove no-op `.catch(err => { throw err })` handlers."),
	defPass9Rule("no-promise-resolve-await", "v8-perf", /\bPromise\.(?:resolve|reject)\s*\(\s*await\b/u, "Avoid redundant `Promise.resolve(await x)` microtask wrapper; return `x` or `await x` directly."),
	defPass9Rule("no-empty-array-method-call", "v8-perf", /\[\s*\]\.(?:every|some|map|filter|reduce|find)\s*\(/u, "Remove dead iteration method calls on empty array literals (`[].map(...)`)."),
	defPass9Rule("no-string-repeat-zero-or-one", "v8-perf", /\.repeat\s*\(\s*[01]\s*\)/u, "`.repeat(0)` is always `\"\"` and `.repeat(1)` is a no-op."),
	defPass9Rule("no-string-pad-zero", "v8-perf", /\.pad(?:Start|End)\s*\(\s*0\b/u, "`.padStart(0)` / `.padEnd(0)` is always a no-op."),
	defPass9Rule("no-math-min-max-empty-or-int-round", "v8-perf", /\bMath\.(?:min|max)\s*\(\s*\)|\bMath\.(?:floor|ceil|round|trunc)\s*\(\s*\d+\s*\)/u, "Avoid empty `Math.min()`/`Math.max()` and no-op rounding on integer literals."),
	defPass9Rule("no-json-stringify-undefined", "error-hygiene", /\bJSON\.stringify\s*\(\s*undefined\s*\)/u, "`JSON.stringify(undefined)` returns `undefined`, not valid JSON text."),
	defPass9Rule("no-object-freeze-primitive", "modern-node", /\bObject\.(?:freeze|seal)\s*\(\s*(?:['"`][^'"`\n]*['"`]|\d+|true|false|null|undefined)\s*\)/u, "Primitives are already immutable; remove no-op `Object.freeze()`/`Object.seal()` on literals.", "code-with-strings"),
	defPass9Rule("no-new-set-map-empty-array", "v8-perf", /\bnew\s+(?:Set|Map)\s*\(\s*\[\s*\]\s*\)/u, "Use `new Set()` / `new Map()` instead of allocating an empty `[]` argument."),
	defPass9Rule("no-deprecated-path-or-fs-legacy", "modern-node", /\bpath\._makeLong\s*\(|\bfs\.(?:lchmod|lchmodSync|lchown|lchownSync)\s*\(|\b(?:fs\.)?watchFile\s*\(/u, "Avoid deprecated `path._makeLong()`, `fs.lchmod`/`lchown`, and polling `fs.watchFile()` (use `fs.watch()`)."),
	defPass9Rule("no-private-stream-state-or-global-agent", "modern-node", /\._(?:writableState|readableState)\b|\bhttps?\.globalAgent\.maxSockets\s*=/u, "Avoid internal stream `._writableState`/`._readableState` properties and global `http.globalAgent.maxSockets` mutation."),
	defPass9Rule("no-weak-crypto-pbkdf2-or-pkcs1", "security", /\bpbkdf2(?:Sync)?\s*\([^)\n]*['"](?:md5|MD5|sha1|SHA1)['"]|\bRSA_PKCS1_PADDING\b/u, "Avoid weak MD5/SHA1 PBKDF2 digests and vulnerable `RSA_PKCS1_PADDING`; use SHA-256+ and OAEP.", "code-with-strings"),
	defPass9Rule("no-vm-or-worker-eval-execution", "security", /\bvm\.(?:runInThisContext|runInNewContext|runInContext|compileFunction)\s*\(|\bnew\s+Worker\s*\([^)\n]*\beval\s*:\s*true\b/u, "Avoid dynamic `vm.runIn*()` and `new Worker(..., { eval: true })` arbitrary code execution.")
];
const PASS9_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-array-type-union-brackets": "Enforces readable `Array<A | B>` syntax for union array types",
	"no-parseint-missing-radix": "Prevents octal/hex misparsing via explicit `Number.parseInt(x, 10)` radix",
	"no-double-semicolon": "Removes stray double semicolons from authored source",
	"no-as-const-then-as": "Eliminates contradictory `as const as T` type-assertion chains",
	"no-ts-as-never": "Blocks `as never` type-system bypasses in favor of proper narrowing",
	"no-optional-chain-non-null-assert": "Prevents runtime nullish crashes from contradictory `obj?.prop!` expressions",
	"no-empty-interface-decl": "Blocks overly broad empty `interface {}` declarations",
	"no-useless-promise-catch-rethrow": "Removes no-op `.catch(err => { throw err })` promise handlers",
	"no-promise-resolve-await": "Eliminates redundant `Promise.resolve(await x)` microtask allocations",
	"no-empty-array-method-call": "Removes dead iteration method calls on empty array literals",
	"no-string-repeat-zero-or-one": "Eliminates no-op `.repeat(0)` and `.repeat(1)` string calls",
	"no-string-pad-zero": "Eliminates no-op `.padStart(0)` and `.padEnd(0)` calls",
	"no-math-min-max-empty-or-int-round": "Catches empty `Math.min()`/`Math.max()` and redundant integer rounding",
	"no-json-stringify-undefined": "Prevents invalid `undefined` output from `JSON.stringify(undefined)`",
	"no-object-freeze-primitive": "Removes no-op `Object.freeze()`/`Object.seal()` calls on primitive literals",
	"no-new-set-map-empty-array": "Eliminates throwaway `[]` allocations in `new Set([])` / `new Map([])`",
	"no-deprecated-path-or-fs-legacy": "Blocks deprecated `path._makeLong`, `fs.lchmod`, and polling `fs.watchFile`",
	"no-private-stream-state-or-global-agent": "Blocks private stream state access and global HTTP agent mutation",
	"no-weak-crypto-pbkdf2-or-pkcs1": "Blocks weak MD5/SHA1 PBKDF2 key derivation and `RSA_PKCS1_PADDING`",
	"no-vm-or-worker-eval-execution": "Blocks dynamic `vm.runIn*` and `Worker({ eval: true })` code execution"
});

function defPass10Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS10_SOURCE_INVARIANT_RULES = [
	defPass10Rule("no-array-type-object-brackets", "type-safety", /\{[^{}\n]+\}\[\]/u, "Use `Array<{ ... }>` instead of `{ ... }[]` for inline object element array types.", "code", true),
	defPass10Rule("no-object-is-nan", "modern-node", /\bObject\.is\s*\(\s*[^,\n]+?,\s*NaN\s*\)/u, "Use `Number.isNaN(value)` instead of `Object.is(value, NaN)`.", "code", true),
	defPass10Rule("no-redundant-double-not-boolean-literal", "modern-node", /!!\s*(?:true|false)\b/u, "Remove redundant double negation (`!!true` / `!!false`) on boolean literals.", "code", true),
	defPass10Rule("no-array-from-empty-literal", "v8-perf", /\bArray\.from\s*\(\s*\[\s*\]\s*\)/u, "Use `[]` directly instead of `Array.from([])`.", "code", true),
	defPass10Rule("no-number-tofixed-negative", "error-hygiene", /\.toFixed\s*\(\s*-\d+\s*\)/u, "`.toFixed()` with a negative digit count throws `RangeError` at runtime."),
	defPass10Rule("no-array-join-undefined", "modern-node", /\.join\s*\(\s*undefined\s*\)/u, "Avoid `.join(undefined)`; pass `','` explicitly or omit the argument."),
	defPass10Rule("no-string-empty-predicate-check", "error-hygiene", /\.(?:startsWith|endsWith|includes)\s*\(\s*['"]['"]\s*\)/u, "`.startsWith('')`, `.endsWith('')`, and `.includes('')` are always true.", "code-with-strings"),
	defPass10Rule("no-string-replace-all-empty-search", "error-hygiene", /\.replaceAll\s*\(\s*['"]['"]\s*,/u, "Avoid `.replaceAll('', replacement)` which inserts between every UTF-16 code unit.", "code-with-strings"),
	defPass10Rule("no-new-error-empty-message", "error-hygiene", /\bnew\s+(?:Type|Range|Syntax|Reference)?Error\s*\(\s*(?:['"]['"]\s*)?\)/u, "Pass a descriptive message when constructing an `Error` instance.", "code-with-strings"),
	defPass10Rule("no-empty-promise-combinator", "error-hygiene", /\bPromise\.(?:any|allSettled)\s*\(\s*\[\s*\]\s*\)/u, "`Promise.any([])` immediately rejects with `AggregateError` and `Promise.allSettled([])` is a no-op."),
	defPass10Rule("no-weak-collection-empty-array", "v8-perf", /\bnew\s+Weak(?:Map|Set)\s*\(\s*\[\s*\]\s*\)/u, "Use `new WeakMap()` / `new WeakSet()` instead of passing an empty `[]`."),
	defPass10Rule("no-deprecated-module-internals", "security", /\brequire\.extensions\b|\bModule\._(?:extensions|resolveFilename)\b/u, "Avoid deprecated `require.extensions` and private `Module._extensions`/`Module._resolveFilename` hooks."),
	defPass10Rule("no-deprecated-process-main-module", "esm", /\bprocess\.mainModule\b|\brequire\.main\b/u, "Deprecated `process.mainModule` and CJS `require.main` are unavailable in ESM; use `import.meta.url`."),
	defPass10Rule("no-buffer-pool-size-mutation", "immutability", /\bBuffer\.poolSize\s*=/u, "Do not mutate global `Buffer.poolSize` shared across the Node process."),
	defPass10Rule("no-deprecated-console-nonstandard", "tooling", /\bconsole\.(?:profile|profileEnd|timeStamp|countReset)\s*\(/u, "Remove non-standard `console.profile`/`timeStamp`/`countReset` calls from authored source."),
	defPass10Rule("no-deprecated-dom-or-window-legacy", "security", /\bdocument\.execCommand\s*\(|\bwindow\.(?:event|escape|unescape|execScript)\b/u, "Avoid obsolete `document.execCommand()` and legacy `window.event`/`execScript` globals."),
	defPass10Rule("no-deprecated-intl-or-regexp-compile", "modern-node", /\bIntl\.v8BreakIterator\b|\.compile\s*\(\s*['"]/u, "Avoid removed `Intl.v8BreakIterator` (use `Intl.Segmenter`) and deprecated `RegExp.prototype.compile()`.", "code-with-strings"),
	defPass10Rule("no-ts-declare-global-or-reflect-metadata", "type-safety", /\bdeclare\s+global\s*\{|\bReflect\.defineMetadata\s*\(/u, "Avoid ambient `declare global {}` augmentation and non-standard `Reflect.defineMetadata()`."),
	defPass10Rule("no-redundant-slice-infinity-or-concat-call", "v8-perf", /\.slice\s*\(\s*0\s*,\s*Infinity\s*\)|\bString\.prototype\.concat\.call\s*\(/u, "Replace `.slice(0, Infinity)` / `String.prototype.concat.call(...)` with `[...arr]` or template literals."),
	defPass10Rule("no-object-assign-empty-noop", "v8-perf", /\bObject\.assign\s*\(\s*\{\s*\}\s*\)|\.getTime\s*\(\s*\)\s*-\s*0\b/u, "Remove no-op `Object.assign({})` and `.getTime() - 0` expressions.")
];
const PASS10_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-array-type-object-brackets": "Enforces readable `Array<{ ... }>` syntax for inline object array types",
	"no-object-is-nan": "Uses clearer `Number.isNaN()` instead of `Object.is(x, NaN)`",
	"no-redundant-double-not-boolean-literal": "Removes redundant `!!true` / `!!false` casts on boolean literals",
	"no-array-from-empty-literal": "Replaces `Array.from([])` call overhead with literal `[]`",
	"no-number-tofixed-negative": "Prevents runtime `RangeError` from negative `.toFixed(-n)` arguments",
	"no-array-join-undefined": "Eliminates ambiguous `.join(undefined)` comma-default calls",
	"no-string-empty-predicate-check": "Catches always-true empty string checks in `.startsWith`/`.endsWith`/`.includes`",
	"no-string-replace-all-empty-search": "Prevents surprising code-unit insertion from `.replaceAll(\"\", x)`",
	"no-new-error-empty-message": "Ensures thrown `Error` instances always carry diagnostic messages",
	"no-empty-promise-combinator": "Catches immediately-rejecting `Promise.any([])` and no-op `Promise.allSettled([])`",
	"no-weak-collection-empty-array": "Eliminates throwaway `[]` allocations in `new WeakMap([])` / `new WeakSet([])`",
	"no-deprecated-module-internals": "Blocks deprecated `require.extensions` and private `Module._*` hooks",
	"no-deprecated-process-main-module": "Replaces removed `process.mainModule` / `require.main` with ESM `import.meta.url`",
	"no-buffer-pool-size-mutation": "Prevents global cross-module mutation of `Buffer.poolSize`",
	"no-deprecated-console-nonstandard": "Removes non-standard `console.profile`/`timeStamp`/`countReset` calls",
	"no-deprecated-dom-or-window-legacy": "Blocks obsolete `document.execCommand()` and legacy `window.*` APIs",
	"no-deprecated-intl-or-regexp-compile": "Blocks removed `Intl.v8BreakIterator` and deprecated `RegExp.prototype.compile()`",
	"no-ts-declare-global-or-reflect-metadata": "Avoids ambient `declare global {}` pollution and `Reflect.defineMetadata()`",
	"no-redundant-slice-infinity-or-concat-call": "Replaces `.slice(0, Infinity)` and `String.prototype.concat.call` with modern idioms",
	"no-object-assign-empty-noop": "Removes no-op `Object.assign({})` and `.getTime() - 0` expressions"
});

function defPass11Rule(id, category, pattern, message, target = "code", autoFixable = false) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: false,
		allowCommentInside: false,
		allowStringStart: false,
		autoFixable,
		fileFilter: void 0
	};
}
const PASS11_SOURCE_INVARIANT_RULES = [
	defPass11Rule("no-string-split-empty", "v8-perf", /\.split\s*\(\s*['"]['"]\s*\)/u, "Avoid `.split('')` (breaks UTF-16 surrogate pairs and allocates 1-char arrays); use `[...str]` or `.replace(...)`.", "code-with-strings"),
	defPass11Rule("no-ts-boxed-wrapper-type", "type-safety", /(?:\b(?:const|let|type|interface)\s+[A-Za-z_$][\w$]*|[(,]\s*[A-Za-z_$][\w$]*\??|\))\s*:\s*(?:String|Number|Boolean|Symbol|Object)\b(?!\s*[.(<])/u, "Use lowercase primitive TypeScript types (`string`, `number`, `boolean`, `symbol`, `object`) instead of boxed wrapper types.", "code", true),
	defPass11Rule("no-ts-function-type", "type-safety", /(?:\b(?:const|let|type|interface)\s+[A-Za-z_$][\w$]*|[(,]\s*[A-Za-z_$][\w$]*\??|\))\s*:\s*Function\b(?!\s*[.(<])/u, "Avoid untyped `Function` annotation; declare an explicit function signature."),
	defPass11Rule("no-utf8-hyphen-node-encoding", "modern-node", /(?:\bBuffer\.from|\b(?:read|write|append)File(?:Sync)?|\.toString)\s*\([^)\n]*['"]utf-8['"]/u, "Use canonical `'utf8'` encoding in Node filesystem and Buffer APIs.", "code-with-strings", true),
	defPass11Rule("no-deprecated-zlib-strategy-constants", "modern-node", /\bzlib\.(?:Z_FIXED|Z_RLE|Z_HUFFMAN_ONLY|Z_FILTERED|Z_DEFAULT_STRATEGY)\b/u, "Use `zlib.constants.Z_*` instead of deprecated top-level `zlib.Z_*` strategy constants.", "code", true),
	defPass11Rule("no-indexof-nan", "type-safety", /\.indexOf\s*\(\s*NaN\s*\)/u, "`.indexOf(NaN)` uses `===` and always returns `-1`; use `.includes(NaN)` or `Number.isNaN()`."),
	defPass11Rule("no-boolean-constructor-literal", "modern-node", /\bBoolean\s*\(\s*(?:true|false|null|undefined|0|1)\s*\)/u, "Replace constant `Boolean(...)` literal calls directly with `true` or `false`.", "code", true),
	defPass11Rule("no-reflect-delete-property-deopt", "v8-perf", /\bReflect\.deleteProperty\s*\(/u, "Avoid `Reflect.deleteProperty()` on plain objects (V8 hidden-class deopt); use object rest destructuring or a `Map`."),
	defPass11Rule("no-object-defineproperty-proto", "security", /\bObject\.defineProperty\s*\([^,\n]+,\s*['"]__proto__['"]/u, "Do not mutate object prototypes via `Object.defineProperty(obj, '__proto__', ...)`.", "code-with-strings"),
	defPass11Rule("no-number-constructor-nan-undefined", "type-safety", /\bNumber\s*\(\s*(?:NaN|undefined)\s*\)/u, "`Number(NaN)` and `Number(undefined)` always evaluate to `NaN`."),
	defPass11Rule("no-array-isarray-constant-literal", "type-safety", /\bArray\.isArray\s*\(\s*(?:\[|\{|null|undefined|true|false|\d+)/u, "`Array.isArray()` on a constant literal is always statically known."),
	defPass11Rule("no-object-keys-empty-literal", "v8-perf", /\bObject\.(?:keys|values|entries)\s*\(\s*(?:\{\s*\}|\[\s*\])\s*\)/u, "`Object.keys({})`/`Object.values([])`/`Object.entries({})` always return `[]`."),
	defPass11Rule("no-json-parse-trivial-literal", "v8-perf", /\bJSON\.parse\s*\(\s*['"](?:null|true|false|\{\}|\[\])['"]\s*\)/u, "Avoid `JSON.parse()` on trivial constant literals (`null`, `true`, `false`, `{}`, `[]`).", "code-with-strings"),
	defPass11Rule("no-math-domain-negative-literal", "error-hygiene", /\bMath\.(?:sqrt|log|log2|log10)\s*\(\s*-\d/u, "`Math.sqrt(-n)` and `Math.log(-n)` on negative literals always produce `NaN`."),
	defPass11Rule("no-promise-combinator-non-iterable", "type-safety", /\bPromise\.(?:all|allSettled|any)\s*\(\s*(?:null|undefined|\d+|true|false)\s*\)/u, "Passing a non-iterable primitive to `Promise.all`/`allSettled`/`any` always rejects with `TypeError`."),
	defPass11Rule("no-collection-ctor-non-iterable", "type-safety", /\bnew\s+(?:Set|Map)\s*\(\s*(?:\d+|true|false)\s*\)/u, "Passing a number or boolean to `new Set()`/`new Map()` throws `TypeError` at runtime."),
	defPass11Rule("no-regexp-test-missing-arg", "error-hygiene", /\.test\s*\(\s*\)/u, "Calling `.test()` with no arguments coerces `undefined` to `'undefined'`."),
	defPass11Rule("no-bigint-float-literal", "error-hygiene", /\bBigInt\s*\(\s*\d+\.\d+\s*\)/u, "`BigInt()` with a non-integer float literal throws `RangeError` at runtime."),
	defPass11Rule("no-deprecated-node-tty-crypto-http-legacy", "modern-node", /\btty\.setRawMode\s*\(|\bcrypto\.(?:setEngine|getFips)\s*\(|\bhttp\.STATUS_CODES\s*\[[^\]]+\]\s*=/u, "Avoid removed `tty.setRawMode()`, deprecated `crypto.setEngine`/`getFips`, and mutating `http.STATUS_CODES`."),
	defPass11Rule("no-console-clear-or-negative-timer", "tooling", /\bconsole\.clear\s*\(|\bset(?:Timeout|Interval)\s*\([^,\n]+,\s*-\d+\s*\)|\bprocess\.exit\s*\(\s*['"][^'"]*['"]\s*\)/u, "Avoid `console.clear()`, negative timer delays, and string arguments to `process.exit()`.", "code-with-strings")
];
const PASS11_SOURCE_INVARIANT_WINS = Object.freeze({
	"no-string-split-empty": "Prevents UTF-16 surrogate splitting and 1-char array churn from `.split('')`",
	"no-ts-boxed-wrapper-type": "Enforces lowercase primitive TypeScript types over boxed wrapper types",
	"no-ts-function-type": "Replaces untyped `Function` annotations with explicit callable signatures",
	"no-utf8-hyphen-node-encoding": "Standardizes Node filesystem and Buffer calls on canonical `'utf8'`",
	"no-deprecated-zlib-strategy-constants": "Migrates deprecated top-level `zlib.Z_*` strategy constants to `zlib.constants.*`",
	"no-indexof-nan": "Prevents always-negative `.indexOf(NaN)` lookups via `.includes(NaN)`",
	"no-boolean-constructor-literal": "Replaces constant `Boolean(...)` literal calls with `true` / `false`",
	"no-reflect-delete-property-deopt": "Prevents V8 hidden-class dictionary deopts from `Reflect.deleteProperty()`",
	"no-object-defineproperty-proto": "Blocks prototype mutation via `Object.defineProperty(obj, '__proto__', ...)`",
	"no-number-constructor-nan-undefined": "Catches constant `NaN` evaluations from `Number(NaN)` / `Number(undefined)`",
	"no-array-isarray-constant-literal": "Removes constant-outcome `Array.isArray(...)` checks on literals",
	"no-object-keys-empty-literal": "Eliminates trivial `Object.keys({})` / `Object.entries([])` allocations",
	"no-json-parse-trivial-literal": "Avoids JSON parser invocations on trivial constant string literals",
	"no-math-domain-negative-literal": "Catches negative-domain `Math.sqrt`/`Math.log` calls that always yield `NaN`",
	"no-promise-combinator-non-iterable": "Prevents guaranteed `TypeError` rejections in `Promise.all`/`any`/`allSettled`",
	"no-collection-ctor-non-iterable": "Prevents runtime `TypeError` crashes from non-iterable `new Set`/`Map` args",
	"no-regexp-test-missing-arg": "Catches missing-argument `regex.test()` calls that test `'undefined'`",
	"no-bigint-float-literal": "Prevents guaranteed `RangeError` crashes from `BigInt(float)` literals",
	"no-deprecated-node-tty-crypto-http-legacy": "Blocks removed `tty.setRawMode`, deprecated `crypto.setEngine`, and `http.STATUS_CODES` mutation",
	"no-console-clear-or-negative-timer": "Blocks `console.clear()`, negative timer delays, and string `process.exit()` codes"
});

const isMtsFile = (rel) => rel.endsWith(".mts");
const isLibOrCheckFile = (rel) => rel.startsWith("src/") || rel.startsWith("packages/check/") || rel.startsWith("scripts/quality/");
const isSourceOrCheckFile = (rel) => rel.startsWith("src/") || rel.startsWith("packages/check/");
const FLAG_MATCH_COMMENTS = 1;
const FLAG_ALLOW_COMMENT_INSIDE = 2;
const FLAG_ALLOW_STRING_START = 4;
function defRule(id, category, pattern, message, target = "code", autoFixable = false, fileFilter, flags = 0) {
	return {
		id,
		category,
		pattern,
		message,
		target,
		matchComments: (flags & FLAG_MATCH_COMMENTS) !== 0,
		allowCommentInside: (flags & FLAG_ALLOW_COMMENT_INSIDE) !== 0,
		allowStringStart: (flags & FLAG_ALLOW_STRING_START) !== 0,
		autoFixable,
		fileFilter
	};
}
const SOURCE_INVARIANT_RULES = [
	defRule("no-explicit-any", "type-safety", /(?::\s*any\b|\bas\s+any\b|[<,]\s*any\s*[>,])/u, "Avoid explicit `any`; use `unknown` or a narrow structural type."),
	defRule("no-inplace-sort", "immutability", /\.sort\s*\(/u, "Avoid in-place `.sort()` mutation; use `.toSorted()`.", "code", true),
	defRule("no-silent-empty-catch", "error-hygiene", /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/u, "Avoid silent empty `catch {}`; handle the error or add a brief comment explaining why it is ignored.", "code", false, void 0, FLAG_ALLOW_COMMENT_INSIDE),
	defRule("no-delete-deopt", "v8-perf", /^[ \t]*delete\s+[A-Za-z_$][\w$.[\]'"]*\s*;?[ \t]*$/mu, "Avoid `delete` on plain objects (V8 hidden-class deopt); use object rest destructuring or a `Map`."),
	defRule("no-throw-literal", "error-hygiene", /\bthrow\s+(?:['"`]|(?:\d+|true|false|null|undefined)\b)/u, "Throw an `Error` instance instead of a primitive literal to preserve stack traces."),
	defRule("no-var-declaration", "modern-node", /^[ \t]*(?:export\s+)?var\s+[A-Za-z_$]/mu, "Use `const` or `let` instead of `var`."),
	defRule("no-eslint-disable", "tooling", /(?:\/\/|\/\*)\s*eslint-disable\b/u, "Repository uses oxlint, not ESLint; use `oxlint-disable-next-line` with a brief reason.", "comments", false, void 0, FLAG_MATCH_COMMENTS),
	defRule("no-extensionless-relative-import", "esm", /^[ \t]*(?:import|export)\s+(?:(?:type|defer|source)\s+)?(?:(?:\*(?:\s+as\s+[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*)?|[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*(?:\s*,\s*(?:\*\s+as\s+[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*|\{[^{};'"()=]*\}))?|\{[^{};'"()=]*\})\s+from\s+)?['"]\.\.?\/[^'"?$]+(?<!\.[cm]?[jt]s)(?<!\.json)(?<!\.wasm)['"]/mu, "ESM `.mts` relative imports must include an explicit file extension (e.g. `.mts`, `.json`).", "code-with-strings", false, isMtsFile),
	defRule("no-cjs-globals-in-mts", "esm", /(?<![.\w$])__(?:dirname|filename)\b/u, "CommonJS `__dirname`/`__filename` are unavailable in ESM `.mts`; use `fileURLToPath(import.meta.url)`.", "code", false, isMtsFile),
	defRule("no-deprecated-new-buffer", "security", /\bnew\s+Buffer\s*\(/u, "Deprecated `new Buffer()` constructor is unsafe; use `Buffer.from()` or `Buffer.alloc()`."),
	defRule("no-deprecated-substr", "modern-node", /\.substr\s*\(/u, "`.substr()` is deprecated; use `.slice()`."),
	defRule("no-global-isnan-isfinite", "modern-node", /(?<![\w.$])(?:isNaN|isFinite)\s*\(/u, "Avoid coercive global `isNaN()`/`isFinite()`; use `Number.isNaN()` or `Number.isFinite()`.", "code", true),
	defRule("no-process-exit-in-lib", "error-hygiene", /\bprocess\.exit\s*\(/u, "Avoid `process.exit()` in library/check modules; return a status code or set `process.exitCode`.", "code", false, isLibOrCheckFile),
	defRule("no-process-chdir", "security", /\bprocess\.chdir\s*\(/u, "Avoid mutating process working directory with `process.chdir()`; pass `cwd` explicitly."),
	defRule("no-promise-race", "error-hygiene", /\bPromise\.race\s*\(/u, "Avoid `Promise.race()` without explicit cancellation; use `AbortController` or a guarded settlement helper."),
	defRule("no-spawn-shell-true", "security", /\bshell\s*:\s*true\b/u, "Avoid `shell: true` in process spawns (command injection risk); pass an argument array directly."),
	defRule("no-hardcoded-tmp-path", "security", /['"`]\/tmp\/[^'"`\s]+['"`]/u, "Avoid hardcoded `/tmp/...` paths; use `os.tmpdir()`.", "code-with-strings", false, void 0, FLAG_ALLOW_STRING_START),
	defRule("no-env-mutation-in-source", "immutability", /\bprocess\.env(?:\.[A-Z0-9_]+|\[['"][^'"\n]+['"]\])\s*=(?!=)/u, "Avoid mutating global `process.env` in library/check source; pass an explicit `env` object.", "code", false, isSourceOrCheckFile),
	defRule("no-legacy-object-patterns", "modern-node", /\bObject\.assign\s*\(\s*\{\s*\}\s*,|\bObject\.prototype\.hasOwnProperty\.call\b|\.hasOwnProperty\s*\(|\bArray\.prototype\.slice\.call\b/u, "Use modern ES idioms (`{ ...a }`, `Object.hasOwn()`, `Array.from()`) instead of legacy Object/Array prototype calls."),
	defRule("no-todo-fixme-markers", "tooling", /(?:\/\/|\/\*|\*)\s*(?:TODO|FIXME|HACK|XXX)\s*[:(]/u, "Resolve or track `TODO`/`FIXME`/`HACK`/`XXX` markers before committing.", "comments", false, void 0, FLAG_MATCH_COMMENTS),
	defRule("no-for-in-loop", "v8-perf", /\bfor\s*\(\s*(?:const|let|var)\s+[^;)]*\bin\b/u, "Avoid `for (... in ...)` (walks prototype chain, slow in V8); iterate with `Object.keys()` or `Object.entries()`."),
	defRule("no-double-type-cast", "type-safety", /\bas\s+unknown\s+as\b/u, "Avoid `as unknown as` double type assertions; narrow with a type guard or `Object.entries()`."),
	defRule("no-split-join-replace", "v8-perf", /\.split\s*\([^)]+\)\s*\.join\s*\(/u, "Avoid `.split(x).join(y)` intermediate array allocation; use `.replaceAll(x, y)`.", "code", true),
	defRule("no-math-random-temp-path", "security", /(?:\.tmp\b|\btemp\w*|\btmp\w*|\bfilename\b)[^\n]*Math\.random\s*\(|Math\.random\s*\([^\n]*(?:\.tmp\b|\btemp\w*|\btmp\w*)/iu, "Avoid predictable `Math.random()` for temp filenames; use `randomBytes()` or `randomUUID()` from `node:crypto`.", "code-with-strings"),
	defRule("no-foreach-loop", "v8-perf", /\.forEach\s*\(/u, "Prefer cached-length indexed `for (let i = 0, { length } = arr; i < length; i += 1)` for arrays (or `for (... of ...)` for `Set`/`Map` iterables) over `.forEach()`.", "code", true),
	defRule("no-legacy-escape-unescape", "security", /(?<![\w.$])(?:escape|unescape)\s*\(/u, "Avoid deprecated global `escape()`/`unescape()` (or shadowing them); use `encodeURIComponent()` / `escapeHtml()`."),
	defRule("no-buffer-alloc-unsafe", "security", /\bBuffer\.allocUnsafe(?:Slow)?\s*\(/u, "Avoid `Buffer.allocUnsafe()` (uninitialized memory exposure); use `Buffer.alloc()`."),
	defRule("no-inplace-reverse", "immutability", /\.reverse\s*\(/u, "Avoid in-place `.reverse()` mutation; use `.toReversed()`.", "code", true),
	defRule("no-inplace-splice", "immutability", /\.splice\s*\(/u, "Avoid in-place `.splice()` mutation; use `.toSpliced()` or `.filter()`."),
	defRule("no-global-parseint-parsefloat", "modern-node", /(?<![\w.$])(?:parseInt|parseFloat)\s*\(/u, "Use `Number.parseInt()` / `Number.parseFloat()` instead of global `parseInt()`/`parseFloat()`.", "code", true),
	defRule("no-weak-crypto-hash", "security", /\bcreateHash\s*\(\s*['"](?:md5|sha1)['"]\s*\)|\bcreate(?:De)?[Cc]ipher\s*\(/u, "Avoid weak `md5`/`sha1` hashes and deprecated `createCipher`/`createDecipher`; use `sha256`/`sha512` or `createCipheriv`.", "code-with-strings"),
	defRule("no-async-promise-executor", "error-hygiene", /\bnew\s+Promise\s*\(\s*async\b/u, "Avoid `new Promise(async ...)` executors (swallows rejected errors); use an `async` function directly."),
	defRule("no-boxed-primitive-constructors", "v8-perf", /\bnew\s+(?:String|Number|Boolean|Object|Array)\s*\(/u, "Avoid boxed constructors (`new String/Number/Boolean/Object/Array()`); use literals or `Array.from()`."),
	defRule("no-proto-property-access", "v8-perf", /\.__proto__\b/u, "Avoid `.__proto__` access/mutation (V8 deopt & prototype pollution); use `Object.getPrototypeOf()` or `Object.create(null)`."),
	defRule("no-deprecated-url-parse", "security", /\burl\.parse\s*\(|\bnew\s+url\.Url\s*\(/u, "Deprecated `url.parse()` has host-confusion risks; use the WHATWG `new URL()` constructor."),
	defRule("no-deprecated-fs-rmdir-recursive", "modern-node", /\brmdir(?:Sync)?\s*\([^)]*\brecursive\s*:\s*true|\bfs\.exists\s*\(/u, "Use `rmSync`/`rm` instead of `rmdir(..., { recursive: true })` and `existsSync`/`access` instead of `fs.exists()`."),
	defRule("no-deprecated-node-builtins", "modern-node", /\bfrom\s+['"](?:node:)?(?:punycode|domain|sys)['"]/u, "Avoid deprecated Node built-in modules (`punycode`, `domain`, `sys`).", "code-with-strings"),
	defRule("no-instanceof-array", "type-safety", /\binstanceof\s+Array\b/u, "Avoid `instanceof Array` (breaks across realms); use `Array.isArray()`.", "code", true),
	defRule("no-new-date-gettime", "v8-perf", /\bnew\s+Date\s*\(\s*\)\.getTime\s*\(\s*\)|\+\s*new\s+Date\s*\(\s*\)/u, "Avoid allocating `new Date()` just to read epoch ms; use `Date.now()`.", "code", true),
	defRule("no-redundant-boolean-ternary", "modern-node", /\?\s*true\s*:\s*false\b|\?\s*false\s*:\s*true\b/u, "Avoid redundant `? true : false` / `? false : true`; use `Boolean(x)` or `!x`.", "code", true),
	...EXTRA_SOURCE_INVARIANT_RULES,
	...PASS4_SOURCE_INVARIANT_RULES,
	...PASS5_SOURCE_INVARIANT_RULES,
	...PASS6_SOURCE_INVARIANT_RULES,
	...PASS7_SOURCE_INVARIANT_RULES,
	...PASS8_SOURCE_INVARIANT_RULES,
	...PASS9_SOURCE_INVARIANT_RULES,
	...PASS10_SOURCE_INVARIANT_RULES,
	...PASS11_SOURCE_INVARIANT_RULES,
	...EXTENDED_SOURCE_INVARIANT_RULES
];
const INVARIANT_PREFILTER_RE = /\b(?:any|var|delete|throw|isNaN|isFinite|Buffer|SlowBuffer|TODO|FIXME|HACK|XXX|parseInt|parseFloat|escape|unescape|atob|btoa|(?:encode|decode)URI(?:Component)?|queueMicrotask|crc32|create(?:Read|Write)Stream|createHash|createHmac|createSign|createVerify|create(?:De)?[Cc]ipheriv|create(?:De)?[Cc]ipher|create(?:Private|Public|Secret)Key|pbkdf2(?:Sync)?|scrypt(?:Sync)?|hkdf(?:Sync)?|timingSafeEqual|randomBytes|randomInt|randomFill(?:Sync)?|randomUUID|getRandomValues|generateKey(?:Pair)?(?:Sync)?|getDiffieHellman|oaepHash|checkServerIdentity|RSA_PKCS1_PADDING|setFips|secureProtocol|httpOnly|ignoreExpiration|formData|(?:gzip|gunzip|deflate|inflate|brotliCompress|brotliDecompress)Sync|styleText|stripVTControlCharacters|isDeepStrictEqual|getEventListeners|rmdir(?:Sync)?|readFileSync|writeFile(?:Sync)?|appendFile(?:Sync)?|mkdtemp(?:Sync)?|readdir(?:Sync)?|chmod(?:Sync)?|lchmod(?:Sync)?|lchown(?:Sync)?|lutimes(?:Sync)?|ftruncate(?:Sync)?|mkdir(?:Sync)?|utimes(?:Sync)?|symlink(?:Sync)?|copyFile(?:Sync)?|rename(?:Sync)?|truncate(?:Sync)?|watchFile|unwatchFile|windowsHide|structuredClone|AbortSignal|delay|dangerouslySetInnerHTML|GIT_SSL_NO_VERIFY|punycode|domain|sys|querystring|with|void|global|reject|pseudoRandomBytes|NaN|npx|bunx|dlx|eval|debugger|enum|namespace|rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|SSLv2|SSLv3|TLSv1|alert|prompt|keyof|Partial|Required|Readonly|NonNullable|Record|Pick|Omit|Exclude|Extract|Awaited|Uppercase|Lowercase|Capitalize|Uncapitalize|ReadonlyArray|ReadonlySet|ReadonlyMap|ReturnType|Parameters|ConstructorParameters|InstanceType|ThisParameterType|OmitThisParameter|NoInfer)\b|\.(?:sort|substr|reverse|splice|copyWithin|forEach|split|indexOf|lastIndexOf|concat|apply|trimLeft|trimRight|getYear|setYear|toGMTString|__defineGetter__|__defineSetter__|__lookupGetter__|__lookupSetter__|length|filter|flat|slice|findIndex|charAt|charCodeAt|codePointAt|fill|prototype|innerHTML|outerHTML|srcdoc|insertAdjacentHTML|createContextualFragment|protocol|addEventListener|removeEventListener|abort|encodeInto|setHeader|localeCompare|match|search|writeHeader|repeat|padStart|padEnd|equals|setMaxListeners|kill|postMessage|toReversed|toSorted|toSpliced|with|subarray|encode|normalize|setFromBase64|setFromHex|anchor|big|blink|bold|fixed|fontcolor|fontsize|italics|link|small|strike|sub|sup)\b|\.(?:isSubsetOf|isSupersetOf|difference|symmetricDifference|union|intersection|isDisjointFrom)\s*\(|\.headers\.(?:get|set|has|delete|append)\b|\.subtle\.digest\s*\(|\.(?:on|once|off|emit|addListener|removeListener)\s*\(\s*['"]['"]|catch\s*(?:\([^)]*\))?\s*\{|\.catch\s*\(|eslint-disable|oxlint-disable|eslint-env|@ts-(?:ignore|nocheck|expect-error)\b|@flow\b|istanbul\s+ignore\b|\/\*\s*global\s+[A-Za-z_$]|\/\/\/\s*<reference\b|(?:NOCOMMIT|nocommit|DO NOT SUBMIT|do not submit|tslint:disable|jshint\s|jslint\s|biome-ignore|prettier-ignore)|(?:from|import)\s+['"]\.\.?\/|\bimport\s+\{\s*\}\s+from\b|\bfrom\s+['"](?:['"]|\.\/?['"]|[^'"]*node_modules\/|(?:(?:fs|path|os|crypto|child_process|url|util|stream|http|https|net|tls|dns|zlib|events|buffer|timers|worker_threads|perf_hooks|readline|module|v8|vm|tty|inspector|async_hooks)(?:\/[a-z]+)?|assert\/strict|(?:node:)?assert)['"])|\bimport\s*\(\s*['"]['"]|(?:^|\n)[ \t]*import\s+(?!type\b)[^;\n]*?\bfrom\s+['"][^'"]+['"][^\n]*\n(?:[^\n]*\n){0,8}[ \t]*import\s+(?!type\b)|__(?:dirname|filename)|\bimport\.meta\.(?:url\s*\+|resolve\s*\()|\bassert\s*\{\s*type\s*:|['"]use strict['"]|process\.(?:exit|exitCode|chdir|env|binding|_linkedBinding|umask|abort|assert|emitWarning|nextTick|openStdin|reallyExit|EventEmitter|mainModule|hrtime|kill|dlopen|_debugProcess|_debugEnd|_startProfilerIdleNotifier|_stopProfilerIdleNotifier|_getActiveHandles|_getActiveRequests|_rawDebug)|Promise(?:\.(?:race|withResolvers|try|(?:all|any|allSettled)\s*\(\s*(?:\[|null|undefined|\d+|true|false)|resolve\s*\(\s*(?:\)\s*\.then|Promise\.resolve\b)|(?:resolve|reject)\s*\(\s*await\b)|<\s*Promise<)|\bawait\s+(?:await\b|Promise\.resolve\b|['"\d]|(?:true|false|null|undefined)\b)|\bfunction\*|\(\s*async\s*\(\s*\)\s*=>\s*\{\s*\}|\b(?:if|while)\s*\(\s*Boolean\s*\(|\bif\s*\(\s*(?:true|false|0|null|undefined|['"]['"])\s*\)\s*\{|\bif\s*\([^)\n]+\)\s*\{\s*\}|\bwhile\s*\(\s*(?:false|0|null|undefined)\s*\)\s*\{|\b(?:while\s*\(\s*true\s*\)|do)\s*\{\s*break\b|\bfor\s*\(\s*;\s*;\s*\)\s*\{\s*\}|\bof\s+(?:\[\s*\]|['"]['"])\s*\)|\bBoolean\s*\(\s*(?:true|false|null|undefined|0|1)\s*\)|\b(?:Boolean|String|Number)\s*\(\s*(?:Boolean|String|Number)\s*\(|!!\s*Boolean\s*\(|shell\s*:\s*true|\/tmp\/|(?:Object|Reflect)\.(?:assign|create|setPrototypeOf|getPrototypeOf|fromEntries|freeze|seal|preventExtensions|isFrozen|isSealed|isExtensible|hasOwn|ownKeys|has|groupBy|defineMetadata|deleteProperty|defineProperty|defineProperties|construct|getOwnPropertyDescriptor\b|get\s*\(|set\s*\(|is\s*\(|getOwnPropertyNames|getOwnPropertySymbols|getOwnPropertyDescriptors|(?:keys|values|entries)\s*\(\s*(?:\{\s*(?:\}|__proto__)|\[\s*\]|null\b|undefined\b))|\bProxy\.revocable\s*\(|\bMap\.groupBy\s*\(|hasOwnProperty|Array\.(?:prototype\.slice\.call|from\b|fromAsync\b|of\s*\(\s*\)|isArray\s*\(\s*(?:\[|\{|null|undefined|true|false|\d+))|\bArrayBuffer\.isView\s*\(|(?:Uint8|Int32|Float64|Float32|Float16|Int8|Int16|Uint16|Uint32|BigInt64|BigUint64)Array\.(?:from(?:Base64|Hex)?|of)\b|\bIterator\.from\s*\(|\bAtomics\.(?:wait|isLockFree)|\bfor\s*\([^;)]*\bin\b|\bin\s+(?:null|undefined|\d+|true|false)\b|\bas\s+(?:unknown\s+as|const\s+as|never|string|number|boolean)\b|Math\.(?:random|pow|abs|min|max|floor|ceil|round|trunc|sqrt|cbrt|log|log2|log10|log1p|expm1|sign|imul|hypot|clz32|fround|f16round|sumPrecise|exp|sin|cos|tan|asin|acos|atan|atan2|sinh|cosh|tanh|asinh|acosh|atanh)|\bnew\s+(?:Promise|String|Number|Boolean|Object|Array|Date|RegExp|Symbol|BigInt|Function|Math|JSON|Reflect|Atomics|Set|Map|WeakMap|WeakSet|WeakRef|FinalizationRegistry|Proxy|DOMException|Worker|URL|URLPattern|URLSearchParams|TextEncoder|TextDecoder|Intl\.|AggregateError|DataView|DatabaseSync|Request|Response|Headers|FormData|Blob|File|AbortController|EventTarget|(?:Compression|Decompression|Readable|Writable|Transform)Stream|(?:Custom|Message)?Event|BroadcastChannel|MessageChannel|(?:Shared)?ArrayBuffer|(?:Uint8|Int8|Uint16|Int16|Uint32|Int32|Float32|Float64|BigInt64|BigUint64)Array|stream\.Stream|url\.Url)\b|\bURL\.(?:canParse|parse|createObjectURL|revokeObjectURL)\s*\(|\bResponse\.(?:redirect|json)\s*\(|\bnew\s+(?:Type|Range|Syntax|Reference)?Error\s*\(\s*(?:new\s+|['"]['"]\s*\)|\)|undefined\s*\))|\bError\.(?:captureStackTrace|isError)\s*\(|\.__proto__|\[\s*['"]__proto__['"]\s*\]|\.constructor\.prototype\b|\._(?:writableState|readableState)\b|\burl\.(?:parse|resolve|format)\b|\bfs\.(?:exists|promises|F_OK|R_OK|W_OK|X_OK|lchmod|lchmodSync|lchown|lchownSync|lstat|open)\b|\brealpath(?:Sync)?\.native\s*\(|\b(?:fstat|fsync|fdatasync|fchmod|fchown|futimes|close)(?:Sync)?\s*\(\s*-|\b(?:stat|lstat|exists|unlink|rmdir|access|realpath|readlink|rm|readFile|open|cp|link|chown|watch|glob|opendir|statfs|spawn|execFile|exec|fork)(?:Sync)?\s*\(\s*['"]['"]|\brm(?:Sync)?\s*\(\s*['"]\/['"]|\b(?:spawn|execFile)(?:Sync)?\s*\([^)\n]*\b(?:timeout\s*:\s*-|maxBuffer\s*:\s*0\b)|\bchannel\s*\(\s*['"]['"]|\bevents\.(?:on|once)\s*\(|\bscheduler\.wait\s*\(|\bpath\.(?:_makeLong|(?:posix\.|win32\.)?(?:join|resolve|relative|basename|dirname|extname|isAbsolute|format|parse|toNamespacedPath|normalize)\s*\()|\b(?:dns|timers|stream|readline)\.promises\b|\bdns\.(?:lookup|setServers|resolve(?:4|6|Cname|Mx|Txt|Srv)?)\s*\(|\bnet\.isIP|\breadline\.clearLine\b|\bperformance\.(?:mark|measure|clearMarks|clearMeasures|now)\b|\bRegExp\.|\bEventEmitter\.listenerCount\b|\bcrypto\.(?:fips|createCredentials|prng|rng|DEFAULT_ENCODING|setEngine|getFips|hash)\b|\bhttps?\.(?:createClient|globalAgent|STATUS_CODES)\b|\btty\.setRawMode\b|\btls\.createSecurePair\b|\bzlib\.Z_|\btimers\.(?:enroll|unenroll|active)\b|\bvm\.(?:runInThisContext|runInNewContext|runInContext|compileFunction)\b|\bJSON\.(?:stringify\s*\(|parse\s*\(\s*(?:\)|['"](?:null|true|false|undefined|NaN|Infinity|\{\}|\[\]|\{|\[|\}|\]|)['"]|undefined\b))|\bDate\.(?:parse\s*\(\s*['"]['"]|UTC\s*\(\s*\)|now\s*\(\s*\)\s*<\s*0)|\bBigInt\s*\(\s*\d+(?:\.\d+|n)|\bdocument\.(?:write|execCommand|cookie)|\bwindow\.(?:event|escape|unescape|execScript|open)\b|\blocation\.(?:href|assign|replace)\b|\bIntl\.(?:v8BreakIterator|[A-Za-z]+\.supportedLocalesOf)\b|\bModule\._(?:extensions|resolveFilename)\b|\bdeclare\s+global\s*\{|\bfetch\s*\((?:\s*['"]http:\/\/|[^,\n]+,\s*\{)|['"](?:https?|postgres|postgresql|mysql|mongodb(?:\+srv)?|redis|amqps?|ftp|sftp):\/\/(?:[^/\s'"@]+:[^/\s'"@]+@|169\.254\.169\.254\b|metadata\.google\.internal\b)|['"]http:\/\/(?:registry\.npmjs\.org\b|\[fd00:ec2::254\]|100\.100\.100\.200\b|192\.0\.0\.192\b|169\.254\.170\.2\b|metadata\.tencentyun\.com\b)|['"]tcp:\/\/(?:0\.0\.0\.0|127\.0\.0\.1|localhost):2375\b|['"](?:ws|ldap|telnet|gopher|tftp|dict|rsh):\/\/|\bhost\s*:\s*['"]0\.0\.0\.0['"]|\bexec(?:Sync)?\s*\(\s*`|Access-Control-Allow-Origin|[Ff]rame-[Oo]ptions|[Rr]eferrer-[Pp]olicy|[Tt]ransport-[Ss]ecurity|credential\.helper|'unsafe-(?:eval|inline)'|SameSite=None|StrictHostKeyChecking=no|strict-ssl=false|npm_config_strict_ssl|['"]--privileged['"]|\b(?:alg|algorithm|algorithms)\s*:\s*(?:\[\s*)?['"][Nn][Oo][Nn][Ee]['"]|\b(?:query|execute)\s*\(\s*`|\bcurl\s+|['"]--insecure['"]|--no-check-certificate|--ignore-scripts=false|\bhref\s*=\s*['"][Jj][Aa][Vv][Aa][Ss][Cc][Rr][Ii][Pp][Tt]:|['"](?:Bearer\s+eyJ|Basic\s+[A-Za-z0-9+/]{12}|(?:AKIA|ASIA)[0-9A-Z]{16}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30}|npm_[A-Za-z0-9]{20,}|xox[baprs]-[0-9A-Za-z-]{15,}|xapp-\d-|[rs]k_live_[0-9A-Za-z]{16,}|whsec_[A-Za-z0-9]{24}|SG\.[A-Za-z0-9_-]{16}|SK[0-9a-f]{32}|key-[0-9a-f]{32}|sk-(?:proj-|ant-|or-v1-|svcacct-|[A-Za-z0-9]{20})|AIza[0-9A-Za-z_-]{30}|ya29\.[A-Za-z0-9_-]{30}|gl(?:pat|rt|dt|oas|cbt|ft|ptt|imt)-[A-Za-z0-9_-]{18}|pypi-[A-Za-z0-9_-]{20}|hf_[A-Za-z0-9]{20}|lin_api_[A-Za-z0-9]{20}|vcp_[A-Za-z0-9]{20}|sb_secret_[A-Za-z0-9_-]{20}|do[por]_v1_[0-9a-f]{64}|dapi[0-9a-f]{32}|shp(?:at|ca|pa|ss)_[0-9a-f]{32}|dckr_pat_[A-Za-z0-9_-]{24}|hv[sb]\.[A-Za-z0-9_-]{20}|pscale_(?:tkn|pw)_[A-Za-z0-9_-]{24}|sntry[su]_[A-Za-z0-9_=-]{24}|glsa_[A-Za-z0-9_]{24}|phx_[A-Za-z0-9]{24}|re_[A-Za-z0-9_]{24}|rubygems_[0-9a-f]{40}|AGE-SECRET-KEY-1|cfut_[A-Za-z0-9_-]{24}|pul-[0-9a-f]{40}|xai-[A-Za-z0-9]{24}|gsk_[A-Za-z0-9]{24}|r8_[A-Za-z0-9]{24}|pplx-[0-9a-f]{32}|dp\.(?:st|pt|sa|scim)\.|ntn_[0-9A-Za-z]{30}|CCIPAT_[A-Za-z0-9_]{24}|glc_[A-Za-z0-9_=+-]{24}|sbp_[0-9a-f]{32}|nfp_[A-Za-z0-9]{30}|rnd_[A-Za-z0-9]{24}|napi_[A-Za-z0-9]{30}|sq0(?:atp|csp)-|EAA[0-9A-Za-z]{40}|tskey-(?:auth|api|client)-|figd_[A-Za-z0-9_-]{32}|lsv2_(?:pt|sk)_[0-9a-f]{32}|pcsk_[A-Za-z0-9_]{32}|tvly-(?:dev-|prod-)?[A-Za-z0-9]{24}|e2b_[0-9a-f]{32}|csk-[A-Za-z0-9]{32}|fw_[A-Za-z0-9]{24}|NRAK-[A-Z0-9]{24}|dt0c01\.[A-Z0-9]{24}|rzp_live_[A-Za-z0-9]{14}|FLWSECK-[0-9a-f]{32}|bkua_[0-9a-f]{40}|sk_[0-9a-f]{48}|pa-[A-Za-z0-9_-]{32}|wandb_v1_[A-Za-z0-9_-]{30}|ATATT3xFfGF0|ATBB[A-Za-z0-9_-]{30}|2\/\d{15,}\/\d{15,}:|pat[A-Za-z0-9]{14}\.[0-9a-f]{64}|PMAK-[0-9a-f]{24}|pat-(?:na1|eu1)-[0-9a-f]{8}|dG9r:[0-9a-f]{40}|pk_\d{6,}_[A-Z0-9]{32}|sdk-[0-9a-f]{8}-[0-9a-f]{4}|sl\.[A-Za-z0-9_-]{80}|tfp_[A-Za-z0-9_-]{40}|sk\.eyJ[A-Za-z0-9_-]{40}|access-production-[0-9a-f]{8}|ABSK[A-Za-z0-9+/=]{32}|xkeysib-[0-9a-f]{64}|lin_oauth_[0-9a-f]{64}|oy2[a-z0-9]{43}|cio[A-Za-z0-9]{32}|CLOJARS_[0-9a-f]{60}|fo1_[A-Za-z0-9_-]{40}|fm1[ar]_[A-Za-z0-9+/=]{40}|vercel_blob_rw_[A-Za-z0-9]{8}|sq[upa]_[0-9a-f]{40}|rdme_[a-z0-9]{70}|CFPAT-[A-Za-z0-9_-]{43}|hcaik_01[A-Za-z0-9]{50}|xaat-[0-9a-f]{8}-[0-9a-f]{4}|signkey-prod-[0-9a-f]{64}|tr_prod_[A-Za-z0-9]{20}|pnu_[A-Za-z0-9]{36}|ops_eyJ[A-Za-z0-9+/=_-]{80}|DefaultEndpointsProtocol=https?;AccountName=|fmu1-[0-9a-f]{8}-[0-9a-f]{32}|AKCp[A-Za-z0-9]{65}|cmVmdGtuOjAx:[A-Za-z0-9+/=]{50}|[A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9_-]{60}|pat\.[A-Za-z0-9]{22}\.[0-9a-f]{24}|st\.[0-9a-f]{24}\.[0-9a-f]{32}|dose[0-9a-f]{32}|\d{8,10}:AA[A-Za-z0-9_-]{33}|v1\.0-[0-9a-f]{24}-[0-9a-f]{100}|EZAK[A-Za-z0-9]{54}|duffel_live_[A-Za-z0-9_-]{40}|cal_live_[0-9a-f]{32}|tgp_v1_[A-Za-z0-9_-]{40}|jina_[0-9a-f]{32}[A-Za-z0-9_-]{10}|bb_live_[A-Za-z0-9_-]{24}|secret-live-[0-9a-f]{8}-[0-9a-f]{4}|cloudinary:\/\/\d+:|s\.[A-Za-z0-9]{24}['"]|https:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/|https:\/\/hooks\.slack\.com\/services\/)|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\.open\s*\([^,\n]+,[^,\n]+,\s*false\s*\)|\btypeof\s+|\binstanceof\s+(?:Array|Buffer|String|Number|Boolean|Symbol|BigInt)\b|\b(?:null|undefined|true|false|\d+)\s+instanceof\b|![A-Za-z_$][\w$.]*\s+(?:instanceof|in)\b|!+\s*(?:true\b|false\b|[.;,)\]])|\?\s*(?:['"][^'"\n]+['"]|\d+|true|false|null|undefined)\s*:|\?[ \t]*[A-Za-z_$][\w$]*[ \t]*:[ \t]*[A-Za-z_$]|\?\?|\b(?:false\s*&&|true\s*\|\|)|\+\+|--|~~|(?:^|[^!=<>])==(?!=)|(?:^|[^!])!=(?!=)|[!=]==\s*-0(?![.\d])|\b(?:true|false)\s*[!=]==\s*(?:true|false)\b|\b(?:null\s*[!=]==\s*undefined|undefined\s*[!=]==\s*null)\b|['"]['"]\s*[!=]==\s*['"]['"]|(?<![.\w$])\d+n?\s*(?:===|!==|<=?|>=?)\s*\d+n?(?![.\w$])|(?<![.\w$])[A-Za-z_$][\w$]*\s*(?:===|!==|<=?|>=?|[|&^/-]|\|\||&&)\s*[A-Za-z_$][\w$]*(?![.\w$(])|(?:^|\n)[ \t]*[A-Za-z_$][\w$]*\s*=\s*[A-Za-z_$][\w$]*\s*;?[ \t]*(?:\r?\n|$)|(?<![\w.$])0[0-7]{2,}\b|\b0o?(?:777|666)\b|\b(?:null|undefined)\s*[<>]=|[<>]=\s*(?:null|undefined)\b|\b(?:true|false)\s*[+\-*/]|(?<![\w$])\+\s*(?:true|false)\b|(?:[&^/%*+-]|<<|>>)\s*0(?![.\dxbo])|&\s*-1(?![.\dxbo])|[%*/]\s*1(?![.\dxbo/])|\bInfinity\s*[/-]\s*Infinity\b|\*\*\s*[01](?![.\d])|\bset(?:Timeout|Interval|Immediate)\s*\(|\bconsole\.(?:debug|trace|dir|dirxml|table|time|timeEnd|timeLog|assert|profile|profileEnd|timeStamp|countReset|clear|group|groupCollapsed|groupEnd|count)\s*\(|\bconsole\.(?:log|warn|error|info)\s*\(\s*(?:\)|undefined\b)|\b(?:test|it|describe)\.(?:only|skip)\s*\(|%(?:OptimizeFunctionOnNextCall|NeverOptimizeFunction|HaveSameMap|DebugPrint|CollectGarbage)\s*\(|\bos\.(?:platform|arch|tmpDir|getNetworkInterfaces|setPriority|uptime|freemem|totalmem)\b|\barguments\.(?:callee|caller)\b|\brequire\.(?:cache|extensions|main)\b|\bmodule\.exports\b|\bexports\.[A-Za-z_$]|\bexport\s*(?:=|\{\s*\}|default\s+(?:class\s*\{\s*\}|undefined\b|null\b|-?Infinity\b))|=\s*require\s*\(|\bconstructor\s*\((?:[^)\n]*\b(?:public|private|protected)\b|\s*\)\s*\{\s*\})|\butil\.(?:is[A-Z]|_extend|log|print|puts|debug|error|inherits|debuglog|format|inspect|types\.is)|\b(?:const|let)\s+(?:\{\s*\}|\[\s*\])\s*=|\belse\s*\{\s*\}|\bfinally\s*\{|\bswitch\s*\([^)\n]+\)\s*\{\s*(?:\}|default\s*:\s*\})|\btry\s*\{\s*\}|\bwhile\s*\([^)\n]+\)\s*\{\s*\}|\bdo\s*\{\s*\}\s*while\s*\(|\binterface\s+[A-Za-z_$][\w$]*\s*(?:\{\s*\}|extends\b)|\bclass\s+[A-Za-z_$][\w$]*\s+extends\b|\btype\s+[A-Za-z_$][\w$]*\s*=\s*[A-Za-z_$][\w$]*\s*(?:;|\r?\n|$)|\{\s*cause\s*:\s*(?:undefined|null)\s*\}|\breturn\s+true\b|\b(?:while|for)\s*\([^)\n]+\)\s*;|\bmode\s*:\s*['"]|['"](?:binary|ucs-?2|utf-8|ascii)['"]|['"]['"]\.(?:toLowerCase|toUpperCase|toLocale(?:Lower|Upper)Case|trim|trimStart|trimEnd|slice|substring|split|startsWith|endsWith|includes|at|match|search|isWellFormed|toWellFormed|replace(?:All)?)\s*\(|\.replaceAll\s*\(\s*(?:\/|['"])|\.replace\s*\(\s*['"]|\.trim\s*\(\s*\)\.trim|\.(?:startsWith|endsWith|includes)\s*\(\s*['"]['"]\s*\)|\.join\s*\(\s*undefined\s*\)|\.toFixed\s*\(\s*(?:-|10[1-9]|1[1-9]\d|[2-9]\d\d)|\.toPrecision\s*\(\s*0\s*\)|\.toExponential\s*\(\s*-|\.toString\s*\(\s*(?:0|1|37|64|100)\s*\)|\.compile\s*\(\s*['"]|\.test\s*\(\s*\)|\.size\s*<\s*0\b|\.getTime\s*\(\s*\)\s*-\s*0\b|\.at\s*\(\s*0\s*\)|\.substring\s*\(\s*0\s*\)|[)>}]\[\]|:\s*(?:String|Number|Boolean|Symbol|Object|Function)\b|\bextends\s+(?:any|unknown)\s*>|\b(?:string|number|boolean|null|undefined|unknown|void)\s*\|\s*(?:string|number|boolean|null|undefined|unknown|void)\b|\bnever\s*[&|]|[&|]\s*never\b|\bunknown\s*[|&]|[|&]\s*unknown\b|\breadonly\s+readonly\b|\.map\s*\(|,\s*\.\.\.|\[\s*\.\.\.\s*\[\s*\]\s*\]|\{\s*\.\.\.\s*\{\s*\}\s*\}|\bString\.(?:fromCharCode|fromCodePoint|raw)\b|\bString\s*\(\s*['"]|\bNumber\.(?:isInteger|isSafeInteger|isNaN|isFinite)\s*\(\s*(?:\d|NaN\b|-?Infinity\b|Number\.)|\bNumber\.parse(?:Int|Float)\s*\(\s*['"]['"]|\bNumber\s*\(\s*(?:\d|NaN|undefined)|\.(?:toLowerCase|toUpperCase)\s*\(\s*\)\.(?:toLowerCase|toUpperCase)|\.(?:then|finally)\s*\(\s*(?:(?:null|undefined)\s*,|\)|\(\s*\)\s*=>\s*\{\s*\}\s*\))|;;|\?\.(?:[A-Za-z_$][\w$]*!(?!=)|\([^)\n]*\)!)|\[\s*\]\.(?:every|some|map|filter|reduce|reduceRight|find|flatMap|findIndex|findLast|findLastIndex|join|includes|indexOf|lastIndexOf|at|toSpliced|toString|toLocaleString|entries|keys|values)\s*\(/u;

const LITERAL_TOKEN_RE = /[A-Za-z_][A-Za-z0-9_]{3,}/gu;
function extractLiteralGuard(source, flags) {
	if (flags.includes("i")) return;
	let parenDepth = 0;
	let bracketDepth = 0;
	let braceDepth = 0;
	let escaped = false;
	let best = "";
	let current = "";
	for (let i = 0, { length } = source; i < length; i += 1) {
		const ch = source[i];
		if (escaped) {
			escaped = false;
			current = "";
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			current = "";
			continue;
		}
		if (ch === "[" && bracketDepth === 0) {
			bracketDepth += 1;
			current = "";
			continue;
		}
		if (ch === "]" && bracketDepth > 0) {
			bracketDepth -= 1;
			current = "";
			continue;
		}
		if (bracketDepth > 0) continue;
		if (ch === "(") {
			parenDepth += 1;
			current = "";
			continue;
		}
		if (ch === ")" && parenDepth > 0) {
			parenDepth -= 1;
			current = "";
			continue;
		}
		if (ch === "{") {
			braceDepth += 1;
			current = "";
			continue;
		}
		if (ch === "}" && braceDepth > 0) {
			braceDepth -= 1;
			current = "";
			continue;
		}
		if (parenDepth > 0 || braceDepth > 0) continue;
		if (ch === "|") return;
		if (/[A-Za-z0-9_]/u.test(ch)) current += ch;
		else {
			if (ch !== "?" && ch !== "*" && current.length > best.length) best = current;
			current = "";
		}
	}
	if (current.length > best.length) best = current;
	LITERAL_TOKEN_RE.lastIndex = 0;
	const m = LITERAL_TOKEN_RE.exec(best);
	return m ? m[0] : void 0;
}
let compiledRulesCache;
function getCompiledRules() {
	if (!compiledRulesCache) compiledRulesCache = SOURCE_INVARIANT_RULES.map((rule) => {
		const flags = rule.pattern.flags.includes("g") ? rule.pattern.flags : `${rule.pattern.flags}g`;
		return {
			rule,
			globalPattern: new RegExp(rule.pattern.source, flags),
			literalGuard: extractLiteralGuard(rule.pattern.source, flags)
		};
	});
	return compiledRulesCache;
}
const SKIPPED_SOURCE_SUFFIX_RE = /\.(?:generated\.(?:mts|mjs|cjs)|validator\.m?[jt]s|d\.m?ts|(?:test|spec)\.mts)$/u;
const SKIPPED_SOURCE_FILE_RE = /^(?:source-invariants(?:-rules(?:-extra|-extended|-pass\d+)?|-fix(?:-helpers|-extra|-pass\d+)?)?|check-code-hygiene)\.mts$/u;
function isSkippedSourceFile(rel) {
	return rel.includes("/vendor/") || SKIPPED_SOURCE_SUFFIX_RE.test(rel) || SKIPPED_SOURCE_FILE_RE.test(path.posix.basename(rel)) || /(?:^|\/)packages\/check\/codify\/(?:invariants\/(?:run|rules(?:\/.*)?|fix(?:\/.*)?)|checks\/code-hygiene)\.mts$/u.test(rel);
}
function isFalsePositiveMatch(rule, source, matchStart, matchText, nonCodeSpans) {
	if (rule.allowCommentInside) {
		const rawSlice = source.slice(matchStart, matchStart + matchText.length);
		if (rawSlice.includes("//") || rawSlice.includes("/*")) return true;
	}
	if ((rule.target === "code-with-strings" || rule.target === "source") && !rule.allowStringStart) {
		if (rule.id === "no-math-random-temp-path") {
			const randOffset = matchText.indexOf("Math.random");
			if (randOffset !== -1) return isOffsetInNonCode(nonCodeSpans, matchStart + randOffset);
		}
		return isOffsetInNonCode(nonCodeSpans, matchStart);
	}
	return false;
}
function checkSourceInvariantsText(relPath, text) {
	const normalized = toPosix(relPath);
	if (!INVARIANT_PREFILTER_RE.test(text)) return [];
	const lexed = lexSource(text);
	const violations = [];
	const seen = /* @__PURE__ */ new Set();
	const compiledRules = getCompiledRules();
	for (let i = 0, { length } = compiledRules; i < length; i += 1) {
		const { rule, globalPattern, literalGuard } = compiledRules[i];
		if (rule.fileFilter && !rule.fileFilter(normalized)) continue;
		const targetText = rule.target === "comments" || rule.matchComments ? lexed.commentText : rule.target === "source" ? text : rule.target === "code-with-strings" ? lexed.codeWithStrings : lexed.codeText;
		if (literalGuard && !targetText.includes(literalGuard)) continue;
		globalPattern.lastIndex = 0;
		let match = globalPattern.exec(targetText);
		while (match !== null) {
			const matchStart = match.index;
			const matchText = match[0];
			if (!isFalsePositiveMatch(rule, text, matchStart, matchText, lexed.nonCodeSpans)) {
				const line = offsetToLine(lexed.lineStarts, matchStart);
				const key = `${rule.id}:${line}`;
				if (!seen.has(key)) {
					seen.add(key);
					violations.push({
						file: normalized,
						line,
						rule: rule.id,
						message: rule.message
					});
				}
			}
			if (matchText.length === 0) globalPattern.lastIndex += 1;
			match = globalPattern.exec(targetText);
		}
	}
	return violations.toSorted((a, b) => a.line - b.line || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
}
function collectCandidateSources(rootDir, relRoots, hasIndex) {
	const found = [];
	for (let i = 0, { length } = relRoots; i < length; i += 1) {
		const relRoot = relRoots[i];
		const absRoot = path.resolve(rootDir, relRoot);
		if (!hasIndex && !existsSync(absRoot)) continue;
		collectFiles(rootDir, absRoot, (name) => /\.[cm]?[jt]s$/u.test(name), found, true);
	}
	const normalized = hasIndex ? found : found.map(toPosix);
	return [...new Set(normalized.filter((rel) => !isSkippedSourceFile(rel)))].toSorted();
}
function checkSourceInvariants(rootDir = REPO_ROOT, relRoots = [
	"src",
	"scripts",
	"packages/check"
]) {
	const index = getActiveRepoFileIndex(rootDir);
	const files = collectCandidateSources(rootDir, relRoots, Boolean(index));
	const cleanScope = openCleanBlobScope(rootDir, index, "source-invariants-v22");
	const uncachedFiles = [];
	for (let i = 0, { length } = files; i < length; i += 1) {
		const relFile = files[i];
		if (!cleanScope?.isClean(relFile)) uncachedFiles.push(relFile);
	}
	const compiledRules = getCompiledRules();
	const allGuarded = compiledRules.every((entry) => Boolean(entry.literalGuard));
	let prefilterHits;
	if (allGuarded && uncachedFiles.length >= 16) {
		const needles = Array.from(new Set(compiledRules.map((entry) => entry.literalGuard).filter(Boolean)));
		const scanResult = runPulkScanPrefilter(rootDir, [{
			id: "source-invariants",
			needles
		}], uncachedFiles);
		if (scanResult) prefilterHits = scanResult.get("source-invariants") ?? /* @__PURE__ */ new Set();
	}
	const violations = [];
	for (let i = 0, { length } = uncachedFiles; i < length; i += 1) {
		const relFile = uncachedFiles[i];
		if (prefilterHits && !prefilterHits.has(relFile)) {
			cleanScope?.markClean(relFile);
			continue;
		}
		const hits = checkSourceInvariantsText(relFile, readTextCached(rootDir, relFile));
		if (hits.length === 0) cleanScope?.markClean(relFile);
		else violations.push(...hits);
	}
	cleanScope?.flush();
	return {
		ok: violations.length === 0,
		scannedFiles: files.length,
		rulesCount: SOURCE_INVARIANT_RULES.length,
		violations
	};
}
function fixSourceInvariants(rootDir = REPO_ROOT, options = {}) {
	const dryRun = Boolean(options.dryRun);
	const relRoots = options.relRoots ?? [
		"src",
		"scripts",
		"packages/check"
	];
	const index = getActiveRepoFileIndex(rootDir);
	const files = collectCandidateSources(rootDir, relRoots, Boolean(index));
	const results = [];
	let appliedFixes = 0;
	let skippedFixes = 0;
	for (let i = 0, { length } = files; i < length; i += 1) {
		const relFile = files[i];
		const before = readTextCached(rootDir, relFile);
		if (!INVARIANT_PREFILTER_RE.test(before)) continue;
		const res = fixSourceInvariantsText(relFile, before, { includePatch: options.includePatch });
		if (res.changed || res.skipped.length > 0) {
			if (res.changed && !dryRun) writeFileSync(path.resolve(rootDir, relFile), res.output, "utf8");
			appliedFixes += res.fixes.length;
			skippedFixes += res.skipped.length;
			results.push(res);
		}
	}
	return {
		ok: true,
		dryRun,
		scannedFiles: files.length,
		changedFiles: results.filter((r) => r.changed).length,
		appliedFixes,
		skippedFixes,
		results
	};
}
function runCheckSourceInvariantsCli(args, rootDir = REPO_ROOT) {
	if (args.includes("--fix") || args.includes("--dry-run")) {
		const dryRun = args.includes("--dry-run");
		const fixSummary = fixSourceInvariants(rootDir, {
			dryRun,
			includePatch: dryRun
		});
		if (args.includes("--json")) console.log(JSON.stringify(fixSummary, null, 2));
		else if (fixSummary.changedFiles === 0 && fixSummary.skippedFixes === 0) console.log(`Source invariants autofix: 0 changes across ${fixSummary.scannedFiles} files.`);
		else {
			const verb = dryRun ? "WOULD FIX" : "FIXED";
			for (let i = 0, { length } = fixSummary.results; i < length; i += 1) {
				const res = fixSummary.results[i];
				for (let j = 0, fLen = res.fixes.length; j < fLen; j += 1) {
					const fix = res.fixes[j];
					console.log(`${verb} [${fix.rule}] ${res.file}:${fix.line}: ${fix.before} -> ${fix.after}`);
				}
				for (let j = 0, sLen = res.skipped.length; j < sLen; j += 1) {
					const skip = res.skipped[j];
					console.log(`SKIP [${skip.rule}] ${res.file}:${skip.line}: ${skip.reason}`);
				}
			}
		}
		return 0;
	}
	const summary = checkSourceInvariants(rootDir);
	if (args.includes("--json")) console.log(JSON.stringify(summary, null, 2));
	else if (summary.ok) console.log(`Source invariants passed (${summary.rulesCount} rules across ${summary.scannedFiles} files).`);
	else for (let i = 0, { length } = summary.violations; i < length; i += 1) {
		const v = summary.violations[i];
		console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`);
	}
	return summary.ok ? 0 : 1;
}
const SCRIPT_META = {
	describe: "Enforce and auto-fix 40 authored-source invariants (lexer-backed, zero string/comment false positives) across src/, scripts/, and packages/check/",
	help: "Usage: node source-invariants.mts [--fix] [--dry-run] [--json]",
	json: "native",
	intents: ["check source invariants", "fix source invariants"],
	mutates: false,
	replaces: ["sg scan"],
	recipes: [{
		intent: "auto-fix source invariant violations",
		args: ["--fix"],
		mutates: true,
		describe: "Auto-fix authored-source invariant violations across the repo"
	}]
};
if (isMainModule(import.meta.url)) runMain(() => runCheckSourceInvariantsCli(process.argv.slice(2)), SCRIPT_META);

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
const SCOPED_SOURCE_EXT_RE = /\.[cm]?[jt]s$/u;
const SKIP_SCOPED_SOURCE_RE = /(?:\/vendor\/|\.(?:generated|validator|test|spec|d)\.[cm]?[jt]s$|(?:^|\/)(?:source-invariants(?:-rules(?:-extra|-extended|-pass\d+)?|-fix(?:-helpers|-extra|-pass\d+)?)?|check-code-hygiene)\.mts$|packages\/check\/codify\/(?:invariants\/(?:run|rules(?:\/.*)?|fix(?:\/.*)?)|checks\/code-hygiene)\.mts$)/u;
function isScopedSourceFile(rel) {
	return SCOPED_SOURCE_EXT_RE.test(rel) && !SKIP_SCOPED_SOURCE_RE.test(rel) && (rel.startsWith("src/") || rel.startsWith("scripts/") || rel.startsWith("packages/check/"));
}
const SCOPED_CHECKS = [
	{
		id: "agents-index",
		group: "pulk",
		repoWide: true,
		matches: (f) => isAgentsIndexPath(f) || f.startsWith("agents/"),
		run: (rootDir, files) => {
			const violations = [...checkAgentsIndex(rootDir).violations];
			for (const rel of files ?? []) {
				if (rel === "AGENTS.md" || !isAgentsIndexPath(rel)) continue;
				const abs = path.resolve(rootDir, rel);
				if (!existsSync(abs)) continue;
				for (const hit of scanAgentsBulletIndexLines(readFileSync(abs, "utf8"))) violations.push({
					path: rel,
					...hit
				});
			}
			return {
				ok: violations.length === 0,
				violations
			};
		}
	},
	{
		id: "markdown-hygiene",
		group: "pulk",
		matches: (f) => f.endsWith(".md") && (f.startsWith("docs/") || f.startsWith("agents/")),
		run: (rootDir, files) => {
			if (!files || files.length === 0) return checkMarkdownHygiene(rootDir);
			const violations = [];
			for (const rel of files) {
				const abs = path.resolve(rootDir, rel);
				if (existsSync(abs)) violations.push(...checkMarkdownHygieneText(rel, readFileSync(abs, "utf8")));
			}
			return {
				ok: violations.length === 0,
				violations
			};
		}
	},
	{
		id: "prose-recipes",
		group: "pulk",
		matches: (f) => f.endsWith(".md") && (f.startsWith("docs/") || f.startsWith("agents/") || f.startsWith("skills/") || f.includes("/SKILL.md")),
		run: (rootDir, files) => {
			if (!files || files.length === 0) return scanProseRecipes(rootDir);
			const violations = [];
			for (const rel of files) {
				const abs = path.resolve(rootDir, rel);
				if (existsSync(abs)) violations.push(...scanMarkdownText(rel, readFileSync(abs, "utf8")));
			}
			return {
				ok: violations.length === 0,
				violations
			};
		}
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
		id: "source-invariants",
		group: "js",
		matches: isScopedSourceFile,
		run: (rootDir, files) => {
			if (!files || files.length === 0) return checkSourceInvariants(rootDir);
			const violations = [];
			for (const rel of files) {
				const abs = path.resolve(rootDir, rel);
				if (existsSync(abs)) violations.push(...checkSourceInvariantsText(rel, readFileSync(abs, "utf8")));
			}
			return {
				ok: violations.length === 0,
				violations
			};
		}
	},
	{
		id: "no-barrel-files",
		group: "js",
		matches: isScopedSourceFile,
		run: (rootDir, files) => {
			if (!files || files.length === 0) return checkNoBarrelFiles(rootDir);
			const manifests = /* @__PURE__ */ new Set();
			if (existsSync(path.resolve(rootDir, "package.json"))) manifests.add("package.json");
			for (const rel of files) {
				const parts = rel.split("/");
				if (parts[0] === "packages" && parts[1]) {
					const pkgJson = `packages/${parts[1]}/package.json`;
					if (existsSync(path.resolve(rootDir, pkgJson))) manifests.add(pkgJson);
				}
			}
			const entrypoints = collectPackageEntrypoints(rootDir, [...manifests]);
			const violations = [];
			for (const rel of files) {
				const abs = path.resolve(rootDir, rel);
				if (!existsSync(abs)) continue;
				violations.push(...checkBarrelFileText(rel, readFileSync(abs, "utf8"), entrypoints));
			}
			return {
				ok: violations.length === 0,
				violations
			};
		}
	},
	{
		id: "explicit-state-machines",
		group: "js",
		matches: isScopedSourceFile,
		run: (rootDir, files) => {
			if (!files || files.length === 0) return checkExplicitStateMachines(rootDir);
			const violations = [];
			for (const rel of files) {
				const abs = path.resolve(rootDir, rel);
				if (existsSync(abs)) violations.push(...checkExplicitStateMachineSource(rel, readFileSync(abs, "utf8")));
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
		id: "binary-signing",
		group: "security",
		matches: isBinarySigningScannedFile,
		run(rootDir, matchedFiles) {
			if (!matchedFiles || matchedFiles.length === 0) return checkBinarySigning(rootDir);
			const violations = [];
			for (const rel of matchedFiles) {
				const abs = path.resolve(rootDir, rel);
				if (existsSync(abs)) violations.push(...checkBinarySigningSource(rel, readFileSync(abs, "utf8")));
			}
			return {
				ok: violations.length === 0,
				violations
			};
		}
	},
	{
		id: "upstream",
		group: "pulk",
		matches: (f) => f === ".config/upstream.json" || f.startsWith("data/upstream/"),
		run: (rootDir) => checkUpstream(rootDir)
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
	describe: "Run only codify checks affected by staged or changed files (--staged, --files a,b, --group <g>, --list-checks)",
	help: "Usage: node scoped-runner.mts [--staged] [--files a,b] [--group <group>] [--list-checks] [--json]",
	json: "native",
	mutates: false,
	intents: ["run only codify checks affected by staged or changed files", "run scoped codify checks on changed files"]
};
if (isMainModule(import.meta.url)) runMain(runScopedChecksCli, meta$1);

const meta = {
	describe: "Bundled lightweight codify scoped gate (--staged / --changed-only / --files)",
	help: "Usage: node codify-scoped.generated.mjs [--staged] [--files a,b] [--group <g>] [--list-checks] [--json]",
	json: "native",
	mutates: false,
	intents: ["bundled lightweight codify scoped gate", "run bundled scoped codify checks"]
};
if (isMainModule(import.meta.url, process.argv[1], true)) runMain(runScopedChecksCli, meta);

export { REPO_ROOT, SCOPED_CHECKS, discoverChangedFiles, findRepoRoot, isMainModule, runMain, runScopedChecks, runScopedChecksCli, selectScopedChecks };