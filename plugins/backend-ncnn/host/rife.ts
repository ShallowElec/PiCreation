import type { GenerateRequest, Made, ModelChoice } from '@picreation/plugin-api'
import { mediaSource, renderFrames } from './frames.ts'
import type { Execution } from './types.ts'

export const rifeChoice: ModelChoice = {
  id: 'rife',
  name: 'RIFE 4.6',
  tiers: ['standard'],
  capabilities: ['video-interpolate'],
  takes: [],
}

const NEED_VIDEO = 'RIFE 补帧需要一个视频'

function taskOf(r: GenerateRequest) {
  if (r.kind !== 'video' || r.task !== 'video-interpolate') return 'RIFE 只能用于视频补帧'
  // A step's plan has only the task, size and duration. The run supplies the file and multiplier together.
  if (!r.media && !r.params) return
  if (r.media?.length !== 1 || !r.media[0]) return NEED_VIDEO
  const multiplier = r.params?.['multiplier']
  if (multiplier !== 2 && multiplier !== 4) return 'RIFE 补帧只支持 2 倍或 4 倍帧率'
  return { input: r.media[0], multiplier }
}

export function rifeProblem(r: GenerateRequest): string | undefined {
  const task = taskOf(r)
  if (typeof task === 'string') return task
}

export async function interpolate(e: Execution): Promise<Made> {
  const task = taskOf(e.request)
  if (!task || typeof task === 'string') throw new Error(task ?? NEED_VIDEO)
  return renderFrames(e, await mediaSource(e, task.input), {
    multiplier: task.multiplier,
    // RIFE v4 samples i * count / target, holding the last frame for its full interval.
    options: (target) => ['-m', 'rife-v4.6', '-n', String(target)],
  })
}
