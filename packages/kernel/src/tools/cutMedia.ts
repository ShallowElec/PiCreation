/** Decode only project media. A provider never receives the rest of a trimmed clip just to score its visible interval. */
import { mkdtemp, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { belowFloor } from '../diskFloor'
import { rmsWindows } from '../film/beatCut'
import { probe, renderCut, type FilmRuntime } from '../film/render'
import { loadSharp } from '../loadSharp'
import type { KernelParts } from '../parts'
import type { ProcessSupervisor } from '../processes'
import { rendering, resolveAsset } from '../routes/film'
import type { Result } from '../shared/image'
import { DISK_FULL, isFull } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { emptyCut, type Cut, type FilmClip, type FilmSource } from '../shared/timeline'
import { downscale } from './picture'
import type { ToolContext, ToolResult } from './registry'

interface Still {
  image: NonNullable<ToolResult['images']>[number]
  media?: Result
  local: number
  seconds?: number
  held?: boolean
}
interface MediaTools {
  still(source: FilmSource, keep: boolean, when: (duration?: number) => { local: number; seconds: number; fps: number }): Promise<Still>
  segment(cut: Cut, clip: FilmClip, source: FilmSource, range: { start: number; end: number }, mute?: boolean): Promise<Result>
  sound(asset: string): Promise<{ duration: number; onset: number } | undefined>
}

export function cutMedia<T>(parts: KernelParts, processes: ProcessSupervisor, ctx: ToolContext, work: (tools: MediaTools) => Promise<T>) {
  return ctx.session.alongside((end) =>
    useMedia(parts, processes, { session: ctx.session, signal: AbortSignal.any([end, ctx.signal]) }, work),
  )
}

async function useMedia<T>(
  parts: KernelParts,
  processes: ProcessSupervisor,
  { session, signal }: Pick<ToolContext, 'session' | 'signal'>,
  work: (tools: MediaTools) => Promise<T>,
) {
  const resolve = resolveAsset(session)
  const room = async (bytes = 0) => {
    if (await belowFloor(parts.dataDir, parts.diskFloor, bytes)) throw new KernelError('refused', DISK_FULL)
  }
  let dir: string | undefined
  let runtime: FilmRuntime | undefined
  // Stills need neither FFmpeg nor a temporary file. Never install anything on behalf of a read-only caller.
  async function video() {
    if (!runtime) {
      await room()
      const found = await parts.ffmpeg(false)
      runtime = {
        ffmpeg: found.path,
        ffprobe: join(dirname(found.path), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'),
        encoders: found.encoders ?? [],
        process: rendering(processes, { id: 'picreation.cut-media', quiet: true, nice: 10 }),
      }
    }
    signal.throwIfAborted()
    dir ??= await mkdtemp(join(parts.temp, 'picreation-cut-'))
    return { runtime, dir }
  }
  const files = new Map<string, NonNullable<Awaited<ReturnType<typeof probe>>>>()
  async function read(source: FilmSource) {
    signal.throwIfAborted()
    const path = await resolve(source.asset)
    if (!path) throw new KernelError('not-found', '找不到素材文件，请重新关联素材')
    if (source.kind === 'image') return { path }
    const { runtime } = await video()
    const file = files.get(source.asset) ?? (await probe(runtime, path, signal))
    if (!file?.width || !file.height) throw new KernelError('invalid', '无法读取视频画面，请检查素材')
    files.set(source.asset, file)
    return { path, file }
  }
  async function save(path: string, source: FilmSource) {
    const label = await session.labelOf([source.asset], { film: true })
    signal.throwIfAborted()
    if (parts.current() !== session) throw new KernelError('conflict', '项目已切换')
    return session.project.putFile(path, label)
  }

  let number = 0
  async function still(source: FilmSource, keep: boolean, when: Parameters<MediaTools['still']>[2]): Promise<Still> {
    const { path, file } = await read(source)
    const duration = file && (file.pictureEnd || file.duration)
    const { local, seconds, fps } = when(duration)
    let picture = path
    if (duration) {
      const { runtime, dir } = await video()
      picture = join(dir, `${number++}.png`)
      // Like the renderer, take the last decoded picture whose timestamp has arrived, not the next frame after -ss.
      const at = Math.min(seconds, Math.max(0, duration - 0.001))
      const seek = Math.floor(at)
      const filters = [
        'settb=AVTB',
        'tpad=stop_mode=clone:stop=2',
        `setpts=PTS-${(at - seek + 0.001).toFixed(6)}/TB`,
        `fps=${fps}:start_time=0:round=up`,
      ]
      const result = await runtime.process.run({
        name: 'FFmpeg',
        command: runtime.ffmpeg,
        signal,
        timeoutMs: 30_000,
        args: [
          '-nostdin',
          '-v',
          'error',
          '-threads',
          '1',
          '-noaccurate_seek',
          '-ss',
          String(seek),
          '-protocol_whitelist',
          'file',
          '-i',
          path,
          '-map',
          '0:V:0',
          '-vf',
          filters.join(','),
          '-frames:v',
          '1',
          '-update',
          '1',
          picture,
        ],
      })
      if (result.code !== 0) throw new KernelError('unavailable', '提取画面失败，请检查 FFmpeg 和视频编码')
    }
    const image = await downscale(picture)
    const timing = { local, ...(duration && { seconds: Math.min(seconds, duration), held: seconds >= duration }) }
    if (!keep) return { image, ...timing }
    const { width, height } = (await (await loadSharp())(picture).metadata()).autoOrient
    const asset = file ? await save(picture, source) : source.asset
    return { image: { ...image, asset }, media: { asset, width, height }, ...timing }
  }

  // A muxed video, a silent file and the original video before its soundtrack step are not interchangeable.
  async function sound(asset: string) {
    signal.throwIfAborted()
    const path = await resolve(asset)
    if (!path) return
    const { runtime } = await video()
    const file = await probe(runtime, path, signal)
    if (!file?.audio) return
    const duration = Math.min(file.duration, file.soundEnd || file.duration)
    const levels = await rmsWindows({ runtime, path }, signal, 0, Math.min(duration, 60), 48_000, 240)
    const first = levels.findIndex((db) => db > -80)
    if (first >= 0) return { duration, onset: first / 200 }
  }

  async function segment(
    cut: Cut,
    clip: FilmClip,
    source: FilmSource,
    range: { start: number; end: number },
    mute = false,
  ): Promise<Result> {
    const { file } = await read(source)
    const { fps } = cut
    const duration = (range.end - range.start) / fps
    if (
      file &&
      !(mute && file.audio) &&
      !clip.retime &&
      clip.inFrame === 0 &&
      range.start === 0 &&
      clip.speed === 1 &&
      Math.abs(file.duration - duration) < 1 / 48_000
    ) {
      return {
        asset: source.asset,
        kind: 'video',
        width: file.width,
        height: file.height,
        duration: file.duration,
        ...(file.fps && { fps: file.fps }),
        ...(source.poster && { poster: source.poster }),
      }
    }
    const { runtime, dir } = await video()
    const { id, name, inFrame, frames, speed } = clip
    const picture: FilmClip = {
      id,
      name,
      source,
      inFrame,
      frames,
      speed,
      ...(clip.retime && { retime: clip.retime }),
      volume: mute ? 0 : 1,
      fit: 'contain',
      transition: 'cut',
      transitionFrames: 0,
    }
    const one = { ...emptyCut('segment'), width: cut.width, height: cut.height, fps, clips: [picture] }
    const { output, inspection } = await renderCut({
      cut: one,
      review: false,
      runtime,
      resolve,
      dir,
      format: 'mp4',
      captions: 'none',
      range,
      signal,
      room,
    })
    if (inspection.frames !== range.end - range.start) throw new KernelError('invalid', '视频片段帧数与所选范围不符')
    const asset = await save(output, source)
    const poster = await save(inspection.framesAt.first, source)
    return { asset, kind: 'video', width: inspection.width, height: inspection.height, duration, fps, poster }
  }

  try {
    return await work({ still, segment, sound })
  } catch (error) {
    if (signal.aborted) throw new KernelError('refused', '已取消提取画面')
    if (error instanceof KernelError) throw error
    throw new KernelError('unavailable', isFull(error) ? DISK_FULL : '读取画面失败，请检查素材和 FFmpeg', { cause: error })
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true })
  }
}
