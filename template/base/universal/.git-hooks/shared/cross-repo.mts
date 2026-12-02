import { repositorySourceRoot } from './repo-source-root.mts'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { normalizePath } from './runtime.mts'
import {
  offsetToLineCol,
  tryParse,
} from '../../../../../packages/ai/catalog/hooks/pulk/shared/ast/core.mts'
import type { AcornNode } from '../../../../../packages/ai/catalog/hooks/pulk/shared/ast/core.mts'
import {
  evaluateRepositoryExpression,
  repositoryAstNode,
  repositoryExpressionName,
} from './cross-repo-expressions.mts'
import type { RepositoryExpressionContext } from './cross-repo-expressions.mts'
import {
  containsRepositoryPath,
  createRepositoryPathCache,
  findRepositoryRoot,
  repositoryContainsTarget,
  repositoryPathApi,
  repositoryRealPath,
  resolveRepositoryPath,
} from './repo-containment.mts'
import type { RepositoryPathCache } from './repo-containment.mts'

export interface CrossRepositoryHit {
  lineNumber: number
  line: string
  matched: string
}

export interface CrossRepositoryAnalysis {
  hits: CrossRepositoryHit[]
  unproven: number[]
}

function repositoryPathLiteral(value: string): boolean {
  const normalized = normalizePath(value)
  return (
    value.startsWith('./') ||
    value.startsWith('.\\') ||
    // Recognize drive, relative, absolute, and local dependency prefixes.
    /^(?:[a-z]:\/|\.\.?\/|\/|file:|link:)/iu.test(normalized)
  )
}

function isRepositoryRootPlaceholder(value: string): boolean {
  return /^file:\/\/\/REPO(?:\/|$)/iu.test(value.replaceAll('\\', '/'))
}

function isRepositorySourceRead(name: string): boolean {
  const separator = name.indexOf('.')
  if (
    separator !== -1 &&
    !['fs', 'fsp', 'fsPromises', 'promises'].includes(name.slice(0, separator))
  ) {
    return false
  }
  const qualifiedMethod = name.slice(separator + 1)
  const method = qualifiedMethod.endsWith('Sync')
    ? qualifiedMethod.slice(0, -4)
    : qualifiedMethod
  return ['createReadStream', 'readFile', 'readlink'].includes(method)
}

function isKernelRuntimePath(value: string): boolean {
  // Match the two virtual kernel roots and every path below them.
  return /^\/(?:proc|sys)(?:\/|$)/u.test(normalizePath(value))
}

const MANIFEST_FILE_RE = /\.(?:json|toml|ya?ml)$/iu
const DYNAMIC_OR_READ_SINK_RE =
  /\b(?:require|readFile(?:Sync)?|createReadStream|readlink(?:Sync)?)\b|\bimport\s*\(/

function pushRepositoryAstChildren(node: AcornNode, stack: AcornNode[]): void {
  const values = Object.values(node)
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index]
    if (Array.isArray(value)) {
      for (let j = value.length - 1; j >= 0; j -= 1) {
        const child = repositoryAstNode(value[j])
        if (child) {
          stack.push(child)
        }
      }
    } else {
      const child = repositoryAstNode(value)
      if (child) {
        stack.push(child)
      }
    }
  }
}

function recordNodeBinding(
  node: AcornNode,
  context: RepositoryExpressionContext,
): void {
  if (node.type === 'VariableDeclarator') {
    const id = repositoryAstNode(node['id'])
    if (id?.type === 'Identifier') {
      const name = String(id['name'])
      context.bindings.set(
        name,
        context.bindings.has(name)
          ? undefined
          : repositoryAstNode(node['init']),
      )
    }
    return
  }
  if (
    node.type === 'AssignmentExpression' ||
    node.type === 'UpdateExpression'
  ) {
    const target = repositoryAstNode(node['left'] ?? node['argument'])
    if (target?.type === 'Identifier') {
      context.bindings.set(String(target['name']), undefined)
    }
    return
  }
  if (/^(?:ArrowFunction|Function)/u.test(node.type)) {
    for (const parameter of (node['params'] ?? []) as AcornNode[]) {
      if (parameter.type === 'Identifier') {
        context.bindings.set(String(parameter['name']), undefined)
      }
    }
  }
}

function collectRepositoryBindings(
  rootNode: AcornNode,
  context: RepositoryExpressionContext,
): void {
  const stack: AcornNode[] = [rootNode]
  while (stack.length > 0) {
    const node = stack.pop()!
    recordNodeBinding(node, context)
    pushRepositoryAstChildren(node, stack)
  }
}

function repositoryReferenceEscapes(
  value: string,
  base: string,
  root: string,
  physicalRoot: string,
  cache: RepositoryPathCache,
): boolean {
  const target = resolveRepositoryPath(
    base,
    value.replace(/^(?:file:|link:)/u, ''),
  )
  const modules = resolveRepositoryPath(root, 'node_modules')
  if (containsRepositoryPath(modules, target)) {
    return false
  }
  if (base !== root) {
    const resolvedPhysicalRoot = repositoryRealPath(physicalRoot, cache)
    const resolvedTarget = repositoryRealPath(target, cache)
    if (
      resolvedPhysicalRoot !== undefined &&
      resolvedTarget !== undefined &&
      containsRepositoryPath(resolvedPhysicalRoot, resolvedTarget)
    ) {
      return false
    }
  }
  if (root === physicalRoot) {
    return !repositoryContainsTarget(root, target, cache)
  }
  const resolvedRoot = repositoryRealPath(root, cache)
  const resolvedTarget = repositoryRealPath(target, cache)
  return (
    resolvedRoot === undefined ||
    resolvedTarget === undefined ||
    !containsRepositoryPath(resolvedRoot, resolvedTarget)
  )
}

function isManifestPath(file: string): boolean {
  return MANIFEST_FILE_RE.test(file) || path.basename(file) === '.gitmodules'
}

function scanManifestLines(
  source: string,
  lines: readonly string[],
  baseDir: string,
  record: (value: string, start: number, base: string) => void,
): void {
  let offset = 0
  for (
    let lineIndex = 0, { length } = lines;
    lineIndex < length;
    lineIndex += 1
  ) {
    const line = lines[lineIndex]!
    if (!line.trimStart().startsWith('#')) {
      for (const match of line.matchAll(
        // Capture each local dependency value or quoted filesystem path.
        /(?:file:|link:)(?:[/\\]|[a-z]:[/\\]|\.\.?[/\\])[^\s'",}]+|(?:["'])(?:[a-z]:[/\\](?![*?"<>|:])|\.\.?[/\\])[^"'\r\n]+["']/giu,
      )) {
        // Remove only the opening and closing quote delimiters.
        const value = match[0].replace(/^["']|["']$/gu, '')
        record(
          value,
          Buffer.byteLength(source.slice(0, offset + match.index)),
          baseDir,
        )
      }
    }
    offset += line.length + 1
  }
}

function visitStaticModuleSources(
  body: readonly AcornNode[],
  fileDir: string,
  visitPathSink: (node: AcornNode, base: string) => void,
): void {
  for (let i = 0, { length } = body; i < length; i += 1) {
    const stmt = body[i]!
    if (stmt.type.startsWith('Import') || stmt.type.startsWith('Export')) {
      const target = repositoryAstNode(stmt['source'])
      if (target) {
        visitPathSink(target, fileDir)
      }
    }
  }
}

export function analyzeCrossRepositoryPaths(
  source: string,
  fileAbsPath: string,
  options?:
    | {
        cache?: RepositoryPathCache | undefined
        root?: string | undefined
      }
    | undefined,
): CrossRepositoryAnalysis {
  const settings = { __proto__: null, ...options }
  const cache = settings.cache ?? createRepositoryPathCache()
  const file = resolveRepositoryPath(
    settings.root ??
      findRepositoryRoot(fileURLToPath(import.meta.url), cache) ??
      path.dirname(fileURLToPath(import.meta.url)),
    fileAbsPath,
  )
  const physicalRoot =
    settings.root ??
    findRepositoryRoot(file, cache) ??
    repositoryPathApi(file).dirname(file)
  const root = repositorySourceRoot(physicalRoot, file)
  const fileDir = repositoryPathApi(file).dirname(file)
  const context: RepositoryExpressionContext = {
    root,
    file,
    bindings: new Map(),
  }
  const analysis: CrossRepositoryAnalysis = { hits: [], unproven: [] }
  let lines: string[] | undefined
  const seen = new Set<number>()
  const unproven = new Set<number>()
  function recordUnproven(start: number): void {
    const line = offsetToLineCol(source, start).line
    if (!unproven.has(line)) {
      unproven.add(line)
      analysis.unproven.push(line)
    }
  }
  function record(value: string, start: number, base: string): void {
    if (
      isRepositoryRootPlaceholder(value) ||
      !repositoryPathLiteral(value) ||
      isKernelRuntimePath(value) ||
      !repositoryReferenceEscapes(value, base, root, physicalRoot, cache) ||
      seen.has(start)
    ) {
      return
    }
    seen.add(start)
    lines ??= source.split(/\r?\n/u)
    const lineNumber = offsetToLineCol(source, start).line
    analysis.hits.push({
      lineNumber,
      line: lines[lineNumber - 1] ?? '',
      matched: value,
    })
  }
  function visitPathSink(node: AcornNode, base: string): void {
    const value = evaluateRepositoryExpression(node, context)
    if (value === undefined) {
      recordUnproven(node.start)
    } else {
      record(value, node.start, base)
    }
  }
  function visitRepositorySink(node: AcornNode, base: string): boolean {
    if (node.type.startsWith('Import') || node.type.startsWith('Export')) {
      const target = repositoryAstNode(node['source'])
      if (target) {
        visitPathSink(target, base)
        return true
      }
    }
    if (node.type === 'CallExpression') {
      const name = repositoryExpressionName(repositoryAstNode(node['callee']))
      if (name === 'require' || isRepositorySourceRead(name)) {
        const argument = repositoryAstNode(
          (node['arguments'] as unknown[] | undefined)?.[0],
        )
        if (argument) {
          visitPathSink(argument, name === 'require' ? base : root)
        }
        return true
      }
    }
    return false
  }
  function visitTree(rootNode: AcornNode, base: string): void {
    const stack: AcornNode[] = [rootNode]
    while (stack.length > 0) {
      const node = stack.pop()!
      if (visitRepositorySink(node, base)) {
        continue
      }
      pushRepositoryAstChildren(node, stack)
    }
  }
  if (isManifestPath(file)) {
    lines = source.split(/\r?\n/u)
    scanManifestLines(source, lines, fileDir, record)
    analysis.hits.sort((left, right) => left.lineNumber - right.lineNumber)
    return analysis
  }
  const ast = parseRepositorySource(source)
  if (ast) {
    if (
      !DYNAMIC_OR_READ_SINK_RE.test(source) &&
      !source.includes('\\u') &&
      Array.isArray(ast['body'])
    ) {
      visitStaticModuleSources(
        ast['body'] as AcornNode[],
        fileDir,
        visitPathSink,
      )
    } else {
      collectRepositoryBindings(ast, context)
      visitTree(ast, fileDir)
    }
  } else if (source.trim()) {
    recordUnproven(0)
  }
  analysis.hits.sort((left, right) => left.lineNumber - right.lineNumber)
  return analysis
}

export function scanRepositoryReferences(
  source: string,
  file: string,
): CrossRepositoryHit[] {
  return analyzeCrossRepositoryPaths(source, file).hits
}

const repositoryAstCache = new Map<string, ReturnType<typeof tryParse>>()
function parseRepositorySource(source: string): ReturnType<typeof tryParse> {
  if (repositoryAstCache.has(source)) {
    return repositoryAstCache.get(source)
  }
  const ast = tryParse(source)
  if (source.length <= 262_144) {
    if (repositoryAstCache.size >= 32) {
      repositoryAstCache.clear()
    }
    repositoryAstCache.set(source, ast)
  }
  return ast
}
