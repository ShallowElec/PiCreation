import { z } from 'zod'
import { call, type CallTable } from '../rpc'
import { batchSpecSchema, type BatchDisclosure, type BatchPlan, type BatchStatus } from '../studioBatch'

const id = z.string().min(1).max(256)
export const studioBatchCalls = {
  studioBatchStatus: call('own', id).returns<BatchStatus>({
    plumbing: 'Restores the saved batch and its confirmation on the owner’s page',
  }),
  studioBatchPlan: call('own', id, z.int().nonnegative(), batchSpecSchema).returns<BatchPlan>({
    plumbing: 'Prepares a batch plan for the owner to review',
  }),
  studioBatchDisclosure: call('own', id, id, id).returns<BatchDisclosure[]>({
    plumbing: 'Binds the disclosed providers and inputs to the page that reviewed them',
  }),
  studioBatchRun: call({ scope: 'own', spending: '运行' }, id, id, id).returns<BatchPlan>({
    plumbing: 'Consumes the confirmation held by the page or run_studio_batch',
  }),
  /** False pauses at the interrupted step. True abandons the remaining work, never the finished outputs. */
  studioBatchStop: call('own', id, id, z.boolean()).returns<BatchPlan>({
    plumbing: 'Pauses or abandons the remaining steps of the owner’s batch',
  }),
} satisfies CallTable
