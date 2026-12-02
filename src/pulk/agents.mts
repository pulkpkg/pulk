import type { Stats } from 'node:fs'
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { atomicWrite, contents, sha256 } from './files.mts'

const ROOT_GUIDANCE =
  'If `.pulk/AGENTS.md` exists, read and apply its optional Pulk guidance.'

export interface AgentsFileChange {
  readonly file: string
  readonly before: string | null
  readonly after: string
  readonly status: 'unchanged' | 'create' | 'update'
}

export interface AgentsProposal {
  readonly schemaVersion: 1
  readonly root: string
  readonly source: string
  readonly changes: readonly AgentsFileChange[]
}

export function agentsPlan(root: string, source: string): AgentsProposal {
  const sourcePath = path.resolve(source)
  const sourceInfo = sourceStat(sourcePath)
  if (!sourceInfo) {
    throw new Error(`Personal preferences source does not exist: ${sourcePath}`)
  }
  const sourceFile = sourceInfo.isDirectory()
    ? path.join(sourcePath, 'AGENTS.md')
    : sourcePath
  const sourceRoot = sourceInfo.isDirectory()
    ? sourcePath
    : path.dirname(sourcePath)
  const preferences = readFileSync(sourceFile, 'utf8').trim()
  if (!preferences) {
    throw new Error(`Personal preferences source is empty: ${sourceFile}`)
  }

  const rootPath = path.resolve(root)
  const changes: AgentsFileChange[] = [
    planFile(
      rootPath,
      '.pulk/AGENTS.md',
      preferences,
      'pulk:personal-preferences',
    ),
  ]
  if (contents(rootPath, 'AGENTS.md') !== null) {
    changes.push(
      planFile(rootPath, 'AGENTS.md', ROOT_GUIDANCE, 'pulk:agent-discovery'),
    )
  }
  const sourceDocs = path.join(sourceRoot, 'docs', 'agents.md')
  for (const [file, content] of readDocs(sourceDocs)) {
    changes.push(
      planFile(
        rootPath,
        `.pulk/docs/agents.md/${file}`,
        content,
        'pulk:personal-agent-doc',
      ),
    )
  }
  const sortedChanges = changes.toSorted((left, right) =>
    left.file.localeCompare(right.file),
  )
  return {
    schemaVersion: 1,
    root: rootPath,
    source: sourcePath,
    changes: sortedChanges,
  }
}

function sourceStat(file: string): Stats | null {
  try {
    const info = lstatSync(file)
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
      throw new Error(`Refusing symlink or unexpected source type: ${file}`)
    }
    return info
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

function readDocs(directory: string, relative = ''): Array<[string, string]> {
  const current = path.join(directory, relative)
  const info = sourceStat(current)
  if (!info) {
    return []
  }
  if (!info.isDirectory()) {
    throw new Error(`Expected a directory for personal agent docs: ${current}`)
  }
  const results: Array<[string, string]> = []
  for (const entry of readdirSync(current).toSorted()) {
    const child = path.join(relative, entry)
    const childPath = path.join(directory, child)
    const childInfo = sourceStat(childPath)
    if (childInfo?.isDirectory()) {
      results.push(...readDocs(directory, child))
    } else if (childInfo?.isFile() && entry.endsWith('.md')) {
      results.push([
        child.replaceAll(path.sep, '/'),
        readFileSync(childPath, 'utf8'),
      ])
    } else {
      throw new Error(`Unsupported personal agent doc: ${childPath}`)
    }
  }
  return results
}

function planFile(
  root: string,
  file: string,
  content: string,
  marker: string,
): AgentsFileChange {
  const before = contents(root, file)
  const after = merge(before ?? '', content, marker, file)
  return {
    file,
    before,
    after,
    status:
      before === after ? 'unchanged' : before === null ? 'create' : 'update',
  }
}

function merge(
  existing: string,
  content: string,
  markerName: string,
  file: string,
): string {
  const startPattern = new RegExp(
    `<!-- ${markerName} sha256=([a-f0-9]{64}) -->`,
    'g',
  )
  const endMarker = `<!-- /${markerName} -->`
  const starts = [...existing.matchAll(startPattern)]
  const ends = [...existing.matchAll(new RegExp(endMarker, 'g'))]
  if (starts.length !== ends.length || starts.length > 1) {
    throw new Error(`${file} has conflicting Pulk markers`)
  }
  const blockContent = `\n${content.trim()}\n`
  const block = `<!-- ${markerName} sha256=${sha256(blockContent)} -->${blockContent}${endMarker}`
  if (starts.length === 1) {
    const start = starts[0]!
    const end = ends[0]!
    const startIndex = start.index ?? 0
    const endIndex = end.index ?? 0
    if (endIndex < startIndex) {
      throw new Error(`${file} has conflicting Pulk markers`)
    }
    const oldContent = existing.slice(startIndex + start[0].length, endIndex)
    if (sha256(oldContent) !== start[1]) {
      throw new Error(`Pulk-owned content in ${file} was locally edited`)
    }
    return (
      existing.slice(0, startIndex) +
      block +
      existing.slice(endIndex + end[0].length)
    )
  }
  return `${existing}${existing && !existing.endsWith('\n') ? '\n' : ''}${existing ? '\n' : ''}${block}\n`
}

export function applyAgents(proposal: AgentsProposal): string[] {
  for (const change of proposal.changes) {
    if (contents(proposal.root, change.file) !== change.before) {
      throw new Error(`File changed since preview: ${change.file}`)
    }
  }
  for (const change of proposal.changes) {
    if (change.status !== 'unchanged') {
      atomicWrite(proposal.root, change.file, change.after)
    }
  }
  return proposal.changes
    .filter(change => change.status !== 'unchanged')
    .map(change => change.file)
}
