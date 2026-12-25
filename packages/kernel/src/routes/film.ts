/** Encode a saved cut. Pictures, audio and inspection frames never pass through the RPC as bytes or file paths. */
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { equal } from '@picreation/core'
import { accountOf, namedAccount, requireScope } from '../auth'
import { belowFloor } from '../diskFloor'
import { NoFfmpeg } from '../film/ffmpeg'
import { untilStopped, type FilmJobs, type FilmWork } from '../film/jobs'
import { diskFull, preflightCut, probe, renderCut, type FilmRuntime } from '../film/render'
import { transcribe } from '../film/transcribe'
import { watched } from '../film/watched'
import type { KernelParts } from '../parts'
import { runSpecSchema, type ProcessOwner, type ProcessSupervisor } from '../processes'
import type { Session } from '../session'
import { aiLabel, APP } from '../shared/aiLabel'
import type { filmCalls } from '../shared/calls/film'
import { filmId, readFilm, type FilmExport } from '../shared/film'
import { followCut } from '../shared/followCut'
import type { Offering } from '../shared/image'
import { DISK_FULL, isFull, messageOf } from '../shared/reason'
import { KernelError, type ArgsOut, type Handlers } from '../shared/rpc'
import { audible, laidOut, pictureLength, playedCut, type Cut, type FilmSource } from '../shared/timeline'
import { pathCutter } from '../withoutPaths'

type Output = ArgsOut<typeof filmCalls.exportFilm>[0]

const changed = () => new KernelError('conflict', '剪辑已更改，请重新检查')

/** `cut` with what it plays by now, while it is the one that is stored, whether or not anyone has it open. */
function savedCut(s: Session, { documentId, episodeId, cut }: Pick<Output, 'documentId' | 'episodeId' | 'cut'>, offering: Offering): Cut {
  const { document } = s.bus
  const episode = readFilm(document.nodes).film.episodes.find(({ id }) => id === episodeId)
  const stored = episode?.cuts.find(({ id }) => id === cut.id)
  if (s.documentId !== documentId || !episode || !stored || !equal(stored, cut)) throw changed()
  return followCut(document, episode, stored, offering)
}

/**
 * Adds the record of a finished export to its episode. It is stored as what a run made is: undo takes back edits, never a
 * finished export.
 */
async function keepRecord(s: Session, episodeId: string, { id, ...params }: FilmExport): Promise<void> {
  if (!readFilm(s.bus.document.nodes).film.episodes.some((episode) => episode.id === episodeId))
    throw new KernelError('conflict', '剧集已删除')
  const result = s.bus.execute({
    command: 'film.save',
    args: { put: [{ id: filmId('export', episodeId, id), params }], remove: [] },
    actor: 'system',
  })
  if (!result.ok) throw new KernelError('conflict', '导出记录未保存')
  await s.written(result.rev).catch(() => {
    throw new KernelError('unavailable', '导出记录保存失败')
  })
}

function resolveAsset(s: Session, inspect = false) {
  return async (asset: string) => {
    const path = inspect ? s.project.peekAsset(asset) : s.project.assetPath(asset)
    if (!path) return
    try {
      if ((await lstat(path)).isFile()) return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return undefined
  }
}

/**
 * The AI label of a film: the app's own, once a model made anything that is seen or heard in it. Its id comes from what the
 * film is made of and how, so the same film exported again is the same file, which the project holds once.
 */
async function filmLabel(s: Session, cut: Cut, { format, captions, mark }: Output): Promise<string | undefined> {
  const { clips, sounds } = playedCut(cut)
  const used = [...clips, ...sounds.filter((sound) => audible(cut, sound.track))]
  const made = await s.labelOf(
    used.flatMap(({ source }) => source?.asset ?? []),
    { film: true },
  )
  if (made === undefined) return undefined
  const id = createHash('sha256').update(JSON.stringify([cut, format, captions, mark]))
  return aiLabel(APP, id.digest('hex').slice(0, 32))
}

function rendering(processes: ProcessSupervisor, owner: ProcessOwner): FilmRuntime['process'] {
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

const CHECK_MEDIA = '请检查媒体文件和 FFmpeg'

export function filmRoutes(
  { current, backends, ffmpeg, library, logs, dataDir, temp, diskFloor, accountNeeded, gateway }: KernelParts,
  processes: ProcessSupervisor,
): Handlers<typeof filmCalls> {
  // On a server a film gives way to its project's kernel, and names no one's folders in the log the server's owner reads.
  const owner: ProcessOwner = {
    id: 'picreation.film',
    ...(accountNeeded ? { nice: 10, words: pathCutter([homedir(), dataDir]) } : {}),
  }
  const warn = (message: string) => logs.add('kernel', 'warn', owner.words?.(message) ?? message)
  /** Refuses when a server's disk has too little room left to export a film, or would with `bytes` more of it. */
  const room = async (bytes?: number) => {
    if (await belowFloor(dataDir, diskFloor, bytes)) throw new KernelError('refused', DISK_FULL)
  }
  /** The FFmpeg in use. With `fetch` it may have to be downloaded first, which a job that is stopped does not wait for. */
  const runtime = async (signal?: AbortSignal, fetch = true): Promise<FilmRuntime> => {
    const found = await untilStopped(() => ffmpeg(fetch), signal)
    return {
      ffmpeg: found.path,
      ffprobe: join(dirname(found.path), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'),
      encoders: found.encoders ?? [],
      process: rendering(processes, owner),
    }
  }
  /** Has `work` done in a folder of its own, which goes after; one that cannot go does as the kernel starts next. */
  const inFolder = async <T>(name: string, work: (dir: string) => Promise<T>): Promise<T> => {
    const dir = await mkdtemp(join(temp, `picreation-${name}`))
    try {
      return await work(dir)
    } finally {
      await rm(dir, { recursive: true, force: true }).catch((error: unknown) => warn(`could not remove ${dir}: ${String(error)}`))
    }
  }
  /** Does `work`. When it fails, the person hears a reason of ours as it is, or `said`, and the log why. */
  const explained = async <T>(said: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    try {
      return await work()
    } catch (error) {
      if (signal?.aborted) throw error
      const why = error instanceof KernelError ? error.cause : error
      if (why) warn(`a film's work failed: ${messageOf(why)}`)
      if (error instanceof KernelError) throw error
      throw isFull(error) ? diskFull(error) : new KernelError('unavailable', said, { cause: error })
    }
  }
  /** Starts `work` as `s`'s film job, once `turn` has come if it waits for one. */
  const start = <T>(
    s: Session,
    about: Parameters<FilmJobs['start']>[0],
    said: string,
    work: (at: FilmWork) => Promise<T>,
    turn?: () => Promise<unknown>,
  ) => s.films.start(about, (at) => explained(said, () => work(at), at.signal), turn)
  return {
    async checkFilm(output, ctx) {
      requireScope(ctx.principal, 'edit')
      const session = current()
      const cut = savedCut(session, output, backends.info(accountOf(ctx.principal)))
      const resolve = resolveAsset(session, !!ctx.agent)
      return explained(CHECK_MEDIA, async () => {
        const media = await preflightCut(cut, resolve, { captions: output.captions })
        if (await belowFloor(dataDir, diskFloor)) media.errors.push({ code: 'room', message: DISK_FULL })
        if (media.errors.length) return media
        // An agent's read-only preflight may report a missing FFmpeg, never install it.
        const tools = await runtime(undefined, !ctx.agent).catch((error: unknown) => {
          if (!(error instanceof NoFfmpeg)) throw error
          media.errors.push({ code: error.state, message: error.message })
          return null
        })
        if (!tools) return media
        return preflightCut(cut, resolve, { format: output.format, captions: output.captions, runtime: tools })
      })
    },
    async filmHasSound(asset, fetch = false, ctx) {
      return explained(CHECK_MEDIA, async () => {
        const path = await resolveAsset(current(), !!ctx.agent)(asset)
        if (!path) throw new KernelError('not-found', '找不到视频媒体')
        const tools = await runtime(undefined, fetch).catch((error: unknown) => {
          if (fetch || !(error instanceof NoFfmpeg)) throw error
          return null
        })
        if (!tools) return null
        const source = await probe(tools, path)
        if (!source) throw new KernelError('unavailable', '视频无法读取')
        return source.audio
      })
    },
    async cancelFilm(job, ctx) {
      await current().films.cancel(job, ctx.principal)
    },
    async transcribeFilmSound(request, job, ctx) {
      requireScope(ctx.principal, 'edit')
      requireScope(ctx.principal, 'run')
      if (ctx.remote) throw new KernelError('refused', '请在本机转写')
      const session = current()
      const { soundId, language } = request
      const now = () => savedCut(session, request, backends.info(accountOf(ctx.principal)))
      const cut = now()
      const sound = laidOut(cut).sounds.get(soundId)?.drawn
      if (!sound?.source) throw new KernelError('not-found', '找不到这段声音')
      const { asset } = sound.source
      if (cut.locked.includes(sound.track) || cut.locked.includes('captions')) throw new KernelError('refused', '轨道已锁定')
      const about = { id: job, kind: 'transcribe' as const, cut: cut.name, by: namedAccount(ctx.principal) }
      return start(session, about, '转写失败，请检查音频和 Whisper 模型', async ({ signal }) => {
        const source = await resolveAsset(session)(asset)
        if (!source) throw new KernelError('not-found', '找不到音频文件')
        const using = () => runtime(signal)
        const text = await transcribe({ source, sound, fps: cut.fps, language, models: library.dir, temp, signal, runtime: using })
        // The clip it is the sound of may play another version of its shot by now, which says something else.
        if (!equal(laidOut(now()).sounds.get(soundId)?.drawn, sound)) throw changed()
        return text
      }).done
    },
    async exportFilm(output, ctx) {
      requireScope(ctx.principal, 'edit')
      await explained(CHECK_MEDIA, room)
      const s = current()
      const cut = savedCut(s, output, backends.info(accountOf(ctx.principal)))
      const { episodeId, format, captions, mark } = output
      const id = randomUUID()
      const of = { episodeId, cutId: cut.id, format, captions, mark }
      const about = { id, kind: 'export' as const, cut: cut.name, by: namedAccount(ctx.principal), output: of }
      const make = async ({ signal, progress }: FilmWork, heard = (process: FilmRuntime['process']) => process) => {
        const tools = await runtime(signal)
        await inFolder('film-', async (dir) => {
          const label = await filmLabel(s, cut, output)
          const as = { format, captions, label, mark: mark && label !== undefined }
          const used = { ...tools, process: heard(tools.process) }
          const rendered = await renderCut({ cut, dir, runtime: used, resolve: resolveAsset(s), ...as, signal, progress, room })
          const { width, height, frames, duration, audio, black, framesAt } = rendered.inspection
          signal.throwIfAborted()
          const stills = await Promise.all(
            [framesAt.first, framesAt.middle, framesAt.last].map(async (path, i): Promise<FilmSource> => ({
              kind: 'image',
              asset: await s.project.putFile(path, label),
              name: ['首帧', '中间帧', '尾帧'][i]!,
            })),
          )
          const subtitles = rendered.captions ? { subtitles: await readFile(rendered.captions, 'utf8') } : {}
          const video: FilmSource = {
            kind: 'video',
            // Last, and not to be stopped after: a film without a record stays until the project's unused files are cleaned.
            asset: await s.project.takeFile(rendered.output, signal),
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
            ...subtitles,
          }
          await keepRecord(s, episodeId, record)
        })
      }
      if (!gateway) return start(s, about, CHECK_MEDIA, make).job
      const filmMs = (pictureLength(cut) / cut.fps) * 1000
      const turn = () => gateway.ask('filmTurn', {})
      return start(s, about, CHECK_MEDIA, (at) => watched(at, filmMs, room, make), turn).job
    },
  }
}
