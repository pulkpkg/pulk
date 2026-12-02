import path from 'node:path'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { validateRuntimeTypeScriptSyntax } from './runtime/syntax.mts'
import { SOURCE } from './catalog.mts'
import { contents, sha256, atomicWrite } from './files.mts'

export interface CodemodProposal {
  readonly file: string
  readonly before: string
  readonly after: string
  readonly sha256: string
}

interface CodemodsCache {
  readonly base: string
  readonly baseMtime: number
  readonly lifecycleMtime: number
  readonly all: readonly string[]
  readonly active: readonly string[]
}

let codemodsCache: CodemodsCache | undefined

function walkCodemods(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory()
      ? walkCodemods(path.join(dir, entry.name), prefix + entry.name + '/')
      : entry.name.endsWith('.js')
        ? [prefix + entry.name.slice(0, -3)]
        : [],
  )
}

export function codemods({
  archived = false,
}: { archived?: boolean } = {}): string[] {
  const base = path.join(SOURCE, 'packages/pasta/codemods/functions')
  const lifecyclePath = path.join(SOURCE, 'src/pulk/catalog/lifecycle.json')
  const baseMtime = statSync(base).mtimeMs
  const lifecycleMtime = archived ? 0 : statSync(lifecyclePath).mtimeMs
  if (
    codemodsCache &&
    codemodsCache.base === base &&
    codemodsCache.baseMtime === baseMtime &&
    (archived || codemodsCache.lifecycleMtime === lifecycleMtime)
  ) {
    return (archived ? codemodsCache.all : codemodsCache.active).slice()
  }
  const all = walkCodemods(base).toSorted()
  if (archived) {
    return all.slice()
  }
  const lifecycle = JSON.parse(readFileSync(lifecyclePath, 'utf8')) as {
    modules: Record<string, { status?: string }>
  }
  const active = all.filter(
    name => lifecycle.modules[name + '.mts']?.status !== 'archived',
  )
  codemodsCache = { base, baseMtime, lifecycleMtime, all, active }
  return active.slice()
}
export function codemodPlan(
  root: string,
  name: string,
  file: string,
): CodemodProposal {
  if (!codemods({ archived: true }).includes(name)) {
    throw new Error(
      'Unknown function codemod. Run pulk codemods to list available functions.',
    )
  }
  if (!/\.(?:[cm]?[jt]s)$/.test(file)) {
    throw new Error('Function codemods require a JavaScript or TypeScript file')
  }
  const before = contents(root, file)
  if (before === null) {
    throw new Error('The target file must already exist')
  }
  const marker = `// pulk:inline ${name}`
  if (before.split(marker).length !== 2) {
    throw new Error(
      `Place exactly one ${marker} marker where the function belongs`,
    )
  }
  const rawSnippet = contents(
    path.join(SOURCE, 'packages/pasta/codemods/functions'),
    `${name}.js`,
  )
  if (rawSnippet === null) {
    throw new Error(`Missing codemod snippet: ${name}`)
  }
  const snippet = rawSnippet.trimEnd()
  if (!before.split('\n').some(line => line.trim() === marker)) {
    throw new Error('The marker must occupy its own line')
  }
  const after = before.replace(marker, () => snippet)
  if (/\.[cm]?ts$/.test(file)) {
    try {
      validateRuntimeTypeScriptSyntax(after)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(
        'Inserted snippet does not fit the target syntax or declarations: ' +
          message,
        { cause: error },
      )
    }
    return { file, before, after, sha256: sha256(snippet) }
  }
  const checked = spawnSync('node', ['--check', '--input-type=module'], {
    input: after,
    encoding: 'utf8',
  })
  if (checked.status !== 0) {
    throw new Error(
      'Inserted snippet does not fit the target syntax or declarations: ' +
        checked.stderr,
    )
  }
  return { file, before, after, sha256: sha256(snippet) }
}
export function applyCodemod(root: string, proposal: CodemodProposal): void {
  if (contents(root, proposal.file) !== proposal.before) {
    throw new Error('Codemod target changed after preview')
  }
  atomicWrite(root, proposal.file, proposal.after)
}
