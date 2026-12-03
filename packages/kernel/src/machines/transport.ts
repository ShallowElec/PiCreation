/**
 * How the kernel reaches a remote machine's worker: a transport opens the way there, such as an SSH tunnel, and says
 * at which address of this machine the worker then answers, and with which token.
 */
import type { TransportConfig } from '../shared/calls/machines'

/** The way's own state, as far as it knows it: a tunnel's process may end, or refuse for good (`failed`). */
type TransportState = { state: 'connecting' | 'connected' | 'lost' } | { state: 'failed'; reason: string }

export interface Transport {
  /** Opens the way to the worker; rejects when it cannot now. */
  connect(): Promise<{ baseUrl: string; token: string }>
  /** Closes the way, as when the machine is disconnected. */
  close(): Promise<void>
  /** Hears the way's state change; the function returned stops it. */
  onState(listener: (state: TransportState) => void): () => void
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

  connect(): Promise<{ baseUrl: string; token: string }> {
    return Promise.resolve({ baseUrl: this.#url, token: this.#token })
  }

  close(): Promise<void> {
    return Promise.resolve()
  }

  onState(): () => void {
    return () => undefined
  }
}

/** The transport `config` describes. */
export function transportOf(config: TransportConfig): Transport {
  return new DirectTransport(config.url, config.token)
}
