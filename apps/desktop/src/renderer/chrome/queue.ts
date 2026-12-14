/** What the queue's button and panel say about the runs in it. */
import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo, RunState } from '@picreation/kernel/shared/api'
import type { MachineInfo } from '@picreation/kernel/shared/calls/machines'
import { money, readImage, sumCosts } from '@picreation/kernel/shared/image'
import { runsFree } from '../canvas/RecipeBar'
import { OWN_MACHINE } from '../labels'

/**
 * What the queue holds, counted by runs, as its panel lists them: a run of several pictures is one, and one waiting is
 * not one being made.
 */
export const queueText = (running: number, queued: number): string =>
  [running && `${running} 项生成中`, queued && `${queued} 项排队中`].filter(Boolean).join('，')

/**
 * What the runs still to end of `runs` will cost: the sum of those priced, and 未标价 for any that is not and is not known
 * to be free, as one on a platform that names no price or on a machine paid for by the time; 免费 only when every one
 * is known to be, and 无 with none.
 */
export function comingText(runs: readonly RunState[], nodes: ProjectDocument['nodes'], backend: BackendInfo): string {
  const going = runs.filter((r) => r.state !== 'failed')
  if (!going.length) return '无'
  const costs = sumCosts(going.flatMap((r) => (r.cost ? [r.cost] : [])))
  const unpriced = going.some((r) => !r.cost && !runsFree(backend, [readImage(nodes[r.node])?.recipe?.model ?? '']))
  return [costs.length && `约 ${costs.map(money).join(' + ')}`, unpriced && '未标价'].filter(Boolean).join(' + ') || '免费'
}

/**
 * Where run `r` waits its turn (`RunState.lane`), as 运行于 names the place: the GPU of the machine the page is of, the
 * server's on a `server` page (`OWN_MACHINE`), the remote machine by its name among `machines`, or the platform; each
 * place has a queue of its own. Undefined for a run that waits nowhere, as one that failed.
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
  if (id.startsWith('machine:')) return machines?.find((m) => `machine:${m.id}` === id)?.name ?? '远程机器'
  return info.backends.find((b) => b.cloud && `cloud:${b.plugin}` === id)?.name ?? '云端平台'
}
