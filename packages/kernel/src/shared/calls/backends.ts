/** Calls on the backends that make pictures. */
import { z } from 'zod'
import type { KeyCheck, LibraryMethod } from '../api'
import { updatePolicySchema } from '../prefs'
import { call, type CallTable } from '../rpc'

const libraryMethod = z.enum(['download', 'cancel', 'remove', 'use', 'refresh'] as const satisfies readonly LibraryMethod[])

export const backendsCalls = {
  /** Asks backend `id`'s platform whether it takes the saved key, and what is left on the account when it tells. */
  checkKey: call('manage', z.string()).returns<KeyCheck>(),
  /** How backend `id` takes newer engine builds; see UpdatePolicy. */
  setEngineUpdate: call('manage', z.string(), updatePolicySchema).returns(),
  /** Runs a model on a backend that offers it from now on: `runOn(model, backend)`, kept in the preferences. */
  runOn: call('run', z.string().min(1), z.string().min(1)).returns(),
  /**
   * Acts on a backend's library, the home one's when none is named, e.g. `libraryCall('download', [id], 'comfyui')`; see
   * the plugin-api's Library.
   */
  libraryCall: call(
    'manage',
    libraryMethod,
    z.array(z.union([z.string(), z.array(z.string())])).max(1),
    z.string().min(1).optional(),
  ).returns(),
} satisfies CallTable
