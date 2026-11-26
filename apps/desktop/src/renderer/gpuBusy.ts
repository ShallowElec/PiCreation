import type { ProjectDocument } from '@picreation/core'
import type { RunState } from '@picreation/kernel/shared/api'
import { readImage } from '@picreation/kernel/shared/image'

/**
 * Whether a picture is being made on this machine's GPU: a run is going (not just queued) with a model from a backend
 * that is not a cloud one. The canvas then keeps its decoration still, since every frame it draws takes GPU time from
 * the run. A model no backend offers any more is not counted: nothing local can be running it.
 */
export function isLocalGpuBusy(
  runs: Iterable<RunState>,
  nodes: ProjectDocument['nodes'],
  info: { models: readonly { id: string; backend: string }[]; backends: readonly { id: string; cloud?: boolean }[] },
): boolean {
  for (const run of runs) {
    if (run.state !== 'running') continue
    const model = readImage(nodes[run.node])?.recipe?.model
    const backend = info.models.find((m) => m.id === model)?.backend
    if (info.backends.some((b) => b.id === backend && !b.cloud)) return true
  }
  return false
}
