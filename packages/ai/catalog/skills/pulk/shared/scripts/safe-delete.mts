import {
  strictDelete,
  strictDeleteSync,
} from '../../../../../../../.pulk/scripts/fs/strict.mts'

export async function safeDelete(target: string, base: string): Promise<void> {
  await strictDelete(target, { base })
}

export function safeDeleteSync(target: string, base: string): void {
  strictDeleteSync(target, { base })
}
