/**
 * The app's own SSH key: ed25519, made and used with node:crypto, kept in the kernel's vault and handed to ssh only
 * through the kernel's agent (`agent.ts`), so it never sits in a file.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto'

export const ED25519 = 'ssh-ed25519'

export interface SshKey {
  privateKey: KeyObject
  /** The public key as SSH encodes it (RFC 8709): the string `ssh-ed25519`, then the 32-byte key. */
  blob: Buffer
  comment: string
}

/**
 * The vault's entries under the key's own namespace. The plugin manager holds the vault's copy in memory and saves it
 * whole, so the key goes through its view of the vault: a save straight to the `SecretStore` would be undone by its next.
 */
export interface KeyVault {
  get(): Promise<Record<string, string>>
  set(entries: Record<string, string>): Promise<void>
}

/** SSH's `string`: a uint32 length, then the bytes. */
export function sshString(bytes: Buffer | string): Buffer {
  const body = typeof bytes === 'string' ? Buffer.from(bytes) : bytes
  const length = Buffer.alloc(4)
  length.writeUInt32BE(body.length)
  return Buffer.concat([length, body])
}

function withKey(privateKey: KeyObject, comment: string): SshKey {
  // An ed25519 SubjectPublicKeyInfo ends with the 32 bytes of the key.
  const raw = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32)
  return { privateKey, blob: Buffer.concat([sshString(ED25519), sshString(raw)]), comment }
}

export function makeKey(comment: string): SshKey {
  return withKey(generateKeyPairSync('ed25519').privateKey, comment)
}

/** The key's line for a server's `~/.ssh/authorized_keys`. */
export function authorizedKey(key: SshKey): string {
  return `${ED25519} ${key.blob.toString('base64')} ${key.comment}`
}

/** A public key's fingerprint as ssh shows it: `SHA256:` and the unpadded base64 of the blob's hash. */
export function fingerprint(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`
}

/** The app's key from the vault, made and saved there the first time. */
export async function appKey(vault: KeyVault, comment: string): Promise<SshKey> {
  const { privateKey } = await vault.get()
  if (privateKey) return withKey(createPrivateKey(privateKey), comment)
  const key = makeKey(comment)
  await vault.set({ privateKey: key.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() })
  return key
}
