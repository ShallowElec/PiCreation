/** A personal Colab runtime is allocated only after confirming one immutable task. */
import { z } from 'zod'
import { ASSET_ID } from '../image'
import { call, nodeId, type CallTable } from '../rpc'

/** A GPU a task holds, whether or not it got as far as generating. */
export interface ColabHeld {
  /** The task, as `ColabStatus.pending` names it. */
  id: string
  /** When the task asked for it, in epoch milliseconds; not told of one an earlier run of the app left held. */
  since?: number
  /** It is being given back. */
  releasing?: true
}

export interface ColabStatus {
  available: boolean
  added: boolean
  name: string
  cli: 'ready' | 'missing' | 'unsupported' | 'login' | 'unknown'
  version?: string
  message?: string
  /** Unconfirmed releases, identified by local task IDs, never Google credentials. */
  pending: string[]
  /** The next task waits for one of `pending`; one whose record is damaged holds up none. */
  blocked?: true
  held: ColabHeld[]
  busy: boolean
}

export interface ColabPreview {
  id: string
  node: string
  asset: string
  prompt: string
  seed: number
}

export const colabCalls = {
  colabStatus: call('admin', z.boolean()).returns<ColabStatus>(),
  colabConfigure: call('admin', z.string().trim().min(1).max(80).nullable()).returns<ColabStatus>(),
  colabPreview: call('admin', nodeId, z.string().regex(ASSET_ID)).returns<ColabPreview>(),
  colabGenerate: call('admin', z.uuid()).returns(),
  colabRelease: call('admin', z.string().min(1).max(128)).returns<ColabStatus>(),
} satisfies CallTable
