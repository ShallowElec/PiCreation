import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { equal } from '@picreation/core'
import { loadSharp } from '../loadSharp'
import { editCut } from '../shared/editCut'
import { workingPictureProblem } from '../shared/enhance'
import { because } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { playedCut, trimsOf, type Cut, type FilmClip, type FilmSource, type PlayedClip } from '../shared/timeline'
import { inputOf, reverseFrames, videoFrames } from './composite'
import type { ProductionInput } from './productionInput'
import { diskFull, probe } from './render'
import { analysisRuntime } from './visualAnalysis'
import { soundFile } from './workingSound'

/** The bundled LGPL build has VP9, but not necessarily x264. VP9 also keeps odd native dimensions. */
export function videoEncoding(alpha: boolean, lossless = false): string[] {
  return [
    '-map_metadata',
    '-1',
    '-map_chapters',
    '-1',
    '-threads:v',
    '2',
    '-c:v',
    'libvpx-vp9',
    '-pix_fmt',
    alpha ? 'yuva420p' : 'yuv420p',
    '-b:v',
    '0',
    ...(lossless ? ['-lossless', '1'] : ['-crf', '19']),
    '-deadline',
    'realtime',
    '-cpu-used',
    '5',
    '-row-mt',
    '1',
    '-auto-alt-ref',
    '0',
    '-c:a',
    alpha ? 'libopus' : 'aac',
    '-b:a',
    '192k',
    ...(alpha ? [] : ['-movflags', '+faststart']),
  ]
}

/** Only trusted working files, or use analysisRuntime for the first input when opening a project asset. */
export async function videoRun(input: ProductionInput, args: string[], message: string, progress?: (frame: number) => void): Promise<void> {
  const { signal } = input
  signal.throwIfAborted()
  const runtime = await input.runtime()
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal,
    cwd: input.dir,
    args: [
      '-hide_banner',
      '-nostdin',
      '-y',
      '-v',
      'error',
      '-xerror',
      '-filter_threads',
      '1',
      '-filter_complex_threads',
      '1',
      ...(progress ? ['-progress', 'pipe:1'] : []),
      ...args,
    ],
    onLine(stream, line) {
      if (progress && stream === 'stdout' && line.startsWith('frame=')) progress(Number(line.slice(6)))
    },
  })
  signal.throwIfAborted()
  if (result.code === 0) return
  if (result.tail.some((line) => /no space left/i.test(line))) throw diskFull()
  throw new KernelError('unavailable', message, { cause: result.tail.at(-1) })
}

function selected(cut: Cut, id: string): PlayedClip {
  const playing = playedCut(cut)
  const clip = playing.clips.find((c) => c.id === id) ?? playing.overlays?.find((c) => c.id === id)
  if (!clip?.source || clip.source.kind === 'audio') throw new KernelError('invalid', '请选择正在使用的画面片段')
  const problem = workingPictureProblem(cut, clip)
  if (problem) throw new KernelError('refused', problem)
  return clip
}

const opaque = ['-c:v', 'ffv1', '-pix_fmt', 'yuv420p']
const transparent = ['-c:v', 'ffv1', '-pix_fmt', 'bgra']
const failure = '无法准备画面，请检查素材和 FFmpeg 的视频解码、VP9 编码支持'

/** Keep reverse filters bounded exactly as in the full render. The manifest contains only our own relative names. */
async function pictureInput(input: ProductionInput, clip: PlayedClip, path: string, pictureEnd: number, alpha: boolean, dir: string) {
  const { cut } = input
  const window = (from: number, frames: number) => {
    const read = { clip, path, from, frames, pictureEnd, alpha }
    return { args: inputOf(read, cut), filter: videoFrames(read, cut.fps).join(',') }
  }
  const step = clip.retime?.reverse ? reverseFrames(clip) : clip.frames
  if (step >= clip.frames) return { job: input, ...window(0, clip.frames) }
  const parts: string[] = []
  for (let from = 0; from < clip.frames; from += step) {
    const { args, filter } = window(from, Math.min(step, clip.frames - from))
    const name = `part-${parts.length}.mkv`
    await videoRun(
      input,
      [...args, '-map', '0:v:0', '-vf', filter, '-threads', '1', ...(alpha ? transparent : opaque), join(dir, name)],
      failure,
    )
    parts.push(`file ${name}\n`)
  }
  const list = join(dir, 'parts.txt')
  await writeFile(list, parts.join(''), { signal: input.signal })
  return { args: ['-f', 'concat', '-safe', '1', '-i', list], filter: `settb=1/${cut.fps},setpts=N` }
}

/** Prepare only the timeline source clock. Grading, framing, automation and mix effects stay editable, never baked twice. */
export async function clipFile(input: ProductionInput, id: string) {
  const { signal, cut } = input
  signal.throwIfAborted()
  const clip = selected(cut, id)
  const source = clip.source!
  const path = await input.resolve(source.asset)
  signal.throwIfAborted()
  if (!path) throw new KernelError('not-found', '找不到画面素材，请重新关联')
  const dir = await mkdtemp(join(input.dir, 'picture-'))
  const maxPixels = 7680 * 4320
  let width: number, height: number, alpha: boolean, wav: string | undefined
  let picture: { args: string[]; filter: string; job?: ProductionInput }
  if (source.kind === 'image') {
    const still = join(dir, 'still.png')
    const image = (await loadSharp())(path, { limitInputPixels: maxPixels }).autoOrient()
    const metadata = await image.metadata()
    alpha = metadata.hasAlpha
    await input.room(metadata.width * metadata.height * 4)
    const written = await image.png().toFile(still)
    width = written.width
    height = written.height
    picture = { args: ['-framerate', String(cut.fps), '-i', still], filter: `tpad=stop_mode=clone:stop=${clip.frames - 1}` }
  } else {
    const runtime = analysisRuntime(await input.runtime())
    const file = await probe(runtime, path, signal)
    signal.throwIfAborted()
    if (!file?.width || !file.height || clip.inFrame / cut.fps >= file.duration) throw new KernelError('invalid', '无法读取所选的视频区间')
    const turned = Math.abs((file.rotation ?? 0) % 180) === 90
    width = turned ? file.height : file.width
    height = turned ? file.width : file.height
    if (width * height > maxPixels || Math.max(width, height) > 16384) throw new KernelError('invalid', '请先将原视频缩小到 8K 以内')
    alpha = file.alpha
    if (file.audio && !clip.retime?.freeze) wav = (await soundFile(input, id)).path
    if (clip.retime?.reverse) await input.room(width * height * clip.frames * (alpha ? 4 : 2))
    const sized = { ...clip, source: { ...source, width, height } }
    picture = await pictureInput({ ...input, runtime: async () => runtime }, sized, path, file.pictureEnd, alpha, dir)
  }
  await input.room(width * height * clip.frames * (alpha ? 4 : 2))
  const result = join(dir, alpha ? 'source.mkv' : 'source.mp4')
  const audio = wav ? ['-i', wav, '-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0:v:0']
  const encoding = alpha ? [...transparent, '-threads', '2', '-c:a', 'pcm_f32le'] : videoEncoding(false, true)
  await videoRun(
    picture.job ?? input,
    [...picture.args, ...audio, '-vf', picture.filter, '-r', String(cut.fps), ...encoding, result],
    failure,
  )
  return { clip, path: result, width, height, alpha, audio: !!wav, wav }
}

/** Keep authored channels from the actual item, not its muted PlayedClip when the sound is detached. */
function withVideo(cut: Cut, id: string, source: FilmSource, slow: number): Cut {
  const apply = <T extends FilmClip>(item: T): T => {
    if (item.id !== id) return item
    const next = { ...item, source, inFrame: 0, speed: 1 }
    delete next.follows
    delete next.retime
    if (item.shotId) {
      const trims = trimsOf(item, cut.fps)
      if (trims) next.trims = trims
    }
    return next
  }
  const replace = (before: Cut): Cut => ({
    ...before,
    clips: before.clips.map(apply),
    ...(before.overlays && { overlays: before.overlays.map(apply) }),
  })
  const normalized = replace(cut)
  if (slow === 1) return normalized
  // Use the editor to ripple linked sounds, words, keyframes and groups. The actual file already runs at that pace.
  try {
    return replace(editCut(normalized, { type: 'setSpeed', clip: id, speed: 1 / slow }))
  } catch (error) {
    if (error instanceof Error && error.constructor === Error) throw because('无法调整片段速度', error, 'refused')
    throw error
  }
}

export async function replacedVideo(
  input: ProductionInput,
  clip: PlayedClip,
  path: string,
  extraOrigins: string[] = [],
  expected: { fps?: number; slow?: number; width?: number; height?: number; audio?: boolean; alpha?: boolean } = {},
): Promise<Cut> {
  const { cut, signal } = input
  signal.throwIfAborted()
  if (!equal(selected(cut, clip.id), clip)) throw new KernelError('conflict', '片段已变化，请重新制作')
  const { fps = cut.fps, slow = 1 } = expected
  const runtime = analysisRuntime(await input.runtime())
  const file = await probe(runtime, path, signal, true)
  signal.throwIfAborted()
  const duration = (clip.frames * slow) / cut.fps
  const frames = Math.ceil((clip.frames * slow * fps) / cut.fps)
  if (
    !file?.width ||
    !file.height ||
    file.frames !== frames ||
    Math.abs(file.fps - fps) > 0.01 ||
    Math.abs((file.pictureEnd || file.duration) - frames / fps) > 0.04 ||
    (expected.width && expected.width !== file.width) ||
    (expected.height && expected.height !== file.height)
  )
    throw new KernelError('invalid', '处理后画面的帧数、帧率、时长或尺寸不符，已保留原片')
  if (expected.alpha && !file.alpha) throw new KernelError('unavailable', '透明通道未保留，请检查 FFmpeg 的 VP9 透明视频编码支持')
  const original = clip.source!
  let needsAudio = expected.audio
  if (!file.audio && needsAudio === undefined && original.kind === 'video' && !clip.retime?.freeze) {
    const path = await input.resolve(original.asset)
    const source = path && (await probe(runtime, path, signal))
    signal.throwIfAborted()
    if (!source) throw new KernelError('not-found', '无法核对原声，请重新关联视频')
    needsAudio = source.audio
  }
  if ((needsAudio && !file.audio) || (file.audio && Math.abs(file.soundEnd - duration) > 0.04))
    throw new KernelError('invalid', '处理后原声缺失或不同步，已保留原片')
  const asset = await input.put(path, [...new Set([original.asset, ...extraOrigins])])
  signal.throwIfAborted()
  const source: FilmSource = { asset, name: clip.name, kind: 'video', width: file.width, height: file.height, duration }
  return withVideo(cut, clip.id, source, slow)
}
