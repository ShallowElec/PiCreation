/**
 * Adding a machine over SSH, as its three screens go: the person pastes an ssh command and compares the host keys
 * (`parseSshCommand`, `scan`), enters the password once so the app's key is installed (`trust`), sees what the machine
 * has and picks the data folder (`probe`), and the worker is installed and started there (`install`), which adds the
 * machine. What is known about a machine before it is added is a draft, kept in memory for 30 minutes under the id
 * the machine then gets, which its host keys are pinned under.
 */
import { rm } from 'node:fs/promises'
import { rewriteWith, type MirrorRules } from '../net/mirrors'
import type { HostKeyInfo, MachineInfo, MachineInstallStep, MachineProbe, SshTarget, SshTransportConfig } from '../shared/calls/machines'
import { because, messageOf, worded } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { authorize, install, probe, start, sshRemote, stop, type Probe } from '../ssh/bootstrap'
import { ssh, SshError } from '../ssh/command'
import { HostUnreachable, pinHostKeys, scanHostKeys, type HostKey } from '../ssh/hostKeys'
import { checkCap } from './billing'
import type { Bundle } from './bundle'
import { newMachineId, type Machines } from './machines'
import type { SshHome } from './ssh'
import { workerArgv, workerData } from './sshTransport'

/** How long a draft is kept: long enough to read a provider's page for the fingerprint and type a password. */
const DRAFT_MS = 30 * 60 * 1000
/** How often, in ms, the bundle's upload tells how far it is, as the download queue tells its own. */
const SENT_EVERY_MS = 250

const HOST = /^[A-Za-z0-9.:_-]{1,253}$/
const USER = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/

/** `host` without the brackets of an IPv6 address, if it is a host at all. */
function hostOf(host: string): string | null {
  const bare = host.replace(/^\[(.*)\]$/, '$1')
  return HOST.test(bare) && !bare.startsWith('-') ? bare : null
}

function portOf(port: string): number | null {
  const number = Number(port)
  return /^\d{1,5}$/.test(port) && number >= 1 && number <= 65535 ? number : null
}

const refused = (why: string) => new KernelError('invalid', why)

/**
 * The machine a pasted ssh command reaches: `ssh -p 10309 root@host`, `ssh root@host -p 10309`, `ssh -p10309 …` or
 * `ssh://root@host:10309`. An `-i` key file is left out with a note, as the app logs in with its own key; anything
 * else, such as another option or a command to run, is refused, as the app could not do what it asks.
 */
export function parseSshCommand(command: string): SshTarget & { note?: string } {
  const words = command.trim().split(/\s+/)
  let port = 22
  let destination: string | undefined
  let note: string | undefined
  if (words.length === 1 && words[0]?.startsWith('ssh://')) {
    const found = /^ssh:\/\/([^@/]+)@(\[[^\]]+\]|[^:/]+)(?::(\d+))?\/?$/.exec(words[0])
    if (!found) throw refused('地址格式不对，应为 ssh://root@主机:端口')
    const [, user = '', host = '', given] = found
    destination = `${user}@${host}`
    if (given !== undefined) port = portOf(given) ?? -1
  } else {
    if (words[0] !== 'ssh') throw refused('粘贴的应该是一条 ssh 命令，比如 ssh -p 10309 root@主机')
    for (let i = 1; i < words.length; i++) {
      const word = words[i] ?? ''
      if (word === '-p' || word.startsWith('-p')) {
        port = portOf(word === '-p' ? (words[++i] ?? '') : word.slice(2)) ?? -1
      } else if (word === '-i' || word.startsWith('-i')) {
        if (word === '-i') i++
        note = '命令里的 -i 密钥文件不会用到：PiCreation 用自己的密钥登录'
      } else if (word.startsWith('-')) throw refused(`不支持 ssh 的 ${word} 选项`)
      else if (destination === undefined) destination = word
      else throw refused('ssh 命令后面不能带要运行的命令')
    }
  }
  if (port < 0) throw refused('端口应该是 1 到 65535 的数字')
  const at = destination?.lastIndexOf('@') ?? -1
  if (!destination || at < 1) throw refused('缺少用户名，应该像 root@主机')
  const user = destination.slice(0, at)
  const typed = destination.slice(at + 1)
  const host = hostOf(typed)
  if (!USER.test(user)) throw refused(`用户名「${user}」无效`)
  if (!host) throw refused(typed ? `主机地址「${typed}」无效，应为域名或 IP 地址` : '缺少主机地址，应该像 root@主机')
  return { host, port, user, ...(note ? { note } : {}) }
}

/**
 * The URLs a machine is checked against: each upstream's probe from the mirror plugins, the same through each of its
 * mirrors, and each model site's home page.
 */
export function probeTargets(rules: Pick<MirrorRules, 'upstreams' | 'mirrors'>, sites: readonly string[]): string[] {
  const upstreams = rules.upstreams.flatMap((u) => (u.probe ? [u.probe] : []))
  const mirrors = rules.mirrors.flatMap((m) => {
    const probed = rules.upstreams.find((u) => u.id === m.upstream)?.probe
    const url = probed && rewriteWith(m, probed)
    return url ? [url] : []
  })
  return [...new Set([...upstreams, ...mirrors, ...sites])]
}

/** Node's name for a CPU, as its archives are named, by `uname -m`'s. */
export const NODE_ARCH: Record<string, string> = { x86_64: 'x64', amd64: 'x64', aarch64: 'arm64', arm64: 'arm64' }

/**
 * Node `version` for Linux on `arch`: its archive's sha256 from nodejs.org's SHASUMS256.txt, which only the origin is
 * trusted for, and the sources to fetch it from, mirrors among them, which the hash makes safe.
 */
export async function nodeRelease(
  version: string,
  arch: string,
  net: { text(url: string): Promise<string>; sources(url: string, sha256: string): Promise<string[]> },
): Promise<{ urls: string[]; sha256: string }> {
  const cpu = NODE_ARCH[arch]
  if (!cpu) throw new KernelError('refused', `远程机器是 ${arch} 架构，现在只支持 x86_64 和 aarch64`)
  const base = `https://nodejs.org/dist/v${version}/`
  const name = `node-v${version}-linux-${cpu}.tar.gz`
  const sums = await net.text(`${base}SHASUMS256.txt`)
  const sha256 = sums
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .find(([, file]) => file === name)?.[0]
  if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`nodejs.org 没有列出 ${name}`)
  return { urls: await net.sources(`${base}${name}`, sha256), sha256 }
}

/** Mounts that are not disks to keep data on, though df lists them: the system's own, and files a container is given. */
const NOT_FOR_DATA = /^\/(dev|proc|sys|run|boot|etc)(\/|$)/

/** The data folder to suggest: `picreation` in the home folder or at the top of the writable disk with most room. */
export function suggestDataDir(found: Pick<Probe, 'disks' | 'home'>): string | null {
  const disks = found.disks.filter(
    (d) => d.writable && !NOT_FOR_DATA.test(d.mount) && !/^(tmpfs|devtmpfs|shm|udev|none)$/.test(d.filesystem),
  )
  const best = disks.reduce<(typeof disks)[number] | undefined>((a, b) => (a && a.free >= b.free ? a : b), undefined)
  if (!best) return null
  // The disk the home folder is on is the one whose mount is the longest beginning of its path.
  const homeDisk = found.home
    ? found.disks
        .filter((d) => `${found.home}/`.startsWith(`${d.mount.replace(/\/$/, '')}/`))
        .sort((a, b) => b.mount.length - a.mount.length)[0]
    : undefined
  return homeDisk === best ? `${found.home.replace(/\/$/, '')}/picreation` : `${best.mount.replace(/\/$/, '')}/picreation`
}

interface Draft {
  id: string
  name: string
  target: SshTarget
  keys: HostKey[]
  trusted: boolean
  probe?: Probe
  installing: boolean
  expires: number
}

export interface MachineDraftsDeps {
  home: SshHome
  machines: Pick<Machines, 'add'>
  /** What the worker is started with besides its folders, such as `--fake-backend` in tests. */
  workerArgs: readonly string[]
  /** The URLs to check the machine reaches (`probeTargets`). */
  probeUrls(): Promise<string[]>
  /** Node for the machine's `arch` (`nodeRelease`). */
  node(arch: string): Promise<{ urls: string[]; sha256: string }>
  bundle(): Promise<Bundle>
  /** Hears each step of an install. */
  progress(step: MachineInstallStep): void
  /** Whether the preference `remoteMachines` is on. */
  enabled(): boolean
  /** Where the app's key goes on the machine, from the login's home folder; a test gives a file of its own. */
  authorizedKeys?: string
  now?(): number
}

/** What may not be written to, as GNU's and busybox's programs and the shells name it. */
const NOT_WRITABLE = /can(?:no|')t create (?:directory |regular file )?['‘"]?(\/[^'’":]*)['’"]?: Permission denied/i

/** A failure of ssh in words for the person adding the machine; any other error is the kernel's own and passes. */
export function sshFailure(error: unknown): unknown {
  if (!(error instanceof SshError)) return error
  if (error.kind === 'auth') return new KernelError('refused', '登录被拒绝：密码不对，或这台机器不允许这样登录', { cause: error })
  if (error.kind === 'hostKey') return new KernelError('conflict', '这台机器出示的主机密钥和刚才看到的不一样', { cause: error })
  if (error.kind === 'temporary') return because('连不上这台机器', error)
  const folder = NOT_WRITABLE.exec(error.message)?.[1]
  if (folder) return new KernelError('refused', `没有权限写入这台机器上的「${folder}」`, { cause: error })
  return because('这台机器上的命令没有成功', error, 'refused')
}

export class MachineDrafts {
  readonly #d: MachineDraftsDeps
  readonly #drafts = new Map<string, Draft>()

  constructor(deps: MachineDraftsDeps) {
    this.#d = deps
  }

  #now(): number {
    return this.#d.now?.() ?? Date.now()
  }

  #enabled(): void {
    if (!this.#d.enabled()) throw new KernelError('refused', '远程机器没有打开')
  }

  /** Forgets the drafts past their time, with the keys pinned for them, as no machine has their id. */
  async #expire(): Promise<void> {
    for (const draft of this.#drafts.values()) {
      if (draft.expires > this.#now() || draft.installing) continue
      this.#drafts.delete(draft.id)
      await rm(this.#d.home.knownHosts(draft.id), { force: true })
    }
  }

  async #draft(id: string): Promise<Draft> {
    this.#enabled()
    await this.#expire()
    const draft = this.#drafts.get(id)
    if (!draft) throw new KernelError('not-found', '这次添加已过期，请重新开始')
    return draft
  }

  #connection(draft: Draft, password?: string) {
    return this.#d.home.connection(draft.id, draft.target, password)
  }

  parse(command: string): SshTarget & { note?: string } {
    this.#enabled()
    return parseSshCommand(command)
  }

  /** Reads the keys `target` offers and starts a draft with them. */
  async scan(target: SshTarget & { name: string }): Promise<{ draft: string; keys: HostKeyInfo[] }> {
    this.#enabled()
    await this.#expire()
    let keys: HostKey[]
    try {
      keys = await scanHostKeys(target.host, target.port)
    } catch (error) {
      // Its sentence already says what to check.
      throw error instanceof HostUnreachable ? error : because('读不到这台机器的主机密钥', error)
    }
    const id = newMachineId()
    const { name, ...at } = target
    this.#drafts.set(id, { id, name, target: at, keys, trusted: false, installing: false, expires: this.#now() + DRAFT_MS })
    return { draft: id, keys: keys.map(({ type, fingerprint }) => ({ type, fingerprint })) }
  }

  /**
   * Pins the keys the person saw and makes sure the app's key logs in: tried first, as a machine added before already
   * has it, and otherwise installed with `password`, which logs in that once and is then dropped. The key logging in
   * alone, with no password allowed, is what proves it.
   */
  async trust(id: string, password?: string): Promise<void> {
    const draft = await this.#draft(id)
    await pinHostKeys(this.#d.home.knownHosts(id), id, draft.keys)
    const keyLogin = async () => ssh(await this.#connection(draft), ['true'])
    try {
      await keyLogin()
      draft.trusted = true
      return
    } catch (error) {
      if (!(error instanceof SshError && error.kind === 'auth')) throw sshFailure(error)
    }
    if (!password) throw new KernelError('refused', '这台机器还不认识这台电脑的密钥，需要输入一次密码')
    try {
      await authorize(sshRemote(await this.#connection(draft, password)), await this.#d.home.authorizedKey(), this.#d.authorizedKeys)
    } catch (error) {
      throw sshFailure(error)
    }
    try {
      await keyLogin()
    } catch (error) {
      if (error instanceof SshError && error.kind === 'auth') {
        throw new KernelError('refused', '密钥已装到这台机器上，但它仍不接受用密钥登录：它的 SSH 可能不读 ~/.ssh/authorized_keys')
      }
      throw sshFailure(error)
    }
    draft.trusted = true
  }

  /**
   * Hands trusted draft `id` over to a server reached over SSH (`ServerTunnels`), whose keys stay pinned under its id
   * once it is no draft to expire; nothing for any other id.
   */
  release(id: string): void {
    if (this.#drafts.get(id)?.trusted) this.#drafts.delete(id)
  }

  async #trusted(id: string): Promise<Draft> {
    const draft = await this.#draft(id)
    if (!draft.trusted) throw new KernelError('refused', '先信任这台机器')
    return draft
  }

  /** What the machine has, and the sources it reaches, with the data folder to suggest. */
  async probe(id: string): Promise<MachineProbe> {
    const draft = await this.#trusted(id)
    let found: Probe
    try {
      found = await probe(sshRemote(await this.#connection(draft)), { urls: await this.#d.probeUrls() })
    } catch (error) {
      throw sshFailure(error)
    }
    draft.probe = found
    const { home: _home, fetch: _fetch, paths: _paths, ...shown } = found
    return { ...shown, dataDir: suggestDataDir(found) }
  }

  /**
   * Installs Node and the worker bundle in `options.dataDir` on the machine and starts the worker there, telling each
   * step as it begins and ends, which source Node comes from, a system package it needs and how far the bundle's upload
   * is, then adds the machine under the draft's id.
   */
  async install(
    id: string,
    options: Pick<MachineInfo, 'rate' | 'cap' | 'idleShutdown'> & { dataDir: string; idleMinutes: number },
    approvedConnection?: AbortSignal,
  ): Promise<MachineInfo> {
    approvedConnection?.throwIfAborted()
    checkCap(options.rate, options.cap)
    const draft = await this.#trusted(id)
    const found = draft.probe
    if (!found) throw new KernelError('refused', '先检查这台机器')
    if (draft.installing) throw new KernelError('conflict', '这台机器正在安装')
    draft.installing = true
    /** The step under way, and what its events keep telling: its size, where Node comes from, the package it needs. */
    type Current = { step: MachineInstallStep['step']; at: number; kept: Pick<MachineInstallStep, 'size' | 'source' | 'systemPackage'> }
    const steps: { current: Current | null; told: number } = { current: null, told: 0 }
    const finish = () => {
      const { current } = steps
      if (current)
        this.#d.progress({ draft: id, step: current.step, state: 'done', ...current.kept, seconds: (this.#now() - current.at) / 1000 })
      steps.current = null
    }
    const running = (more: Partial<MachineInstallStep> = {}) => {
      const { current } = steps
      if (current) this.#d.progress({ draft: id, step: current.step, state: 'running', ...current.kept, ...more })
    }
    const begin = (step: MachineInstallStep['step'], size?: number) => {
      finish()
      steps.current = { step, at: this.#now(), kept: size === undefined ? {} : { size } }
      running()
    }
    const keep = (more: Current['kept']) => {
      if (steps.current) steps.current.kept = { ...steps.current.kept, ...more }
      running()
    }
    const sent = (bytes: number, size: number) => {
      const now = this.#now()
      if (bytes < size && now - steps.told < SENT_EVERY_MS) return
      steps.told = now
      const seconds = (now - (steps.current?.at ?? now)) / 1000
      // Over the first second the speed says little, as the first bytes only fill buffers.
      running({ sent: bytes, ...(seconds >= 1 ? { bytesPerSecond: bytes / seconds } : {}) })
    }
    let undoStart: (() => Promise<void>) | undefined
    try {
      const connection = await this.#connection(draft)
      approvedConnection?.throwIfAborted()
      const [node, bundle] = await Promise.all([this.#d.node(found.arch), this.#d.bundle()])
      approvedConnection?.throwIfAborted()
      const installed = await install(
        sshRemote(approvedConnection ? { ...connection, signal: approvedConnection } : connection),
        { dataDir: options.dataDir, nodeUrls: node.urls, nodeSha256: node.sha256, bundle },
        {
          step: (step) => begin(step, step === 'bundle' ? bundle.size : undefined),
          source: (url) => keep({ source: new URL(url).host || url }),
          systemPackage: (name) => keep({ systemPackage: name }),
          sent: (bytes) => sent(bytes, bundle.size),
        },
      )
      approvedConnection?.throwIfAborted()
      const config: SshTransportConfig = {
        kind: 'ssh',
        ...draft.target,
        dataDir: options.dataDir,
        node: installed.node,
        worker: installed.worker,
      }
      begin('start')
      approvedConnection?.throwIfAborted()
      // Do not cut the handshake short: only its reply tells us which process belongs to this job, if any.
      const remote = sshRemote(connection)
      const data = workerData(config)
      await start(remote, data, workerArgv(config, this.#d.workerArgs), (pid) => {
        undoStart = () => stop(remote, data, 30, pid)
      })
      approvedConnection?.throwIfAborted()
      finish()
      const { rate, cap, idleMinutes, idleShutdown } = options
      const added = await this.#d.machines.add(
        {
          name: draft.name,
          transport: config,
          billed: rate !== undefined,
          ...(rate ? { rate } : {}),
          ...(cap ? { cap } : {}),
          idleMinutes,
          ...(idleShutdown ? { idleShutdown } : {}),
        },
        id,
        approvedConnection,
      )
      this.#drafts.delete(id)
      return added
    } catch (error) {
      draft.installing = false
      if (approvedConnection?.aborted) {
        await undoStart?.()
        approvedConnection.throwIfAborted()
      }
      const failed = sshFailure(error)
      const step = steps.current?.step ?? 'node'
      const { message, detail } = worded(failed)
      this.#d.progress({ draft: id, step, state: 'failed', error: message, ...(detail && { detail }) })
      console.warn(`[machines] step ${step} of adding a machine failed: ${messageOf(failed)}`)
      throw failed
    }
  }
}
