/** Calls only a worker (`picreation-kernel --worker`) answers, for the kernel that runs pictures on it, its client. */
import type { GpuDevice } from '@picreation/plugin-api'
import { z } from 'zod'
import { call, type CallTable } from '../rpc'

/** What `workerHello` answers: enough for a client to decide whether it can use the worker. */
export interface WorkerHello {
  /** The worker's `WORKER_PROTOCOL`; a client refuses one it does not speak. */
  protocol: number
  version: string
  gpus: GpuDevice[]
  /** Bytes free on the disk of the worker's data folder, where models, inputs and outputs go. */
  free: number
}

export const workerCalls = {
  workerHello: call('manage').returns<WorkerHello>(),
  /** Those of the SHA-256s given that the worker's file store holds, so the client sends only the others. */
  storeHas: call('manage', z.array(z.string()).max(10_000)).returns<string[]>(),
} satisfies CallTable
