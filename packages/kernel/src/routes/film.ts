/** Encode a saved cut. Pictures, audio and inspection frames never pass through the RPC as bytes or file paths. */
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { equal } from '@picreation/core'
import { requireScope } from '../auth'
import { preflightCut, renderCut, type FilmRuntime } from '../film/render'
import { transcribe } from '../film/transcribe'
import type { KernelParts } from '../parts'
import { runSpecSchema, type ProcessSupervisor } from '../processes'
import type { Session } from '../session'
import type { filmCalls } from '../shared/calls/film'
import { activeCut, activeEpisode, filmSchema, replaceEpisode, type FilmExport } from '../shared/film'
import { FILM } from '../shared/nodeTypes'
import { KernelError, type ArgsOut, type Handlers } from '../shared/rpc'
import type { FilmSource } from '../shared/timeline'

type Output = ArgsOut<typeof filmCalls.exportFilm>[0]

function savedCut(s: Session, output: Pick<Output, 'documentId' | 'episodeId' | 'cut'>) {
  const film = filmSchema.safeParse(s.bus.document.nodes[FILM]?.params)
  if (
    s.documentId !== output.documentId ||
    !film.success ||
    film.data.activeEpisode !== output.episodeId ||
    !equal(activeCut(activeEpisode(film.data)), output.cut)
  )
    throw new KernelError('conflict', '剪辑已更改，请重新检查')
  return film.data
}

function savedVideoClip(s: Session, documentId: string, episodeId: string, cutId: string, clipId: string) {
  const film = filmSchema.safeParse(s.bus.document.nodes[FILM]?.params)
  const episode = film.success ? activeEpisode(film.data) : undefined
  const cut = episode && activeCut(episode)
  if (s.documentId !== documentId || !film.success || episode?.id !== episodeId || cut?.id !== cutId)
    throw new KernelError('conflict', '剪辑已更改，请重新打开')
  const clip = cut.clips.find((item) => item.id === clipId)
  if (!clip || clip.excluded || !clip.source || clip.source.kind !== 'video') throw new KernelError('invalid', '请选择视频片段')
  return { cut, clip }
}

function resolveAsset(s: Session) {
  return async (asset: string) => {
    const path = s.project.assetPath(asset)
    if (!path) return
    try {
      if ((await lstat(path)).isFile()) return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return undefined
  }
}

function rendering(processes: ProcessSupervisor): FilmRuntime['process'] {
  const owner = { id: 'picreation.film' }
  return {
    async run({ signal, onLine, ...spec }) {
      if (signal?.aborted) throw new KernelError('refused', '已取消导出')
      const handle = randomUUID()
      const stop = () => {
        void processes.stop(owner.id, handle)
      }
      signal?.addEventListener('abort', stop, { once: true })
      try {
        const ended = await processes.run(owner, handle, runSpecSchema.parse(spec), (stream, line) => onLine?.(stream, line))
        if (signal?.aborted) throw new KernelError('refused', '已取消导出')
        return ended
      } finally {
        signal?.removeEventListener('abort', stop)
      }
    },
  }
}

async function probeAudio(runtime: FilmRuntime, path: string, signal: AbortSignal): Promise<{ duration: number; audio: boolean }> {
  const lines: string[] = []
  const ended = await runtime.process.run({
    name: 'ffprobe',
    command: runtime.ffprobe,
    args: ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', path],
    signal,
    onLine: (_stream, line) => lines.push(line),
  })
  if (ended.code !== 0) throw new Error(ended.tail.at(-1) ?? 'FFmpeg 探测失败')
  const value = JSON.parse(lines.join('\n')) as { format?: { duration?: string }; streams?: { codec_type?: string }[] }
  const duration = Number(value.format?.duration)
  if (!(duration > 0)) throw new Error('读不出视频时长')
  return { duration, audio: value.streams?.some((stream) => stream.codec_type === 'audio') ?? false }
}

const seconds = (frames: number, fps: number) => frames / fps

function tempo(speed: number) {
  const filters: string[] = []
  let rest = speed
  while (rest > 2) {
    filters.push('atempo=2')
    rest /= 2
  }
  while (rest < 0.5) {
    filters.push('atempo=0.5')
    rest *= 2
  }
  filters.push(`atempo=${rest}`)
  return filters
}

export function filmRoutes({ current, components, emit, library }: KernelParts, processes: ProcessSupervisor): Handlers<typeof filmCalls> {
  let running: { job: string; client: string | undefined; controller: AbortController } | undefined
  let extracting: AbortController | undefined
  const runtime = async (): Promise<FilmRuntime> => {
    const found = await components.found('ffmpeg')
    return {
      ffmpeg: found.path,
      ffprobe: join(dirname(found.path), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'),
      encoders: found.encoders ?? [],
      process: rendering(processes),
    }
  }
  return {
    async checkFilm(output) {
      const session = current()
      savedCut(session, output)
      const resolve = resolveAsset(session)
      const media = await preflightCut(output.cut, resolve, { captions: output.captions })
      if (media.errors.length) return media
      const { encoders } = await runtime()
      return preflightCut(output.cut, resolve, { format: output.format, captions: output.captions, encoders })
    },
    async filmAudioSource(documentId, episodeId, cutId, clipId, ctx) {
      requireScope(ctx.principal, 'edit')
      if (extracting) throw new KernelError('conflict', '正在分离原声')
      const controller = new AbortController()
      extracting = controller
      let dir: string | undefined
      try {
        const session = current()
        const { cut, clip } = savedVideoClip(session, documentId, episodeId, cutId, clipId)
        const guard = () => {
          if (controller.signal.aborted) throw new KernelError('refused', '已取消原声分离')
          if (current() !== session) throw new KernelError('conflict', '项目已切换')
          const latest = savedVideoClip(session, documentId, episodeId, cutId, clipId)
          if (!equal(clip, latest.clip) || cut.fps !== latest.cut.fps) throw new KernelError('conflict', '原片已变更')
        }
        const path = await resolveAsset(session)(clip.source!.asset)
        guard()
        if (!path) throw new KernelError('not-found', '找不到视频媒体')
        let tools: FilmRuntime
        try {
          tools = await runtime()
        } catch {
          throw new KernelError('unavailable', '需要 FFmpeg 才能分离原声')
        }
        guard()
        const source = await probeAudio(tools, path, controller.signal)
        guard()
        if (!source.audio) throw new KernelError('invalid', '视频没有原声')
        const duration = seconds(clip.frames, cut.fps)
        dir = await mkdtemp(join(tmpdir(), 'picreation-film-audio-'))
        const output = join(dir, 'source.wav')
        const ended = await tools.process.run({
          name: 'FFmpeg',
          command: tools.ffmpeg,
          args: [
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-i',
            path,
            '-map',
            '0:a:0',
            '-vn',
            '-af',
            [
              `atrim=start=${seconds(clip.inFrame, cut.fps)}:duration=${seconds(clip.frames * clip.speed, cut.fps)}`,
              'asetpts=PTS-STARTPTS',
              ...tempo(clip.speed),
              'aresample=48000',
              'apad',
            ].join(','),
            '-t',
            String(duration),
            '-c:a',
            'pcm_s16le',
            output,
          ],
          signal: controller.signal,
          onLine: () => undefined,
        })
        if (ended.code !== 0) throw new Error(ended.tail.at(-1) ?? 'FFmpeg 分离失败')
        guard()
        const checked = await probeAudio(tools, output, controller.signal)
        if (!checked.audio || Math.abs(checked.duration - duration) > 1 / 48000) throw new Error('原声时长不符')
        guard()
        const asset = await session.project.putFile(output)
        guard()
        return { asset, kind: 'audio', name: `${clip.name} 原声`, duration: checked.duration }
      } catch (error) {
        if (error instanceof KernelError) throw error
        throw new KernelError('unavailable', controller.signal.aborted ? '已取消原声分离' : '原声分离失败，请检查视频和 FFmpeg')
      } finally {
        extracting = undefined
        if (dir) await rm(dir, { recursive: true, force: true })
      }
    },
    cancelFilm(job, ctx) {
      requireScope(ctx.principal, 'edit')
      if (!running || running.job !== job || running.client !== ctx.client) throw new KernelError('not-found', '未找到任务')
      running.controller.abort()
    },
    async transcribeFilmSound(request, job, ctx) {
      requireScope(ctx.principal, 'edit')
      requireScope(ctx.principal, 'run')
      if (ctx.remote) throw new KernelError('refused', '请在本机转写')
      const session = current()
      savedCut(session, request)
      const sound = request.cut.sounds.find((sound) => sound.id === request.soundId)
      if (!sound || sound.source.kind !== 'audio') throw new KernelError('not-found', '找不到这段声音')
      if (request.cut.locked.includes(sound.track) || request.cut.locked.includes('captions'))
        throw new KernelError('refused', '轨道已锁定')
      if (running) throw new KernelError('conflict', '请等待当前任务完成')
      const controller = new AbortController()
      running = { job, client: ctx.client, controller }
      try {
        const source = await resolveAsset(session)(sound.source.asset)
        if (!source) throw new KernelError('not-found', '找不到音频文件')
        const text = await transcribe({
          source,
          sound,
          fps: request.cut.fps,
          language: request.language,
          models: library.dir,
          signal: controller.signal,
          runtime,
        })
        if (current() !== session) throw new KernelError('conflict', '项目已切换')
        savedCut(session, request)
        return text
      } catch (error) {
        if (controller.signal.aborted) throw new KernelError('refused', '已取消转写')
        if (error instanceof KernelError) throw error
        throw new KernelError('unavailable', '转写失败，请检查音频和 Whisper 模型')
      } finally {
        running = undefined
      }
    },
    async exportFilm(output, job, ctx) {
      requireScope(ctx.principal, 'edit')
      const s = current()
      savedCut(s, output)
      if (running) throw new KernelError('conflict', '请等待当前任务完成')
      const controller = new AbortController()
      running = { job, client: ctx.client, controller }
      const { signal } = controller
      let dir: string | undefined
      const guard = () => {
        if (signal.aborted) throw new KernelError('refused', '已取消导出')
        if (s !== current()) throw new KernelError('conflict', '项目已切换')
        return savedCut(s, output)
      }
      try {
        const tools = await runtime()
        guard()
        dir = await mkdtemp(join(tmpdir(), 'picreation-film-'))
        const { cut, format, captions } = output
        const rendered = await renderCut({
          cut,
          dir,
          runtime: tools,
          resolve: resolveAsset(s),
          format,
          captions,
          signal,
          progress: (fraction) => {
            if (current() === s) emit('export', { job, done: Math.floor(fraction * 99), total: 100 })
          },
        })
        guard()
        const { width, height, frames, duration, audio, black, framesAt } = rendered.inspection
        const stills = await Promise.all(
          [framesAt.first, framesAt.middle, framesAt.last].map(async (path, i): Promise<FilmSource> => ({
            kind: 'image',
            asset: await s.project.putFile(path),
            name: ['首帧', '中间帧', '尾帧'][i]!,
          })),
        )
        const video: FilmSource = {
          kind: 'video',
          asset: await s.project.putFile(rendered.output),
          poster: stills[0]!.asset,
          width,
          height,
          duration,
          name: cut.name,
        }
        const record: FilmExport = {
          id: randomUUID(),
          created: Date.now(),
          cutId: cut.id,
          name: cut.name,
          video,
          stills,
          frames,
          fps: cut.fps,
          audio,
          black,
          warnings: rendered.inspection.warnings,
          ...(rendered.captions ? { subtitles: await readFile(rendered.captions, 'utf8') } : {}),
        }
        // Merge into the latest revision so reviews received during encoding are retained.
        const film = guard()
        const episode = activeEpisode(film)
        const updated = replaceEpisode(film, { ...episode, exports: [record, ...episode.exports] })
        const result = s.execute(
          { command: 'film.save', documentId: s.documentId, baseRev: s.bus.rev, args: { film: updated } },
          ctx.principal,
        )
        if (!result.ok) throw new KernelError('conflict', '导出记录未保存')
        await s.project.saved()
        if (s.saved.state === 'failed') throw new KernelError('unavailable', '导出记录保存失败')
        if (current() === s) emit('export', { job, done: 100, total: 100 })
        return record
      } catch (error) {
        if (error instanceof KernelError) throw error
        const message = error instanceof Error ? error.message : ''
        throw new KernelError(
          'unavailable',
          signal.aborted
            ? '已取消导出'
            : /[\p{Script=Han}]/u.test(message)
              ? message.split(/[\r\n：]/)[0]!
              : '导出失败，请检查媒体文件和 FFmpeg',
        )
      } finally {
        running = undefined
        if (dir) await rm(dir, { recursive: true, force: true })
      }
    },
  }
}
