import type { Creation } from '../shared/filmCreation'
import { KernelError } from '../shared/rpc'
import { playedCut, type PlayedClip } from '../shared/timeline'
import type { FinishInput } from './finish'
import { analysisRuntime, sample, sampleGrid, view } from './visualAnalysis'

/** Compare structure and colour at corresponding points of the two framed pictures, not their letterbox bars. */
function signature(input: FinishInput, clip: PlayedClip, frame: number, aspect: number, pixels: Uint8Array) {
  const map = view(input.cut, clip, aspect, frame)
  const { width, height } = sampleGrid
  const values = new Uint8Array(24 * 16 * 3)
  let i = 0
  for (let row = 0; row < 16; row++)
    for (let column = 0; column < 24; column++) {
      const x = (column + 0.5) / 24,
        y = (row + 0.5) / 16
      const u = Math.floor(map.u(x, y) * width),
        v = Math.floor(map.v(x, y) * height)
      if (u < 0 || u >= width || v < 0 || v >= height) {
        i += 3
        continue
      }
      const offset = (v * width + u) * 4
      for (let channel = 0; channel < 3; channel++) values[i++] = pixels[offset + channel]!
    }
  return values
}

/** Slip only the incoming take. The cut point, duration, shot connections and every later edit stay in place. */
export async function matchCut(input: FinishInput, id: string): Promise<Creation> {
  const { cut } = input
  const { clips } = playedCut(cut)
  const index = clips.findIndex((clip) => clip.id === id)
  const clip = clips[index],
    previous = clips[index - 1]
  if (!previous?.source || !clip || clip.source?.kind !== 'video') throw new KernelError('invalid', '请在前一个画面之后选择一段主轨视频')
  if (clip.protected || cut.locked.includes('picture')) throw new KernelError('refused', '请先解锁画面或解除镜头保护')
  if (clip.retime?.reverse || clip.retime?.freeze || clip.retime?.curve)
    throw new KernelError('invalid', '请在匹配切换后再设置倒放、定格或变速曲线')
  const radius = Math.floor(cut.fps / 2)
  const start = Math.max(0, clip.inFrame - radius)
  const latest =
    clip.source.duration === undefined ? clip.inFrame : Math.floor(clip.source.duration * cut.fps - clip.frames * clip.speed + 1e-6)
  const end = Math.min(clip.inFrame + radius, latest)
  if (end < start) throw new KernelError('invalid', '入镜视频没有足够的素材余量，请先修剪')
  const notices: string[] = []
  const last = previous.frames - 1
  const local = { ...input, runtime: async () => analysisRuntime(await input.runtime()) }
  const out = await sample(local, previous, [last], notices)
  if (!out) return { notices, points: [] }
  const target = signature(input, previous, last, out.aspect, out.frames[0]!.pixels)
  const frames = end - start + 1
  const incoming = await sample(
    local,
    { ...clip, inFrame: start, speed: 1, frames },
    Array.from({ length: frames }, (_, i) => i),
    notices,
  )
  if (!incoming) return { notices, points: [] }
  let selected = clip.inFrame,
    score = Infinity
  for (const { frame, pixels } of incoming.frames) {
    const at = start + frame
    const candidate = signature(input, clip, 0, incoming.aspect, pixels)
    let error = 0
    for (let i = 0; i < target.length; i++) error += Math.abs(target[i]! - candidate[i]!)
    if (error < score || (error === score && Math.abs(at - clip.inFrame) < Math.abs(selected - clip.inFrame))) {
      score = error
      selected = at
    }
  }
  const shift = selected - clip.inFrame
  const label = `${clip.name} · ${shift ? `入点${shift > 0 ? '后移' : '前移'} ${Math.abs(shift)} 帧` : '保留入点'}`
  notices.push(`比较了 ${frames} 个候选帧的原片构图和颜色。剪辑点和时长不变，原声随画面移动；请复核对白同步。`)
  return {
    cut: {
      ...cut,
      clips: cut.clips.map((item) => (item.id === id ? { ...item, inFrame: selected, transition: 'match', transitionFrames: 0 } : item)),
    },
    notices,
    points: [{ frame: clip.start, item: id, label }],
  }
}
