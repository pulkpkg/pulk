// Pulk utility: JSON with a useful source path on errors.
import { readFileSync } from 'node:fs'
export function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    throw new Error(`Cannot read JSON from ${file}: ${message}`, {
      cause,
    })
  }
}
