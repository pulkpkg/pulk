// Pulk utility: SHA-256 content identities. Uses only Node built-ins.
import { createHash } from 'node:crypto'
export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}
