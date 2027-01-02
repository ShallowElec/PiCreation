/**
 * The remote machines this kernel runs pictures on, kept in `<data>/machines.json` with this kernel's id as their
 * workers know it, and their workers' tokens in the key vault, never in the file. Everything here waits behind the
 * preference `remoteMachines`: while it is off, no machine is connected or offered, and every call about machines is
 * refused. A kernel that runs on a server's worker has that worker as its one machine instead (`MachinesDeps.server`).
 */
import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Backends } from '../backend'
import type { RemoteImporter } from '../imageFormats'
import { writeAtomic } from '../project'
import type { Cost } from '@picreation/plugin-api'
import type { ServerInfo } from '../shared/api'
import { SERVER_MACHINE, type KeyProtection, type MachineCap, type MachineInfo, type MachinesState } from '../shared/calls/machines'
import type { PersonPlugin } from '../shared/calls/worker'
import type { DownloadGroup } from '../shared/models'
import { messageOf } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import type { Spend } from '../spend'
import type { KeyVault } from '../ssh/keys'
import { Unreachable } from './client'
import { Machine, type Connecting, type MachineDeps, type MachineRecord } from './machine'
import { transportOf, type SshDeps } from './transport'

/**
 * What `machines.json` holds, readable by the user only. A record's token is left out, as the vault keeps it; a file
 * written before that has it, and gives it to the vault when read.
 */
interface MachinesFile {
  machines: MachineRecord[]
}

/** A machine as `add` takes it: what the person or the add flow decided. */
type NewRecord = Omit<MachineRecord, 'id' | 'known' | 'pending'>

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** A new machine id, `m-` and 10 base32 digits; 256 is a multiple of 32, so each digit is as likely as any. */
export const newMachineId = () => `m-${[...randomBytes(10)].map((byte) => BASE32[byte % 32]).join('')}`

/** Waits longer after each failed try in a row, from a second up to half a minute. */
export const backoff = (attempt: number) => Math.min(30_000, 1000 * 2 ** (attempt - 1))

export interface MachinesDeps {
  file: string
  /** The workers' tokens, by machine id. */
  tokens: KeyVault
  /** Where `tokens` are kept, as the machines list shows. */
  keyProtection: KeyProtection
  ssh: SshDeps
  backends: MachineDeps['backends'] & Pick<Backends, 'pinPlaces'>
  held: MachineDeps['held']
  model: MachineDeps['model']
  mirrors: MachineDeps['mirrors']
  project: MachineDeps['project']
  charge: MachineDeps['charge']
  approve: MachineDeps['approve']
  budget: MachineDeps['budget']
  /** A machine's downloads changed (`downloads`). */
  downloadsChanged(): void
  /** Whether the preference `remoteMachines` is on. */
  enabled(): boolean
  /** Tells pages the machines after any of them changed: none while the preference is off. */
  emit(state: MachinesState): void
  log: MachineDeps['log']
  warn?: (message: string) => void
  retryMs?: (attempt: number) => number
  /**
   * The worker of the server this kernel runs on, reached at `url` as a kernel client of it with `token`: the one
   * machine, 服务器, made at start and connected whatever the preference. Only its pending instructions are saved;
   * `plugins` hears what it lists for this kernel to run (`personPlugins`) at each connection and after each change.
   */
  server?: { url: string; token: string; changed(info: ServerInfo): void; plugins(list: PersonPlugin[]): Promise<void> }
}

export class Machines {
  readonly #d: MachinesDeps
  #file: MachinesFile | null = null
  #loading: Promise<Machine[]> | undefined
  readonly #machines = new Map<string, Machine>()
  #on = false
  #saving: Promise<void> = Promise.resolve()
  /** The tokens as the vault has them, so a save that changed none of them does not write it. */
  #savedTokens = '{}'
  /** A server kernel knows its worker from the gateway, never from the machine list or token vault. */
  #serverPending: MachineRecord['pending']
  /** Pages are told the machines once a change is done, not once per part of it. */
  #telling = false
  /** The server's worker as last told, so pages hear it only when it changed. */
  #toldServer = ''
  /** When the server's gateway said it shuts the machine down, as it reached its owner's cost cap. */
  #closing: ServerInfo['closing']

  constructor(deps: MachinesDeps) {
    this.#d = deps
  }

  /**
   * Connects and offers the machines once the preference is turned on, a billed one through the spend gate as the person
   * connecting it would, and stops and hides them once it is off.
   */
  async sync(): Promise<void> {
    const on = this.#d.server !== undefined || this.#d.enabled()
    if (on === this.#on) return
    this.#on = on
    if (!on) {
      await Promise.all([...this.#machines.values()].map((machine) => machine.hide('远程机器已关闭')))
      this.#tell()
      return
    }
    // Not awaited, as the spend gate may wait for the person's answer about a billed machine; one refused stays disconnected.
    for (const machine of await this.#load())
      machine.connect().catch((error: unknown) => {
        this.#d.log(`machine ${machine.id} was not connected: ${messageOf(error)}`)
      })
    this.#tell()
  }

  /** An agent enables all machines in one action. No preference, activity entry or connection before the combined price is agreed. */
  async enable(agent: { spend(request: Spend): Promise<unknown> }, save: () => Promise<void>): Promise<void> {
    if (this.#d.server || this.#on) return save()
    const starts = (await this.#load()).map((machine) => ({ machine, ...machine.connection() }))
    const prices = starts.flatMap(({ price }) => price ?? [])
    const enable = async () => {
      if (this.#on || this.#d.enabled()) throw new KernelError('conflict', '远程机器设置已更改，请重试')
      await save()
      if (this.#d.enabled() && !this.#on) {
        this.#on = true
        for (const { machine, connect } of starts) connect(machine)
        this.#tell()
      }
      // Time is billed as it passes, not when connecting.
      return []
    }
    if (!prices.length) await enable()
    else
      await agent.spend({
        kind: 'spend',
        title: '启用远程机器',
        estimate: async () => (await Promise.all(prices.map((price) => price.estimate()))).flat(),
        parts: prices.flatMap((price) => (price.parts ?? []).map(({ label, cost }) => ({ label: `${price.title} · ${label}`, cost }))),
        spend: enable,
      })
  }

  /** Tells pages the machines as they are once the current change is done. */
  #tell(): void {
    if (this.#telling) return
    this.#telling = true
    queueMicrotask(() => {
      this.#telling = false
      this.#d.emit({ keyProtection: this.#d.keyProtection, machines: this.#on ? this.#infos() : [] })
      const server = this.server()
      const told = JSON.stringify(server)
      if (!server || told === this.#toldServer) return
      this.#toldServer = told
      this.#d.server?.changed(server)
    })
  }

  /** The server's worker as its people see it, for a kernel that runs on one; undefined for any other. */
  server(): ServerInfo | undefined {
    const info = this.#d.server && this.#machines.get(SERVER_MACHINE)?.serverInfo()
    return info && (this.#closing ? { ...info, closing: this.#closing } : info)
  }

  /** The server's gateway shuts the machine down at `at`, as it reached the cost cap; pages hear it with the server. */
  closing(closing: NonNullable<ServerInfo['closing']>): void {
    this.#closing = closing
    this.#tell()
  }

  #infos(): MachineInfo[] {
    return [...this.#machines.values()].map((machine) => machine.info())
  }

  /** Load every machine, returning only those that should connect automatically on startup or enable. */
  #load(): Promise<Machine[]> {
    return (this.#loading ??= this.#read().finally(() => {
      this.#loading = undefined
    }))
  }

  async #read(): Promise<Machine[]> {
    const { server } = this.#d
    if (server && !this.#machines.size) {
      const saved = await readFile(this.#pendingFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      this.#serverPending = saved === null ? undefined : (JSON.parse(saved) as MachineRecord['pending'])
      this.#machines.set(
        SERVER_MACHINE,
        this.#machine({
          id: SERVER_MACHINE,
          name: '服务器',
          transport: { kind: 'direct', url: server.url, token: server.token },
          billed: false,
          ...(this.#serverPending && { pending: this.#serverPending }),
        }),
      )
    }
    if (!server && !this.#file) {
      const read = await readFile(this.#d.file, 'utf8').catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      })
      const file = read === null ? { machines: [] } : (JSON.parse(read) as MachinesFile)
      const tokens = await this.#d.tokens.get()
      this.#savedTokens = JSON.stringify(tokens)
      const inFile = file.machines.some((m) => m.transport.kind === 'direct' && m.transport.token)
      // Before the machines are made, as they are given this kernel's id from it.
      this.#file = file
      for (const record of file.machines) {
        if (record.transport.kind === 'direct')
          record.transport = { ...record.transport, token: record.transport.token || (tokens[record.id] ?? '') }
        this.#machines.set(record.id, this.#machine(record))
      }
      // The vault first: a save that fails between the two leaves the tokens in both, not in neither.
      if (inFile) await this.#save()
    }
    return [...this.#machines.values()].filter((machine) => !machine.record.confirmedStopped)
  }

  /** The workers' tokens, by machine. */
  #tokens(): Record<string, string> {
    return Object.fromEntries(
      [...this.#machines.values()].flatMap(({ id, record }) => (record.transport.kind === 'direct' ? [[id, record.transport.token]] : [])),
    )
  }

  #machine(record: MachineRecord): Machine {
    return new Machine(record, {
      backends: this.#d.backends,
      held: this.#d.held,
      model: this.#d.model,
      mirrors: this.#d.mirrors,
      project: this.#d.project,
      charge: this.#d.charge,
      approve: this.#d.approve,
      budget: this.#d.budget,
      downloadsChanged: this.#d.downloadsChanged,
      transport: (current) => transportOf(current, this.#d.ssh),
      changed: () => void this.#save(),
      saved: () => this.#saving,
      shown: () => this.#tell(),
      log: this.#d.log,
      ...(this.#d.warn && { warn: this.#d.warn }),
      retryMs: this.#d.retryMs ?? backoff,
      ...(this.#d.server ? { kernelClient: true, personPlugins: this.#d.server.plugins } : {}),
    })
  }

  get #pendingFile(): string {
    return join(dirname(this.#d.file), 'worker-pending.json')
  }

  /**
   * Writes the machines as they are now, their tokens to the vault and the rest to the file, one write after the other;
   * one that fails is logged, the next tries again.
   */
  #save(stop?: { machine: Machine; commit(): Promise<void> }): Promise<void> {
    const saved = this.#saving.then(async () => {
      if (this.#d.server) {
        const pending = this.#machines.get(SERVER_MACHINE)?.record.pending
        if (pending === this.#serverPending) return
        if (pending?.length) await writeAtomic(this.#pendingFile, JSON.stringify(pending), 0o600)
        else await rm(this.#pendingFile, { force: true })
        this.#serverPending = pending
        return
      }
      if (!this.#file) return
      const machines = [...this.#machines.values()].map((machine) => {
        const { record } = machine
        const safe =
          record.transport.kind === 'direct' ? { ...record, transport: { kind: record.transport.kind, url: record.transport.url } } : record
        return machine === stop?.machine ? { ...safe, session: undefined, confirmedStopped: true } : safe
      })
      const tokens = this.#tokens()
      if (JSON.stringify(tokens) !== this.#savedTokens) {
        await this.#d.tokens.set(tokens)
        this.#savedTokens = JSON.stringify(tokens)
      }
      await writeAtomic(this.#d.file, JSON.stringify({ machines }), 0o600)
      // Later saves must see the confirmation, including any edits made while this write was in flight.
      if (stop) await stop.commit()
    })
    this.#saving = saved.catch((error: unknown) => {
      this.#d.log(`could not save the machines: ${error instanceof Error ? error.message : String(error)}`)
      if ([...this.#machines.values()].some((machine) => machine.record.pending?.some((p) => p.op === 'cancel')))
        this.#d.warn?.('无法保存待取消的远程任务。请保持应用开启，检查磁盘后重新连接以重试取消')
    })
    return stop ? saved : this.#saving
  }

  #enabled(): void {
    if (!this.#on) throw new KernelError('refused', '远程机器没有打开')
  }

  #get(id: string): Machine {
    this.#enabled()
    const machine = this.#machines.get(id)
    if (!machine) throw new KernelError('not-found', `没有远程机器 ${id}`)
    return machine
  }

  list(): MachineInfo[] {
    this.#enabled()
    return this.#infos()
  }

  /** Machine `id`; refused while machines are off, or when there is none. */
  machine(id: string): Machine {
    return this.#get(id)
  }

  /** Machine `id` while it is connected; undefined otherwise, which this leaves as it is. */
  reachable(id: string): Machine | undefined {
    const machine = this.#on ? this.#machines.get(id) : undefined
    return machine?.connected ? machine : undefined
  }

  /** The importers of the server's worker that this kernel does not run, for a kernel that runs on one (`Machine.importers`). */
  serverImporters(): RemoteImporter[] {
    return this.#d.server ? (this.#machines.get(SERVER_MACHINE)?.importers() ?? []) : []
  }

  /** The machines' downloads, each saying whose; none while machines are off. */
  downloads(): DownloadGroup[] {
    return this.#on ? [...this.#machines.values()].flatMap((machine) => machine.downloads) : []
  }

  /**
   * Makes `call`, a call on download `id`, on the worker of the machine that has that download; false when none has,
   * as for a download of this machine's.
   */
  async forward(
    call: 'pauseDownload' | 'resumeDownload' | 'cancelDownload' | 'cancelSoonDownload' | 'undoCancelSoonDownload' | 'downloadFirst',
    id: string,
  ): Promise<boolean> {
    const machine = this.#on ? [...this.#machines.values()].find((m) => m.downloads.some((d) => d.id === id)) : undefined
    if (!machine) return false
    await machine.downloadCall(call, id)
    return true
  }

  /**
   * Drops the ended uploads to each machine, and the ended downloads of each connected one from its list, as
   * `clearDownloads` does here. One that cannot be reached now keeps its downloads, as one not connected does.
   */
  async clearDownloads(): Promise<void> {
    if (!this.#on) return
    for (const machine of this.#machines.values()) machine.clearUploads()
    // The server's downloads are its owner's to clear.
    if (this.#d.server) return
    const clear = (m: Machine) =>
      m.call('clearDownloads', []).catch((error: unknown) => {
        if (!(error instanceof Unreachable)) throw error
      })
    await Promise.all([...this.#machines.values()].filter((m) => m.connected).map(clear))
  }

  /** The mirror choice here changed: each connected machine's downloads follow it. */
  async mirrorsChanged(): Promise<void> {
    if (this.#on) await Promise.all([...this.#machines.values()].map((machine) => machine.mirrorsChanged()))
  }

  get keyProtection(): KeyProtection {
    return this.#d.keyProtection
  }

  /**
   * Adds a machine and connects to it, under `id` when one was given to it while it was set up. Before the first, every
   * model with one place to run keeps it as chosen: a machine that has the same model would otherwise leave it to the
   * person to pick one. A billed machine whose connecting the spend gate refused is added all the same, not connected.
   */
  async add(machine: NewRecord, id = newMachineId(), approvedConnection?: AbortSignal): Promise<MachineInfo> {
    this.#enabled()
    approvedConnection?.throwIfAborted()
    if (!this.#machines.size) await this.#d.backends.pinPlaces()
    approvedConnection?.throwIfAborted()
    const added = this.#machine({ id, ...machine })
    this.#machines.set(added.id, added)
    await this.#save()
    if (approvedConnection) {
      if (approvedConnection.aborted) {
        this.#machines.delete(id)
        await added.close()
        await this.#save()
        this.#tell()
        approvedConnection.throwIfAborted()
      }
      added.start()
    } else
      await added.connect().catch((error: unknown) => {
        if (!(error instanceof KernelError)) throw error
        this.#d.log(`machine ${id} was added and not connected: ${messageOf(error)}`)
      })
    return added.info()
  }

  /** Charges what the machines owe, for a project just opened: what stood for no project in particular goes to the open one. */
  async settleOwed(): Promise<void> {
    await Promise.all([...this.#machines.values()].map((machine) => machine.settleOwed()))
  }

  /**
   * Removes a machine, ending its runs (`Machine.hide`) and charging what it still owes. A submit with a lost receipt
   * must be reconciled first. The host keys pinned for the machine go with it, as no machine has its id again.
   */
  async remove(id: string): Promise<void> {
    const machine = this.#get(id)
    await machine.hide('远程机器已移除', true)
    await machine.settleOwed()
    this.#machines.delete(id)
    this.#tell()
    await this.#save()
    await rm(this.#d.ssh.home.knownHosts(id), { force: true })
  }

  async rename(id: string, name: string): Promise<void> {
    // Renaming declares the machine's backends again under the new name, which tells pages.
    this.#get(id).rename(name)
    await this.#save()
  }

  /** Connects to machine `id`, once the spend gate let a billed one connect, asking page `client` if it must. */
  connect(id: string, by?: Connecting): Promise<void> {
    return this.#get(id).connect(by)
  }

  async settings(
    id: string,
    changes: { rate?: Cost | null; cap?: MachineCap | null; idleMinutes?: number; idleShutdown?: boolean },
  ): Promise<void> {
    await this.#get(id).settings(changes)
    await this.#save()
  }

  keep(id: string, minutes: number): Promise<void> {
    return this.#get(id).keep(minutes)
  }

  shutdown(id: string): Promise<void> {
    return this.#get(id).shutdown()
  }

  disconnect(id: string): Promise<void> {
    return this.#get(id).stop()
  }

  async confirmStopped(id: string, startedAt: number): Promise<void> {
    const machine = this.#get(id)
    await machine.confirmStopped(startedAt, (commit) =>
      this.#save({ machine, commit }).catch((cause: unknown) => {
        throw new KernelError('unavailable', '未能保存停机确认，重启后可能会重新连接。请检查磁盘空间后重试', { cause })
      }),
    )
  }

  /** Stops every connection as the kernel stops, keeping the runs on them for the next start, and saves. */
  async close(): Promise<void> {
    await Promise.all([...this.#machines.values()].map((machine) => machine.close()))
    await this.#save()
  }
}
