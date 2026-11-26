/** Calls on the backend that makes pictures. */
import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import type { LibraryMethod } from '../api'
import { call, type CallTable } from '../rpc'

const libraryMethod = z.enum(['download', 'cancel', 'remove', 'use', 'refresh'] as const satisfies readonly LibraryMethod[])

export const backendsCalls = {
  useBackend: call('manage', z.string()).returns(),
  /** What is left on the active backend's account; null when it does not tell. */
  balance: call('run').returns<Cost | null>(),
  /** Acts on the active backend's library, e.g. `libraryCall('download', [id])`; see the plugin-api's Library. */
  libraryCall: call('manage', libraryMethod, z.array(z.union([z.string(), z.array(z.string())])).max(1)).returns(),
} satisfies CallTable
