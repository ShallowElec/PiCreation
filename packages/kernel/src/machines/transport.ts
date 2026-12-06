/**
 * How the kernel reaches a remote machine's worker: a transport opens the way there, such as an SSH tunnel, and says
 * at which address of this machine the worker then answers, and with which token.
 */
import type { TransportConfig } from '../shared/calls/machines'
import type { Bundle } from './bundle'
import type { MachineRecord } from './machine'
import type { SshHome } from './ssh'
import { gatewayFile, SshTransport } from './sshTransport'

/** The way's own state, as far as it knows it: a tunnel's process may end, or refuse for good (`failed`). */
type TransportState = { state: 'connecting' | 'connected' | 'lost' } | { state: 'failed'; reason: string }

export interface Connected {
  baseUrl: string
  token: string
  managed?: boolean
}

export interface Transport {
  /**
   * Opens the way to the worker; rejects when it cannot now. `managed`: a server's gateway runs the worker and alone
   * sets when it shuts the machine down, as its owner's cost cap and idle rule there say.
   */
  connect(): Promise<Connected>
  /** Closes the way, as when the machine is disconnected. */
  close(): Promise<void>
  /** Hears the way's state change; the function returned stops it. */
  onState(listener: (state: TransportState) => void): () => void
  /** How the worker is brought to this app's version, for a transport that installed it; none for one that did not. */
  updates?: WorkerUpdates
}

/**
 * Bringing the worker a transport installed to this app's bundle. One data folder holds one worker, so the new one
 * starts in the old one's place on the same folder, keeping its library, store, models and journal; the machine
 * decides when (`Machine`), as the old one has to finish its jobs first.
 */
export interface WorkerUpdates {
  /** Whether the worker running there, as the last connect found it, runs another bundle than this app's. */
  stale(): Promise<boolean>
  /** Puts this app's bundle on the machine, unless it is there. */
  upload(): Promise<void>
  /**
   * Stops the worker and starts this app's bundle in its place, then removes the bundles no worker runs; answers the
   * transport as it now is, which the machine's record keeps. The worker is then reached by connecting again.
   */
  replace(): Promise<TransportConfig>
}

/**
 * A worker that answers at `url` already: on this machine, on a network, or at the local end of a tunnel the person
 * keeps open. There is no way of its own to watch, so it tells no state; the worker's answers tell whether it is there.
 */
class DirectTransport implements Transport {
  readonly #url: string
  readonly #token: string

  constructor(url: string, token: string) {
    this.#url = url.replace(/\/+$/, '')
    this.#token = token
  }

  connect(): Promise<Connected> {
    return Promise.resolve({ baseUrl: this.#url, token: this.#token })
  }

  close(): Promise<void> {
    return Promise.resolve()
  }

  onState(): () => void {
    return () => undefined
  }
}

/** What an SSH machine's transport needs of the kernel. */
export interface SshDeps {
  home: SshHome
  /** What the worker is started with besides its folders, such as `--fake-backend` in tests. */
  workerArgs: readonly string[]
  /** This app's worker bundle, which workers are updated to; without it, as a kernel not started from its build, none is. */
  bundle?: () => Promise<Bundle>
}

/** The transport machine `record` is reached through, as its record says now. */
export function transportOf(record: MachineRecord, ssh: SshDeps): Transport {
  const config = record.transport
  if (config.kind === 'direct') return new DirectTransport(config.url, config.token)
  return new SshTransport(config, {
    connection: () => ssh.home.connection(record.id, config),
    workerArgs: ssh.workerArgs,
    gateway: gatewayFile(record),
    ...(ssh.bundle ? { bundle: ssh.bundle } : {}),
  })
}
