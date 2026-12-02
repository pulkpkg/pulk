import { buildUserAgent } from '../runtime-util.mts'

export const PULK_CLIENT_NAME = 'pulk-pack'
export const PULK_RELEASE = '1.0.18'

let cachedUserAgent: string | undefined

export function pulkUserAgent(): string {
  if (cachedUserAgent === undefined) {
    cachedUserAgent = buildUserAgent({
      name: PULK_CLIENT_NAME,
      version: PULK_RELEASE,
    })
  }
  return cachedUserAgent
}
