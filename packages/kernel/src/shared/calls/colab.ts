/** A personal Colab runtime is allocated only after confirming one immutable task. */
import { z } from 'zod'
import { ASSET_ID } from '../image'
import { call, nodeId, type CallTable } from '../rpc'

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
