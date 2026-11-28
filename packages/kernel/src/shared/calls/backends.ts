/** Calls on the backends that make pictures. */
import { z } from 'zod'
import type { KeyCheck, LibraryMethod } from '../api'
import { updatePolicySchema } from '../prefs'
import { call, type CallTable } from '../rpc'

const libraryMethod = z.enum(['download', 'cancel', 'remove', 'use', 'refresh'] as const satisfies readonly LibraryMethod[])

export const backendsCalls = {
  useBackend: call('manage', z.string()).returns(),
  /** Asks backend `id`'s platform whether it takes the saved key, and what is left on the account when it tells. */
  checkKey: call('manage', z.string()).returns<KeyCheck>(),
  /** How backend `id` takes newer engine builds; see UpdatePolicy. */
  setEngineUpdate: call('manage', z.string(), updatePolicySchema).returns(),
  /**
   * Acts on a backend's library, e.g. `libraryCall('download', [id], 'comfyui')`; the active backend's when none is
   * named. See the plugin-api's Library.
   */
  libraryCall: call('manage', libraryMethod, z.array(z.union([z.string(), z.array(z.string())])).max(1), z.string().optional()).returns(),
} satisfies CallTable
