/**
 * Where the kernel keeps what plugins need to reach their providers (API keys, tokens, regions), and its own SSH key
 * and workers' tokens, apart from the projects and the preferences, which get copied, synced and shared. `SecretStore`
 * is the seam: with a shell's OS keychain (Electron's safeStorage), `keychainVault` keeps a file only the keychain
 * opens; without one, `vaultWithoutKeychain` keeps an encrypted file in the data folder.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from 'node:crypto'
import { closeSync, fstatSync, linkSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { access, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { AgentSecrets } from '@picreation/agent'
import { z } from 'zod'
import { lockOnceFree } from './lock'
import { lockPrivateFolders, privateAgentFiles, type AgentFileKind } from './projectFiles'
import { KernelError } from './shared/rpc'

/** Every plugin's credentials, by plugin id, then by the key its manifest gives them. */
export type Secrets = Record<string, Record<string, string>>

export interface SecretStore {
  load(): Promise<Secrets>
  save(secrets: Secrets): Promise<void>
}

const secretsSchema = z.record(z.string(), z.record(z.string(), z.string()))

const evaluationSchema = z.strictObject({
  login: z.strictObject({ provider: z.string(), piProvider: z.string(), credential: z.string(), deviceId: z.uuid() }).optional(),
})
const oauth = z.object({ type: z.literal('oauth'), access: z.string(), refresh: z.string(), expires: z.number() })

/** Read once per kernel, not once per request. A damaged or unrelated vault must never become a fresh login. */
export async function evaluationLogin(provider: string | null, vault: SecretStore): Promise<NonNullable<AgentSecrets['evaluation']>> {
  const checked = (data: Secrets) => {
    try {
      const { login } = evaluationSchema.parse(data)
      if (!login || ((!provider || login.provider === provider) && oauth.safeParse(JSON.parse(login.credential)).success)) return login
    } catch {
      // Parsing errors may quote credentials.
      throw new KernelError('refused', '无法读取评测登录凭据')
    }
    throw new KernelError('refused', '评测登录与指定的提供商或登录方式不符')
  }
  const data = await vault.load().catch((error: unknown) => {
    if (error instanceof KeychainNeeded) throw error
    throw new KernelError('refused', '无法读取评测登录凭据')
  })
  let saved = checked(data)
  if (saved && !provider) throw new KernelError('refused', '复用评测登录需要指定提供商')
  return {
    get provider() {
      return provider
    },
    read: () => saved,
    async save(login) {
      const next = checked(login ? { login } : {})
      if (saved && next && saved.piProvider !== next.piProvider) throw new KernelError('refused', '评测登录提供商已更改')
      await vault.save(next ? { login: next } : {})
      saved = next
      if (next) provider ??= next.provider
    },
  }
}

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
/** Only notebooks and interrupted requests use this marker. A missing key must never select the machine key. */
const AGENT_FILE_VERSION = 2
/** version, salt, iv, tag, then the encrypted JSON. */
const [SALT, IV, TAG] = [16, 12, 16]

function vaultBytes(file: string) {
  return readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
}

/**
 * An AES-256-GCM file whose key is derived from this machine and account, with a salt of its own. A file copied to
 * another machine or account does not open, and the secrets never sit in plain text on disk; anyone who can run
 * programs as this user can still read them, which only an OS keychain prevents.
 */
export function machineVault(file: string, seed: () => Promise<string> = machine, version = VERSION): SecretStore {
  return {
    async load() {
      const data = await vaultBytes(file)
      return data ? unseal(data, await seed(), version) : {}
    },
    async save(secrets) {
      await replace(file, seal(secrets, await seed(), version))
    },
  }
}

/** `secrets` encrypted with a key made from `seed` and a salt of their own, as a vault file holds them. */
function seal(secrets: Secrets, seed: string, version = VERSION): Buffer {
  const salt = randomBytes(SALT)
  const iv = randomBytes(IV)
  const cipher = createCipheriv('aes-256-gcm', scryptSync(seed, salt, 32), iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()])
  return Buffer.concat([Buffer.of(version), salt, iv, cipher.getAuthTag(), body])
}

/** The secrets `seal` made `data` of with `seed`; throws for a file another seed made, or one changed since. */
function unseal(data: Buffer, seed: string, version = VERSION): Secrets {
  if (data[0] !== version) throw new Error(`the credentials file has version ${data[0]}, this app reads ${version}`)
  const salt = data.subarray(1, 1 + SALT)
  const iv = data.subarray(1 + SALT, 1 + SALT + IV)
  const tag = data.subarray(1 + SALT + IV, 1 + SALT + IV + TAG)
  const decipher = createDecipheriv('aes-256-gcm', scryptSync(seed, salt, 32), iv)
  decipher.setAuthTag(tag)
  const text = Buffer.concat([decipher.update(data.subarray(1 + SALT + IV + TAG)), decipher.final()]).toString('utf8')
  return secretsSchema.parse(JSON.parse(text))
}

/** Puts `data` in `file`, readable by this user only, and replaced whole so a crash never leaves half a file. */
async function replace(file: string, data: Buffer): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`
  await writeFile(temp, data, { mode: 0o600 })
  await rename(temp, file)
}

const KEY_BYTES = 32

/**
 * The vault key kept in `file`: 32 random bytes, readable by this user only, made on first use; one of another length,
 * or that others may read, is refused. Read at once, as a person's vault is read where the kernel answers at once.
 */
function readKey(file: string, create = true): string {
  const read = () => {
    const handle = openSync(file, 'r')
    try {
      // Anyone who can read the key opens the vault; Windows has no such bits to check.
      if (process.platform !== 'win32' && (fstatSync(handle).mode & 0o077) !== 0)
        throw new Error(`the vault key ${file} can be read by other users; make it readable by this user only (chmod 600)`)
      const key = readFileSync(handle)
      // An empty or cut-short key would still encrypt, under a key anyone could guess.
      if (key.length !== KEY_BYTES) throw new Error(`the vault key ${file} has ${key.length} bytes, not ${KEY_BYTES}`)
      return key.toString('base64')
    } finally {
      closeSync(handle)
    }
  }
  try {
    return read()
  } catch (error) {
    if (!create || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // Written whole, then linked into place, which fails if it is there: of two starts making it at once, one key is kept
  // and both read it, never a half-written file.
  const temp = `${file}.${randomUUID()}.tmp`
  writeFileSync(temp, randomBytes(KEY_BYTES), { mode: 0o600 })
  try {
    linkSync(temp, file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    rmSync(temp, { force: true })
  }
  return read()
}

/**
 * A vault key kept in `file` instead of one made from this machine, so the secrets open wherever the data goes with it,
 * as a server's do in a new container (`readKey`).
 */
export function keyFile(file: string): () => Promise<string> {
  return async () => readKey(file)
}

/** A different project or account may already need this key. Inspect only the version byte, never its contents. */
async function firstWriteKey(key: string, kind: AgentFileKind) {
  try {
    return readKey(key, false)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const unlock = await lockPrivateFolders(dirname(key))
  try {
    const version = Buffer.alloc(1)
    for await (const path of privateAgentFiles(dirname(key), kind)) {
      const file = await open(path)
      try {
        const { bytesRead } = await file.read(version, 0, 1, 0)
        // A concurrent first save may have installed the key since the initial read.
        if (bytesRead && version[0] === AGENT_FILE_VERSION) return readKey(key, false)
      } finally {
        await file.close()
      }
    }
    return readKey(key)
  } finally {
    await unlock()
  }
}

/** Migrate only a record that both the original machine and its owner can read, in one atomic replacement. */
export function agentVault(file: string, dataDir: string, kind: AgentFileKind) {
  const key = join(dataDir, `agent-${kind}.key`)
  let opened: string | undefined
  const forWrite = async () => {
    // A later edit of a paused task must not silently switch to a replacement key.
    if (opened === undefined) opened = await firstWriteKey(key, kind)
    else if (readKey(key, false) !== opened) throw new Error('the agent file key changed')
    return opened
  }
  const { save } = machineVault(file, forWrite, AGENT_FILE_VERSION)
  return {
    /** Invalidate cached tasks on key loss. The next load reports the failure to their owner. */
    keyAvailable() {
      try {
        return readKey(key, false) === opened
      } catch {
        return false
      }
    },
    async load<T>(parse: (saved: Secrets) => T): Promise<{ value: T; warning?: string } | undefined> {
      const data = await vaultBytes(file)
      if (!data) return undefined
      if (data[0] === VERSION) {
        const saved = unseal(data, await machine())
        const value = parse(saved)
        try {
          await save(saved)
        } catch {
          // Keeping a verified record read-only is not the same as losing access to the person's private context.
          return { value, warning: '旧版记录未能迁移。请先备份数据文件夹，检查密钥、磁盘空间和写入权限后重试。' }
        }
        return { value }
      }
      opened = readKey(key, false)
      return { value: parse(unseal(data, opened, AGENT_FILE_VERSION)) }
    },
    save,
  }
}

/** One person's secrets as the kernel uses them: read at once, changed one change after another. */
export interface Vault {
  /** The secrets kept now. */
  read(): Secrets
  /** Saves `change` of the secrets kept now, after the changes asked for before it, and answers what it saved. */
  change(change: (secrets: Secrets) => Secrets): Promise<Secrets>
}

/**
 * What the server keeps for a person at the top of their folder: their vault and its key (`personVault`), their
 * preferences (`People`) and their copies of the files they brought models in by (`KeptSources`). They are the gateway's
 * and the kernels', never the person's files, so `jailed` refuses them to the person and `listFolder` leaves them out:
 * moved or exported, the vault would take their keys with it.
 */
export const PERSON_FILES = {
  vault: 'vault',
  key: 'vault.key',
  prefs: 'prefs.json',
  sources: 'sources',
  activity: 'activity.jsonl',
} as const

/**
 * The vault of one person on a server, in their folder `dir`: `vault/credentials.bin`, keyed by `vault.key` beside it
 * (`readKey`), never by the machine, so it opens in a new container. Every project kernel the person has open reads and
 * writes it: a change re-reads the file under the lock `vault/.lock`, changes it and replaces it whole, so two kernels
 * saving different keys at once both keep theirs, and a read takes the file afresh once another kernel replaced it.
 */
export function personVault(dir: string): Vault {
  const file = join(dir, PERSON_FILES.vault, 'credentials.bin')
  const key = join(dir, PERSON_FILES.key)
  let kept: { secrets: Secrets; of: string } = { secrets: {}, of: '' }
  /** Which file is there: each change puts a new one in its place, so its inode tells one from the next. */
  const version = () => {
    try {
      const { ino, mtimeMs, size } = statSync(file)
      return `${ino}:${mtimeMs}:${size}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw error
    }
  }
  const read = (): Secrets => {
    const of = version()
    if (of !== kept.of) kept = { secrets: of ? unseal(readFileSync(file), readKey(key)) : {}, of }
    return kept.secrets
  }
  let changing: Promise<unknown> = Promise.resolve()
  return {
    read,
    change(change) {
      const changed = changing.then(async () => {
        await mkdir(dirname(file), { recursive: true })
        const unlock = await lockOnceFree(join(dir, PERSON_FILES.vault, '.lock'))
        try {
          const next = change(read())
          await replace(file, seal(next, readKey(key)))
          kept = { secrets: next, of: version() }
          return next
        } finally {
          await unlock()
        }
      })
      changing = changed.catch(() => undefined)
      return changed
    },
  }
}

/** The folder of `account` under `people`; null for an account that is not one plain folder name there. */
export function personFolder(people: string, account: string): string | null {
  if (!account || basename(account) !== account || account === '.' || account === '..') return null
  return join(people, account)
}

/**
 * The vault of each account on a server, in its folder under `people` (`<people>/<account>/`, `personVault`); null for
 * an account that is not one plain folder name there, so none reaches another's folder or one outside.
 */
export function peopleVaults(people: string): (account: string) => Vault | null {
  const vaults = new Map<string, Vault>()
  return (account) => {
    const dir = personFolder(people, account)
    if (dir === null) return null
    const vault = vaults.get(account) ?? personVault(dir)
    vaults.set(account, vault)
    return vault
  }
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
    super('refused', '无法使用系统钥匙串，凭据不能读取或保存：从桌面应用启动')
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
