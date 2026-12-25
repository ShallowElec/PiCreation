/**
 * The server's worker as its owner's page reaches it: through the project's kernel, which makes the call as the
 * worker's admin (`serverWorker`), so the page needs no token of the worker's.
 */
import type { SERVER_WORKER_CALLS } from '@picreation/kernel/shared/calls/machines'
import type { workerCalls } from '@picreation/kernel/shared/calls/worker'
import type { ArgsIn, ResultOf } from '@picreation/kernel/shared/rpc'
import { api } from '../../bridge'

type Call = (typeof SERVER_WORKER_CALLS)[number]

/** The requested row can arrive after the page, when the worker answers. Never press a control in it. */
export const pointedRow = {
  'data-found': true,
  'aria-current': true,
  ref: (row: HTMLLIElement | null) => {
    row?.scrollIntoView({ block: 'nearest' })
  },
} as const

/**
 * Makes the worker's call `name` with `args`, typed as the worker declares it. Its arguments are JSON, as they go on
 * to the worker as they came, which checks them.
 */
export const onWorker = <K extends Call>(name: K, ...args: ArgsIn<(typeof workerCalls)[K]>) =>
  api.serverWorker(name, args as Parameters<typeof api.serverWorker>[1]) as Promise<ResultOf<(typeof workerCalls)[K]>>
