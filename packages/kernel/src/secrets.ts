/**
 * Where the kernel keeps what plugins need to reach their providers (API keys, tokens, regions), apart from the
 * projects and the preferences, which get copied, synced and shared. `SecretStore` is the seam: a shell with an OS
 * keychain (Electron's safeStorage, for one) can pass its own to the kernel; without one, `machineVault` keeps an
 * encrypted file in the data folder.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { z } from 'zod'

/** Every plugin's credentials, by plugin id, then by the key its manifest gives them. */
export type Secrets = Record<string, Record<string, string>>

export interface SecretStore {
  load(): Promise<Secrets>
  save(secrets: Secrets): Promise<void>
}

const secretsSchema = z.record(z.string(), z.record(z.string(), z.string()))

/** What ties the key to this machine and account: the machine's id where the system has one, the host and the user. */
async function machine(): Promise<string> {
  const id = await readFile('/etc/machine-id', 'utf8').catch((error: NodeJS.ErrnoException) => {
    // Only Linux keeps one there; elsewhere the host and the user are what there is.
    if (error.code === 'ENOENT') return ''
    throw error
  })
  return [id.trim(), hostname(), userInfo().username, homedir()].join('\n')
}

const VERSION = 1
/** version, salt, iv, tag, then the encrypted JSON. */
const [SALT, IV, TAG] = [16, 12, 16]

/**
 * An AES-256-GCM file whose key is derived from this machine and account, with a salt of its own. A file copied to
 * another machine or account does not open, and the secrets never sit in plain text on disk; anyone who can run
 * programs as this user can still read them, which only an OS keychain prevents.
 */
export function machineVault(file: string, seed: () => Promise<string> = machine): SecretStore {
  const keyFor = async (salt: Buffer) => scryptSync(await seed(), salt, 32)
  return {
    async load() {
      const data = await readFile(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (!data) return {}
      if (data[0] !== VERSION) throw new Error(`the credentials file has version ${data[0]}, this app reads ${VERSION}`)
      const salt = data.subarray(1, 1 + SALT)
      const iv = data.subarray(1 + SALT, 1 + SALT + IV)
      const tag = data.subarray(1 + SALT + IV, 1 + SALT + IV + TAG)
      const decipher = createDecipheriv('aes-256-gcm', await keyFor(salt), iv)
      decipher.setAuthTag(tag)
      const text = Buffer.concat([decipher.update(data.subarray(1 + SALT + IV + TAG)), decipher.final()]).toString('utf8')
      return secretsSchema.parse(JSON.parse(text))
    },
    async save(secrets) {
      const salt = randomBytes(SALT)
      const iv = randomBytes(IV)
      const cipher = createCipheriv('aes-256-gcm', await keyFor(salt), iv)
      const body = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()])
      // Readable by this user only, and replaced whole so a crash never leaves half a file.
      const temp = `${file}.${randomUUID()}.tmp`
      await writeFile(temp, Buffer.concat([Buffer.of(VERSION), salt, iv, cipher.getAuthTag(), body]), { mode: 0o600 })
      await rename(temp, file)
    },
  }
}
