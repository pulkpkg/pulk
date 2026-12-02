// MIT licensed. Pulk adaptation: literal paths within a caller-owned root.
// No globs, implicit shared roots, or permission-error suppression.
import { lstatSync, realpathSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
export interface SafeDeleteOptions {
  readonly root?: string | undefined
  readonly recursive?: boolean | undefined
}

function validateRelative(relative: unknown): asserts relative is string {
  if (
    typeof relative !== 'string' ||
    !relative ||
    path.posix.isAbsolute(relative) ||
    path.win32.isAbsolute(relative) ||
    relative.includes('\\') ||
    /[:*?[\]{}\0]/.test(relative) ||
    relative.split('/').some(p => !p || p === '.' || p === '..' || p === '.git')
  ) {
    throw new Error('Delete requires a literal descendant path')
  }
}
function targetWithinRoot(relative: unknown, root: unknown): string {
  if (typeof root !== 'string' || !root) {
    throw new TypeError('An explicit root is required')
  }
  validateRelative(relative)
  if (lstatSync(root).isSymbolicLink()) {
    throw new Error('Delete root must not be a symlink')
  }
  let current = realpathSync(root)
  if (current === path.parse(current).root) {
    throw new Error('Refusing filesystem root as deletion boundary')
  }
  const parts = relative.split('/')
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!)
    try {
      const info = lstatSync(current)
      if (info.isSymbolicLink()) {
        throw new Error('Refusing symlink in delete path')
      }
      if (i < parts.length - 1 && !info.isDirectory()) {
        throw new Error('Delete ancestor is not a directory')
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw error
      }
    }
  }
  return current
}
export function safeDeleteSync(
  relative: string,
  { root, recursive = false }: SafeDeleteOptions = {},
): void {
  rmSync(targetWithinRoot(relative, root), { recursive, force: true })
}
export async function safeDelete(
  relative: string,
  { root, recursive = false }: SafeDeleteOptions = {},
): Promise<void> {
  await rm(targetWithinRoot(relative, root), { recursive, force: true })
}
// Intended for owned workspaces, not a security boundary against concurrent hostile
// filesystem mutation. Missing descendants are allowed; all other errors propagate.
