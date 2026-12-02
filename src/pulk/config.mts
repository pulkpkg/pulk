import { validate } from './config.validator.mjs'

export interface ValidationErrorLike {
  readonly path?: string | readonly string[] | undefined
  readonly instancePath?: string | undefined
  readonly message?: string | undefined
}

export interface PulkConfigContext {
  readonly path: string
  readonly profile: string
  readonly [key: string]: unknown
}

export interface PulkConfigPortless {
  readonly app?: string | undefined
  readonly serveCommand?: string | undefined
}

export interface PulkConfig {
  readonly schemaVersion?: number | undefined
  readonly contexts: readonly PulkConfigContext[]
  readonly portless?: PulkConfigPortless | undefined
  readonly [key: string]: unknown
}

export function validationMessage(
  errors: readonly ValidationErrorLike[],
): string {
  return errors
    .map(error => {
      const location = Array.isArray(error.path)
        ? error.path.join('.') || '(root)'
        : error.path || error.instancePath || '(root)'
      return `${location}: ${error.message}`
    })
    .join('\n')
}

function validateContextPaths(config: PulkConfig): void {
  const paths = new Set<string>()
  for (const context of config.contexts) {
    const { path } = context
    if (
      path !== '.' &&
      (path.startsWith('/') ||
        path.includes('\\') ||
        path.includes('\0') ||
        path.split('/').some(part => !part || part === '.' || part === '..'))
    ) {
      throw new TypeError(
        `Invalid Pulk config: contexts path must be a normalized repository-relative path: ${path}`,
      )
    }
    const key = `${path.toLowerCase()}\0${context.profile}`
    if (paths.has(key)) {
      throw new TypeError(
        `Invalid Pulk config: profile contexts must be unique per path, including case-insensitive duplicates: ${path} (${context.profile})`,
      )
    }
    paths.add(key)
  }
}

export function parseConfig(value: unknown): PulkConfig {
  const result = validate(value)
  if (!result.valid) {
    throw new TypeError(
      `Invalid Pulk config:\n${validationMessage(result.errors)}`,
    )
  }
  const config = value as PulkConfig
  validateContextPaths(config)
  return config
}
