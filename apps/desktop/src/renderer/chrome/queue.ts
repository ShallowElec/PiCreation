/** What the queue's button and panel say about the runs in it. */
import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo, RunState } from '@picreation/kernel/shared/api'
import { onColab } from '@picreation/kernel/shared/calls/colab'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { money, readImage, sumCosts } from '@picreation/kernel/shared/image'
import { runsFree } from '../canvas/RecipeBar'
import { OWN_MACHINE } from '../labels'
import type { State } from '../store'

/**
 * What the queue holds, counted by runs, as its panel lists them: a run of several pictures is one, one waiting is not
 * one being made, and one held after a restart (`RunState.paused`) waits for the person, not for its turn.
 */
export const queueText = (running: number, queued: number, paused = 0): string =>
  [running && `${running} 项生成中`, queued && `${queued} 项排队中`, paused && `${paused} 项已暂停`].filter(Boolean).join('，')

/** Whether `run` was held after a restart, to go only once the person lets it (`RunState.paused`). */
export const isPaused = (run: RunState): boolean => run.state === 'queued' && !!run.paused

/**
 * Whether the page `s` may let `run` go, which was held after a restart (`isPaused`): on a server, only the person's
 * own, as it spends its starter's money.
 */
export const mayContinue = (s: Pick<State, 'doc' | 'server' | 'principal'>, run: RunState): boolean =>
  isPaused(run) && (s.server === undefined || readImage(s.doc.nodes[run.node])?.startedBy?.account === s.principal.account)

/**
 * What the runs still to end of `runs` will cost: the sum of those priced, and 价格未知 for any that is not and is not known
 * to be free, as one on a platform that names no price or on a machine paid for by the time; 免费 only when every one
 * is known to be, and 无 with none.
 */
export function comingText(runs: readonly RunState[], nodes: ProjectDocument['nodes'], backend: BackendInfo): string {
  // A held run spends nothing until the person lets it go.
  const going = runs.filter((r) => r.state !== 'failed').filter((r) => !isPaused(r))
  if (!going.length) return '无'
  const costs = sumCosts(going.flatMap((r) => (r.cost ? [r.cost] : [])))
  const unpriced = going.some((r) => !r.cost && !runsFree(backend, [readImage(nodes[r.node])?.recipe?.model ?? '']))
  return [costs.length && `约 ${costs.map(money).join(' + ')}`, unpriced && '价格未知'].filter(Boolean).join(' + ') || '免费'
}

/**
 * Where run `r` waits its turn (`RunState.lane`), as 运行于 names the place: the GPU of the machine the page is of, the
 * server's on a `server` page (`OWN_MACHINE`), Google Colab, the remote machine by its name among `machines`, or the
 * platform; each place has a queue of its own. Undefined for a run that waits nowhere, as one that failed.
 */
export function laneName(
  r: RunState,
  info: Pick<BackendInfo, 'backends'>,
  machines: readonly MachineInfo[] | undefined,
  server: boolean,
): string | undefined {
  if (r.state === 'failed') return undefined
  const id = r.lane?.id
  if (id === undefined) return OWN_MACHINE[server ? 'server' : 'here'].gpu
  if (onColab(r)) return 'Google Colab'
  if (id.startsWith('machine:')) return machines?.find((m) => `machine:${m.id}` === id)?.name ?? '远程机器'
  return info.backends.find((b) => b.cloud && `cloud:${b.plugin}` === id)?.name ?? '云端平台'
}
