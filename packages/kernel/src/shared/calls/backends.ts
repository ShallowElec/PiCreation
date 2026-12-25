/** Calls on the backends that make pictures. */
import { z } from 'zod'
import type { KeyCheck, LibraryMethod } from '../api'
import { updatePolicySchema } from '../prefs'
import { call, type CallTable } from '../rpc'

const libraryMethod = z.enum(['download', 'cancel', 'remove', 'use', 'refresh'] as const satisfies readonly LibraryMethod[])

export const backendsCalls = {
  /** Asks backend `id`'s platform whether it takes the saved key, and what is left on the account when it tells. */
  checkKey: call({ scope: 'own', worker: 'machine', forward: 'personal' }, z.string()).returns<KeyCheck>(),
  /** How backend `id` takes newer engine builds; see UpdatePolicy. */
  setEngineUpdate: call({ scope: 'admin', worker: 'machine', forward: { backend: 0 } }, z.string(), updatePolicySchema).returns(),
  /** Runs a model on a backend that offers it from now on: `runOn(model, backend)`, kept in the preferences. */
  runOn: call({ scope: 'run', worker: 'machine', forward: 'personal' }, z.string().min(1), z.string().min(1)).returns(),
  /**
   * Acts on a backend's library, e.g. `libraryCall('download', [id], 'comfyui')`; see the plugin-api's Library. `admin`;
   * on a kernel that runs on a server's worker, `own` may download one of its engines' models too, which is the
   * person's request for the owner to approve (`serverLibrary`); elsewhere the handler requires `admin`.
   */
  libraryCall: call(
    { scope: ['admin', 'own'], worker: 'machine', forward: { backend: 2 } },
    libraryMethod,
    z.array(z.union([z.string(), z.array(z.string())])).max(1),
    z.string().min(1),
  ).returns(),
} satisfies CallTable
