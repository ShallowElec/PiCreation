/**
 * What every SSH machine of this kernel shares: the app's key, held by the kernel's agent, and the askpass helper, both
 * on a private folder made the first time a machine needs them, and each machine's pinned host keys under
 * `<data>/ssh/known_hosts/<machine>`. `src/ssh/` is the mechanism; this is the one place the kernel keeps it running.
 */
import { hostname } from 'node:os'
import { join } from 'node:path'
import { startAgent, type Agent } from '../ssh/agent'
import { startAskpass, type Ask, type Askpass } from '../ssh/askpass'
import type { Connection } from '../ssh/command'
import { privateFolder, type PrivateFolder } from '../ssh/folder'
import { appKey, authorizedKey, type KeyVault, type SshKey } from '../ssh/keys'
import { endLeftovers, keep } from '../ssh/leftovers'
import type { SshTarget } from '../shared/calls/machines'

interface Running {
  folder: PrivateFolder
  agent: Agent
  askpass: Askpass
  key: SshKey
}

/** Answers no question: a machine of the kernel's logs in with the app's key, and asks the person nothing. */
const refuse: Ask = () => Promise.resolve(null)

export class SshHome {
  readonly #dir: string
  readonly #vault: KeyVault
  readonly #log: (message: string) => void
  /** Settles once the ssh processes a kernel before this one left are ended, before any of this one's starts. */
  readonly #cleared: Promise<void>
  #running: Promise<Running> | null = null

  /** `dir` is `<data>/ssh`, this kernel's alone; `vault` the part of the kernel's vault the app's key is kept in. */
  constructor(dir: string, vault: KeyVault, log: (message: string) => void) {
    this.#dir = dir
    this.#vault = vault
    this.#log = log
    this.#cleared = endLeftovers(join(dir, 'forwards'), log).catch((error: unknown) =>
      log(`could not end what ssh was left: ${String(error)}`),
    )
  }

  /** The agent and the helper, started once; one that failed to start is tried again the next time. */
  #started(): Promise<Running> {
    this.#running ??= (async () => {
      await this.#cleared
      const key = await appKey(this.#vault, `PiCreation@${hostname()}`)
      const folder = await privateFolder()
      try {
        const agent = await startAgent(folder.endpoint('agent'), [key])
        try {
          return { folder, agent, askpass: await startAskpass(folder, this.#dir), key }
        } catch (error) {
          await agent.close()
          throw error
        }
      } catch (error) {
        await folder.remove()
        throw error
      }
    })()
    this.#running.catch(() => (this.#running = null))
    return this.#running
  }

  /** A path for a socket named `name` in the private folder, where no other user may connect. */
  async socket(name: string): Promise<string> {
    return join((await this.#started()).folder.dir, name)
  }

  /** The app's key as a line of a server's `~/.ssh/authorized_keys`. */
  async authorizedKey(): Promise<string> {
    return authorizedKey((await this.#started()).key)
  }

  /** The known_hosts file machine `machine`'s keys are pinned in. */
  knownHosts(machine: string): string {
    return join(this.#dir, 'known_hosts', machine)
  }

  /**
   * How ssh reaches `target` as machine `machine`: with the app's key, or also with `password`, which answers one
   * password prompt and nothing else.
   */
  async connection(machine: string, target: SshTarget, password?: string): Promise<Connection> {
    const { agent, askpass } = await this.#started()
    let answered = false
    const once: Ask = (prompt) => {
      if (answered || !/password|密码/i.test(prompt)) return Promise.resolve(null)
      answered = true
      return Promise.resolve(password ?? null)
    }
    return {
      target: { host: target.host, port: target.port, user: target.user, alias: machine, knownHosts: this.knownHosts(machine) },
      agent: agent.endpoint,
      askpass,
      started: (child) => keep(join(this.#dir, 'forwards'), child, this.#log),
      ...(password === undefined ? { ask: refuse } : { ask: once, password: true }),
    }
  }

  /** Stops the agent and the helper's socket and removes their folder, as the kernel stops. */
  async close(): Promise<void> {
    const running = this.#running
    this.#running = null
    const started = await running?.catch(() => null)
    if (!started) return
    await started.askpass.close()
    await started.agent.close()
    await started.folder.remove()
  }
}
