/**
 * Where the kernel keeps what plugins need to reach their providers (API keys, tokens, regions), and its own SSH key
 * and workers' tokens, apart from the projects and the preferences, which get copied, synced and shared. `SecretStore`
 * is the seam: with a shell's OS keychain (Electron's safeStorage), `keychainVault` keeps a file only the keychain
 * opens; without one, `vaultWithoutKeychain` keeps an encrypted file in the data folder.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { access, link, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { z } from 'zod'
import { KernelError } from './shared/rpc'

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

const KEY_BYTES = 32

/**
 * A vault key kept in `file` instead of one made from this machine, so the secrets open wherever the data goes with it,
 * as a server's do in a new container. The file holds 32 random bytes, readable by this user only, made on first use; one
 * of another length, or that others may read, is refused.
 */
export function keyFile(file: string): () => Promise<string> {
  const read = async () => {
    const handle = await open(file, 'r')
    try {
      const { mode } = await handle.stat()
      // Anyone who can read the key opens the vault; Windows has no such bits to check.
      if (process.platform !== 'win32' && (mode & 0o077) !== 0)
        throw new Error(`the vault key ${file} can be read by other users; make it readable by this user only (chmod 600)`)
      const key = await handle.readFile()
      // An empty or cut-short key would still encrypt, under a key anyone could guess.
      if (key.length !== KEY_BYTES) throw new Error(`the vault key ${file} has ${key.length} bytes, not ${KEY_BYTES}`)
      return key.toString('base64')
    } finally {
      await handle.close()
    }
  }
  return () =>
    read().catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      // Written whole, then linked into place, which fails if it is there: of two starts making it at once, one key is
      // kept and both read it, never a half-written file.
      const temp = `${file}.${randomUUID()}.tmp`
      await writeFile(temp, randomBytes(KEY_BYTES), { mode: 0o600 })
      await link(temp, file)
        .catch((made: NodeJS.ErrnoException) => {
          if (made.code !== 'EEXIST') throw made
        })
        .finally(() => rm(temp, { force: true }))
      return read()
    })
}

/** An OS keychain's encryption, as a shell offers it: only this user, on this computer, can decrypt what it made. */
export interface Keychain {
  encrypt(text: string): Promise<Buffer>
  decrypt(data: Buffer): Promise<string>
}

/**
 * The secrets in `file`, encrypted by `keychain`. Until it is first saved, they are read from the vault file `legacy`
 * that the kernel kept without a keychain, which is removed once they are saved here, so no weaker copy stays behind.
 */
export function keychainVault(file: string, keychain: Keychain, legacy: string): SecretStore {
  return {
    async load() {
      const data = await readFile(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (!data) return machineVault(legacy).load()
      return secretsSchema.parse(JSON.parse(await keychain.decrypt(data)))
    },
    async save(secrets) {
      const temp = `${file}.${randomUUID()}.tmp`
      await writeFile(temp, await keychain.encrypt(JSON.stringify(secrets)), { mode: 0o600 })
      await rename(temp, file)
      await rm(legacy, { force: true })
    },
  }
}

/** The secrets are kept with a keychain that this start of the kernel has not got. */
export class KeychainNeeded extends KernelError {
  constructor() {
    super('refused', '凭据由系统钥匙串加密保存，这次启动没有钥匙串，无法读取，也不能保存新的凭据。请从能使用系统钥匙串的桌面应用启动。')
  }
}

/**
 * The vault file `file`, for a start without a keychain. Once a start with one has saved the secrets to `sealed`, they
 * are there alone, so this start can neither read them nor save any: saving would make a new set, such as a new SSH
 * key, and the next start with the keychain would drop it again.
 */
export function vaultWithoutKeychain(file: string, sealed: string, seed?: () => Promise<string>): SecretStore {
  const vault = machineVault(file, seed)
  const open = async () => {
    const kept = await access(sealed).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false
        throw error
      },
    )
    if (kept) throw new KeychainNeeded()
  }
  return {
    async load() {
      await open()
      return vault.load()
    },
    async save(secrets) {
      await open()
      await vault.save(secrets)
    },
  }
}
