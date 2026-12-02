// MIT licensed. Locations belong to the caller; this helper creates no files.
import path from 'node:path'

export interface StoragePathsOptions {
  readonly root?: string | undefined
  readonly cache?: string | undefined
  readonly state?: string | undefined
  readonly dlx?: string | undefined
  readonly platform?: 'posix' | 'win32' | undefined
}

export interface StoragePaths {
  readonly root: string
  readonly cache: string
  readonly state: string
  readonly dlx: string
}

export function storagePaths({
  root,
  cache,
  state,
  dlx,
  platform,
}: StoragePathsOptions = {}): Readonly<StoragePaths> {
  if (platform !== undefined && platform !== 'posix' && platform !== 'win32') {
    throw new TypeError('Storage platform must be posix or win32')
  }
  const paths = platform === undefined ? path : path[platform]
  function absolute(value: unknown, name: string): string {
    if (
      typeof value !== 'string' ||
      value.includes('\0') ||
      !paths.isAbsolute(value) ||
      (paths === path.win32 && paths.parse(value).root === '\\')
    ) {
      throw new TypeError(name + ' must be an explicit absolute path')
    }
    return paths.normalize(value)
  }
  const base = absolute(root, 'root')
  return Object.freeze({
    root: base,
    cache:
      cache === undefined
        ? paths.join(base, 'cache')
        : absolute(cache, 'cache'),
    state:
      state === undefined
        ? paths.join(base, 'state')
        : absolute(state, 'state'),
    dlx: dlx === undefined ? paths.join(base, 'dlx') : absolute(dlx, 'dlx'),
  })
}
