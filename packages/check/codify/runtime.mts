import { existsSync, realpathSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

export function findRepoRoot(startDir: string): string {
  let dir = startDir
  let nearestPackageRoot: string | undefined
  while (true) {
    if (existsSync(path.join(dir, '.git'))) {
      return dir
    }
    if (!nearestPackageRoot && existsSync(path.join(dir, 'package.json'))) {
      nearestPackageRoot = dir
    }
    const parent = path.dirname(dir)
    if (parent === dir) {
      return nearestPackageRoot ?? process.cwd()
    }
    dir = parent
  }
}

export const REPO_ROOT = findRepoRoot(
  path.dirname(fileURLToPath(import.meta.url)),
)

export interface ScriptRecipe {
  readonly intent: string
  readonly args: readonly string[]
  readonly mutates?: boolean
  readonly describe?: string
}

export interface ScriptMeta {
  describe: string
  help: string
  json?: 'native' | 'result' | 'none' | 'envelope'
  heavyJob?: 'test' | 'coverage' | 'build' | 'type' | 'benchmark'
  mutates?: boolean
  intents?: readonly string[]
  replaces?: readonly string[]
  recipes?: readonly ScriptRecipe[]
}

export function isMainModule(
  importMetaUrl: string,
  entryPath = process.argv[1],
  allowBundled = false,
): boolean {
  if (!entryPath) {
    return false
  }
  if (
    !allowBundled &&
    (importMetaUrl.endsWith('.generated.mjs') ||
      importMetaUrl.endsWith('.generated.cjs'))
  ) {
    return false
  }
  try {
    return (
      realpathSync(fileURLToPath(importMetaUrl)) === realpathSync(entryPath)
    )
  } catch {
    return false
  }
}

type MainFn = (
  args: readonly string[],
) => number | void | Promise<number | void>

export function runMain(main: MainFn, meta?: ScriptMeta): void {
  const args = process.argv.slice(2)
  if (meta && args.includes('--describe')) {
    if (args.includes('--json')) {
      console.log(
        JSON.stringify({
          describe: meta.describe,
          help: meta.help,
          ...(meta.json !== undefined ? { json: meta.json } : {}),
          ...(meta.mutates !== undefined ? { mutates: meta.mutates } : {}),
          ...(meta.intents ? { intents: meta.intents } : {}),
          ...(meta.replaces ? { replaces: meta.replaces } : {}),
          ...(meta.recipes ? { recipes: meta.recipes } : {}),
        }),
      )
    } else {
      console.log(meta.describe)
    }
    return
  }
  if (meta && (args.includes('--help') || args.includes('-h'))) {
    console.log(`${meta.describe}\n\n${meta.help}`)
    return
  }
  void Promise.resolve()
    .then(() => main(args))
    .then(outcome => {
      if (typeof outcome === 'number') {
        process.exitCode = outcome
      }
      if (args.includes('--json') && meta?.json === 'result') {
        console.log(
          JSON.stringify({
            ok: (process.exitCode ?? 0) === 0,
            exitCode: process.exitCode ?? 0,
          }),
        )
      }
    })
    .catch(error => {
      const message = error instanceof Error ? error.message : String(error)
      console.error(message)
      process.exitCode = 1
      if (args.includes('--json') && meta?.json === 'result') {
        console.log(JSON.stringify({ ok: false, exitCode: 1, error: message }))
      }
    })
}
