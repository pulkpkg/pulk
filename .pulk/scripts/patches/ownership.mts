import path from 'node:path'
import { normalizePath } from '../paths/normalize.mts'

import { ALWAYS_TRACKED_PREFIXES } from '../github/tracked-surface.mts'

export function patchDirectoryForPackage(
  name: string,
): 'patches/pulk' | 'patches/repo' {
  const prefix = `patches/pulk/${name.replaceAll('/', '__')}@`
  return ALWAYS_TRACKED_PREFIXES.some(file => file.startsWith(prefix))
    ? 'patches/pulk'
    : 'patches/repo'
}

export function patchReferenceHasOwner(config: {
  patchPath: string
  spec: string
}): boolean {
  const { patchPath, spec } = config
  const normalized = normalizePath(patchPath)
  if (normalized !== path.posix.normalize(normalized)) {
    return false
  }
  const name = spec.slice(0, spec.lastIndexOf('@'))
  return patchDirectoryForPackage(name) === 'patches/pulk'
    ? normalized === `patches/pulk/${spec.replaceAll('/', '__')}.patch`
    : normalized.startsWith('patches/repo/')
}
