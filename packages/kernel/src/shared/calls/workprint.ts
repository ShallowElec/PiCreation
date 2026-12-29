import { z } from 'zod'
import { absolutePath, call, type CallTable } from '../rpc'
import { cacheActionSchema, handoffOptionsSchema, type CacheStatus, type HandoffReport, type HandoffResult } from '../workprint'
import { saved } from './film'

const job = z.string().min(1).max(128)
const revision = saved.extend({ rev: z.int().nonnegative() })
const delivery = revision.extend({ options: handoffOptionsSchema })
export const workprintCalls = {
  filmCache: call('own', revision.extend({ action: cacheActionSchema }), job).returns<CacheStatus>({
    plumbing: 'Manages disposable workprints for the preview monitor or cache_cut',
  }),
  checkHandoff: call('own', delivery).returns<HandoffReport>({
    plumbing: 'Checks the materials needed for the requested handoff',
  }),
  handoffFilm: call('own', delivery.extend({ folder: absolutePath('保存位置').optional() }), job).returns<HandoffResult>({
    plumbing: 'Writes a handoff or returns a private download to the page, never to an agent',
  }),
} satisfies CallTable
