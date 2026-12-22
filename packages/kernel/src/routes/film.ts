/** Encode a saved cut. Pictures, audio and inspection frames never pass through the RPC as bytes or file paths. */
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { equal } from '@picreation/core'
import { namedAccount, requireScope } from '../auth'
import { untilStopped, type FilmJobs, type FilmWork } from '../film/jobs'
import { atempo, clipNamed, diskFull, preflightCut, probe, renderCut, soundFrom, type FilmRuntime } from '../film/render'
import { transcribe } from '../film/transcribe'
import type { KernelParts } from '../parts'
import { runSpecSchema, type ProcessSupervisor } from '../processes'
import type { Session } from '../session'
import { aiLabel, APP } from '../shared/aiLabel'
import type { Principal } from '../shared/auth'
import type { filmCalls } from '../shared/calls/film'
import { activeCut, activeEpisode, filmSchema, replaceEpisode, type FilmExport } from '../shared/film'
import { FILM } from '../shared/nodeTypes'
import { KernelError, type ArgsOut, type Handlers } from '../shared/rpc'
import { audible, type Cut, type FilmSource } from '../shared/timeline'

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
}

/** Adds the record of a finished export to its episode, as the film is now: what was edited meanwhile stays. */
async function keepRecord(s: Session, episodeId: string, record: FilmExport, principal: Principal | undefined): Promise<void> {
  const film = filmSchema.safeParse(s.bus.document.nodes[FILM]?.params)
  const episode = film.data?.episodes.find((item) => item.id === episodeId)
  if (!film.success || !episode) throw new KernelError('conflict', '剧集已删除')
  const updated = replaceEpisode(film.data, { ...episode, exports: [record, ...episode.exports] })
  const result = s.execute({ command: 'film.save', documentId: s.documentId, baseRev: s.bus.rev, args: { film: updated } }, principal)
  if (!result.ok) throw new KernelError('conflict', '导出记录未保存')
  await s.project.saved()
  if (s.saved.state === 'failed') throw new KernelError('unavailable', '导出记录保存失败')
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

/** What makes the AI label of a film of `cut`: the app's own, once a model made anything that is seen or heard in it. */
async function filmLabel(s: Session, cut: Cut): Promise<((id: string) => string) | undefined> {
  const used = [...cut.clips.filter((clip) => !clip.excluded), ...cut.sounds.filter((sound) => audible(cut, sound.track))]
  const made = await s.labelOf(used.flatMap(({ source }) => source?.asset ?? []))
  return made === undefined ? undefined : (id) => aiLabel(APP, id)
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

const seconds = (frames: number, fps: number) => frames / fps

export function filmRoutes(
  { current, components, library, logs, temp }: KernelParts,
  processes: ProcessSupervisor,
): Handlers<typeof filmCalls> {
  /** The FFmpeg in use. It may have to be downloaded first, which a job that is stopped does not wait for. */
  const runtime = async (signal?: AbortSignal): Promise<FilmRuntime> => {
    const found = await untilStopped(() => components.found('ffmpeg'), signal)
    return {
      ffmpeg: found.path,
      ffprobe: join(dirname(found.path), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'),
      encoders: found.encoders ?? [],
      process: rendering(processes),
    }
  }
  /** Has `work` done in a folder of its own, which goes after; one that cannot go does as the kernel starts next. */
  const inFolder = async <T>(name: string, work: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await mkdtemp(join(temp, `picreation-${name}`))
    try {
      return await work(dir)
    } finally {
      await rm(dir, { recursive: true, force: true }).catch((error: unknown) =>
        logs.add('kernel', 'warn', `could not remove ${dir}: ${String(error)}`),
      )
    }
  }
  /** Starts `work` as `s`'s film job. When it fails, the person hears a reason of ours as it is, or `said`, and the log why. */
  const start = <T>(s: Session, about: Parameters<FilmJobs['start']>[0], said: string, work: (at: FilmWork) => Promise<T>) =>
    s.films.start(about, async (at) => {
      try {
        return await work(at)
      } catch (error) {
        if (error instanceof KernelError || at.signal.aborted) throw error
        logs.add('kernel', 'warn', `a film job failed: ${error instanceof Error ? error.message : String(error)}`)
        throw (error as NodeJS.ErrnoException).code === 'ENOSPC' ? diskFull() : new KernelError('unavailable', said)
      }
    })
  return {
    async checkFilm(output) {
      const session = current()
      savedCut(session, output)
      const resolve = resolveAsset(session)
      const media = await preflightCut(output.cut, resolve, { captions: output.captions })
      if (media.errors.length) return media
      return preflightCut(output.cut, resolve, { format: output.format, captions: output.captions, runtime: await runtime() })
    },
    async filmAudioSource(documentId, episodeId, cutId, clipId, ctx) {
      requireScope(ctx.principal, 'edit')
      const session = current()
      const { cut, clip } = savedVideoClip(session, documentId, episodeId, cutId, clipId)
      const about = { id: randomUUID(), kind: 'detach' as const, cut: cut.name, by: namedAccount(ctx.principal) }
      return start(session, about, '原声分离失败，请检查视频和 FFmpeg', async ({ signal }): Promise<FilmSource> => {
        const guard = () => {
          signal.throwIfAborted()
          const latest = savedVideoClip(session, documentId, episodeId, cutId, clipId)
          if (!equal(clip, latest.clip) || cut.fps !== latest.cut.fps) throw new KernelError('conflict', '原片已变更')
        }
        const path = await resolveAsset(session)(clip.source!.asset)
        guard()
        if (!path) throw new KernelError('not-found', '找不到视频媒体')
        let tools: FilmRuntime
        try {
          tools = await runtime(signal)
        } catch {
          throw new KernelError('unavailable', '需要 FFmpeg 才能分离原声')
        }
        guard()
        const source = await probe(tools, path, signal)
        guard()
        if (!source) throw new KernelError('unavailable', `${clipNamed(clip)}无法读取`)
        if (!source.audio) throw new KernelError('invalid', '视频没有原声')
        const duration = seconds(clip.frames, cut.fps)
        return inFolder('sound-', async (dir) => {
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
                ...soundFrom(seconds(clip.inFrame, cut.fps), seconds(clip.frames * clip.speed, cut.fps)),
                ...atempo(clip.speed),
                'aresample=48000',
                'apad',
              ].join(','),
              '-t',
              String(duration),
              '-c:a',
              'pcm_s16le',
              output,
            ],
            signal,
            onLine: () => undefined,
          })
          if (ended.code !== 0) throw new Error(ended.tail.at(-1) ?? 'FFmpeg 分离失败')
          guard()
          const checked = await probe(tools, output, signal)
          if (!checked?.audio || Math.abs(checked.duration - duration) > 1 / 48000) throw new Error('原声时长不符')
          guard()
          const asset = await session.project.putFile(output, await session.labelOf([clip.source!.asset]))
          guard()
          return { asset, kind: 'audio', name: `${clip.name} 原声`, duration: checked.duration }
        })
      }).done
    },
    async cancelFilm(job, ctx) {
      requireScope(ctx.principal, 'edit')
      await current().films.cancel(job, ctx.principal)
    },
    async transcribeFilmSound(request, job, ctx) {
      requireScope(ctx.principal, 'edit')
      requireScope(ctx.principal, 'run')
      if (ctx.remote) throw new KernelError('refused', '请在本机转写')
      const session = current()
      savedCut(session, request)
      const { cut, soundId, language } = request
      const sound = cut.sounds.find((sound) => sound.id === soundId)
      if (!sound || sound.source.kind !== 'audio') throw new KernelError('not-found', '找不到这段声音')
      if (cut.locked.includes(sound.track) || cut.locked.includes('captions')) throw new KernelError('refused', '轨道已锁定')
      const about = { id: job, kind: 'transcribe' as const, cut: cut.name, by: namedAccount(ctx.principal) }
      return start(session, about, '转写失败，请检查音频和 Whisper 模型', async ({ signal }) => {
        const source = await resolveAsset(session)(sound.source.asset)
        if (!source) throw new KernelError('not-found', '找不到音频文件')
        const using = () => runtime(signal)
        const text = await transcribe({ source, sound, fps: cut.fps, language, models: library.dir, temp, signal, runtime: using })
        savedCut(session, request)
        return text
      }).done
    },
    async exportFilm(output, ctx) {
      requireScope(ctx.principal, 'edit')
      const s = current()
      savedCut(s, output)
      const { episodeId, cut, format, captions, mark } = output
      const id = randomUUID()
      const of = { episodeId, cutId: cut.id, format, captions, mark }
      const about = { id, kind: 'export' as const, cut: cut.name, by: namedAccount(ctx.principal), output: of }
      return start(s, about, '请检查媒体文件和 FFmpeg', async ({ signal, progress }) => {
        const tools = await runtime(signal)
        await inFolder('film-', async (dir) => {
          const label = await filmLabel(s, cut)
          const as = { format, captions, mark: mark && label !== undefined }
          const rendered = await renderCut({ cut, dir, runtime: tools, resolve: resolveAsset(s), ...as, signal, progress })
          const { width, height, frames, duration, audio, black, framesAt } = rendered.inspection
          // Before each copy: the project keeps one that a cancelled export made until its unused files are cleaned.
          signal.throwIfAborted()
          const stills = await Promise.all(
            [framesAt.first, framesAt.middle, framesAt.last].map(async (path, i): Promise<FilmSource> => ({
              kind: 'image',
              asset: await s.project.putFile(path, label),
              name: ['首帧', '中间帧', '尾帧'][i]!,
            })),
          )
          signal.throwIfAborted()
          const video: FilmSource = {
            kind: 'video',
            asset: await s.project.putFile(rendered.output, label),
            poster: stills[0]!.asset,
            width,
            height,
            duration,
            name: cut.name,
          }
          const record: FilmExport = {
            id,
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
          signal.throwIfAborted()
          await keepRecord(s, episodeId, record, ctx.principal)
        })
      }).job
    },
  }
}
