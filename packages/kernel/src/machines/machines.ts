/**
 * The remote machines this kernel runs pictures on, kept in `<data>/machines.json` with this kernel's id as their
 * workers know it. Everything here waits behind the preference `remoteMachines`: while it is off, no machine is
 * connected or offered, and every call about machines is refused.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { Backends } from '../backend'
import { writeAtomic } from '../project'
import type { MachineInfo, NewMachine } from '../shared/calls/machines'
import { KernelError } from '../shared/rpc'
import { Machine, type MachineDeps, type MachineRecord } from './machine'
import { transportOf } from './transport'

/** What `machines.json` holds. The transports' tokens are in it, so only the user may read it. */
interface MachinesFile {
  /** This kernel's id, as each worker knows the client it works for. */
  client: string
  machines: MachineRecord[]
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** A new machine id, `m-` and 10 base32 digits; 256 is a multiple of 32, so each digit is as likely as any. */
const machineId = () => `m-${[...randomBytes(10)].map((byte) => BASE32[byte % 32]).join('')}`

/** Waits longer after each failed try in a row, from a second up to half a minute. */
const backoff = (attempt: number) => Math.min(30_000, 1000 * 2 ** (attempt - 1))

export interface MachinesDeps {
  file: string
  backends: MachineDeps['backends'] & Pick<Backends, 'pinPlaces'>
  held: MachineDeps['held']
  /** This computer's name, which another computer that finds a machine in use reads. */
  name: string
  /** Whether the preference `remoteMachines` is on. */
  enabled(): boolean
  log(message: string): void
  retryMs?: (attempt: number) => number
}

export class Machines {
  readonly #d: MachinesDeps
  #file: MachinesFile | null = null
  readonly #machines = new Map<string, Machine>()
  #on = false
  #saving: Promise<void> = Promise.resolve()

  constructor(deps: MachinesDeps) {
    this.#d = deps
  }

  /** Connects and offers the machines once the preference is turned on, and stops and hides them once it is off. */
  async sync(): Promise<void> {
    const on = this.#d.enabled()
    if (on === this.#on) return
    this.#on = on
    if (!on) {
      await Promise.all([...this.#machines.values()].map((machine) => machine.hide('远程机器已关闭')))
      return
    }
    for (const machine of await this.#load()) machine.start()
  }

  /** The machines, once read from their file, which this kernel's id is made in the first time. */
  async #load(): Promise<Machine[]> {
    if (!this.#file) {
      const read = await readFile(this.#d.file, 'utf8').catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
        throw error
      })
      this.#file = read === null ? { client: randomUUID(), machines: [] } : (JSON.parse(read) as MachinesFile)
      for (const record of this.#file.machines) this.#machines.set(record.id, this.#machine(record))
    }
    return [...this.#machines.values()]
  }

  #machine(record: MachineRecord): Machine {
    return new Machine(record, {
      backends: this.#d.backends,
      held: this.#d.held,
      client: { id: this.#file?.client ?? '', name: this.#d.name },
      transport: transportOf,
      changed: () => void this.#save(),
      log: this.#d.log,
      retryMs: this.#d.retryMs ?? backoff,
    })
  }

  /** Writes the machines as they are now, one write after the other; one that fails is logged, the next tries again. */
  #save(): Promise<void> {
    this.#saving = this.#saving.then(async () => {
      if (!this.#file) return
      const file: MachinesFile = { client: this.#file.client, machines: [...this.#machines.values()].map((m) => m.record) }
      await writeAtomic(this.#d.file, JSON.stringify(file), 0o600).catch((error: unknown) =>
        this.#d.log(`could not save the machines: ${error instanceof Error ? error.message : String(error)}`),
      )
    })
    return this.#saving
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
    return [...this.#machines.values()].map((machine) => machine.info())
  }

  /**
   * Adds a machine and connects to it. Before the first, every model with one place to run keeps it as chosen: a
   * machine that has the same model would otherwise leave it to the person to pick one.
   */
  async add(machine: NewMachine): Promise<MachineInfo> {
    this.#enabled()
    if (!this.#machines.size) await this.#d.backends.pinPlaces()
    const added = this.#machine({ id: machineId(), ...machine })
    this.#machines.set(added.id, added)
    await this.#save()
    added.start()
    return added.info()
  }

  /** Removes a machine, ending the runs on it (`Machine.hide`); what it could not tell the worker is dropped with it. */
  async remove(id: string): Promise<void> {
    const machine = this.#get(id)
    await machine.hide('远程机器已移除', true)
    this.#machines.delete(id)
    await this.#save()
  }

  async rename(id: string, name: string): Promise<void> {
    this.#get(id).rename(name)
    await this.#save()
  }

  connect(id: string, takeOver = false): void {
    this.#get(id).start(takeOver)
  }

  disconnect(id: string): Promise<void> {
    return this.#get(id).stop()
  }

  /** Stops every connection as the kernel stops, keeping the runs on them for the next start, and saves. */
  async close(): Promise<void> {
    await Promise.all([...this.#machines.values()].map((machine) => machine.close()))
    await this.#save()
  }
}
