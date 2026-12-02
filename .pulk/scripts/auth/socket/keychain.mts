import { writeSecret } from '../keychain/store.mts'
import type { CredentialAddress } from '../types.mts'

export async function writePulkManagedCredential(
  entry: CredentialAddress & { value: string },
): Promise<void> {
  await writeSecret(entry)
}
