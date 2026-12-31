/** Encode a saved cut. Pictures, audio and inspection frames never pass through the RPC as bytes or file paths. */
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { equal } from '@picreation/core'
import { accountOf, namedAccount, requireScope } from '../auth'
import { pictureSize } from '../codec'
import { SOUND_STRIP } from '../mediaFiles'
import { mediaTiming } from '../mediaLength'
import { isPictureAsset, mediaKindOf } from '../shared/mediaId'
import type { StudioMedia } from '../shared/studio'
import { belowFloor } from '../diskFloor'
import { workUnderWay } from '../downloadWork'
import { composeCut } from '../film/compose'
import { NoFfmpeg } from '../film/ffmpeg'
import { finishCut, type FinishInput } from '../film/finish'
import { untilStopped, type FilmJobs, type FilmWork } from '../film/jobs'
import { preview } from '../film/preview'
import { diskFull, preflightCut, probe, renderCut, type FilmRuntime } from '../film/render'
import { transcribe } from '../film/transcribe'
import { watched } from '../film/watched'
import { rememberFilmExport } from '../filmAcceptance'
import { seenSince } from '../filmWatch'
import type { KernelParts } from '../parts'
import { runSpecSchema, type ProcessOwner, type ProcessSupervisor } from '../processes'
import type { Session } from '../session'
import { aiLabel, APP } from '../shared/aiLabel'
import type { filmCalls } from '../shared/calls/film'
import { creationMedia } from '../shared/creationMedia'
import { filmId, readFilm, type FilmExport } from '../shared/film'
import { exportMedia } from '../shared/filmExport'
import { followCut } from '../shared/followCut'
import type { Offering } from '../shared/image'
import { newTakes, samePlot } from '../shared/takes'
import { DISK_FULL, isFull, messageOf } from '../shared/reason'
import { KernelError, type ArgsOut, type CallContext, type Handlers } from '../shared/rpc'
import { detached, filmLength, laidOut, playedCut, type Cut, type FilmSource } from '../shared/timeline'
import { pathCutter } from '../withoutPaths'

type Output = ArgsOut<typeof filmCalls.exportFilm>[0]
type Choice = Pick<Output, 'format' | 'captions'> & { mark?: boolean | undefined }
type Checked = { output: Omit<Output, 'mark'> & Choice; expected: Cut }

/** Only internal tool calls have these. In particular an installed FFmpeg going away is no consent to download another. */
type Caller = CallContext & { signal?: AbortSignal; stands?: () => boolean; install?: boolean }

function allowed(ctx: Caller): void {
  ctx.signal?.throwIfAborted()
  if (ctx.stands && !ctx.stands()) throw new KernelError('refused', '审核模式已更改，请重新调用')
}

const changed = () => new KernelError('conflict', '剪辑已更改，请重新检查')

/** `cut` with what it plays by now, while it is the one that is stored, whether or not anyone has it open. */
export function savedCut(
  s: Session,
  { documentId, episodeId, cut }: Pick<Output, 'documentId' | 'episodeId' | 'cut'>,
  offering: Offering,
): Cut {
  const { document } = s.bus
  const episode = readFilm(document.nodes).film.episodes.find(({ id }) => id === episodeId)
  const stored = episode?.cuts.find(({ id }) => id === cut.id)
  if (s.documentId !== documentId || !episode || !stored || !equal(stored, cut)) throw changed()
  return followCut(document, episode, stored, offering)
}

type Asked = Pick<Output, 'documentId' | 'episodeId' | 'cut'> & { rev: number }

/**
 * The cut a job was asked to work on, with all that it reads of the project, and whether the project still has that: the
 * film, the cut but for the pictures its shots show, and once the job read the files on the canvas, those. A card somebody
 * moves meanwhile is nothing to it, and what it made is laid on a picture that finishes (`shared/takes.ts`). Null when the cut is no more what whoever asked had seen.
 */
export function workOn(session: Session, asked: Asked, offered: () => Offering) {
  const offering = offered()
  const cut = savedCut(session, asked, offering)
  if (!seenSince(session.bus, asked.rev, cut)) return null
  const { document } = session.bus
  const { film } = readFilm(document.nodes)
  let read: ReturnType<typeof creationMedia> | undefined
  /** `clip` is one whose picture is to be replaced: another there is one that nobody chose to replace. */
  const holds = (clip?: string) => {
    const takes = newTakes(cut, savedCut(session, asked, offered()))
    if (!takes || (clip !== undefined && takes.has(clip))) return false
    const { document: now } = session.bus
    if (now === document) return true
    const latest = readFilm(now.nodes).film
    if (!samePlot(film, latest)) return false
    if (!read?.length) return true
    const files = new Set(creationMedia(now, latest, offering).map(({ ref }) => ref))
    return read.every(({ ref }) => files.has(ref))
  }
  return {
    cut,
    film,
    episode: film.episodes.find((e) => e.id === asked.episodeId)!,
    media: () => (read ??= creationMedia(document, film, offering)),
    holds,
  }
}

/** The storyboard can change a saved cut's length. Validate the selected end against what it plays now. */
function outputOf(cut: Cut, { format, captions, range, size, quality }: Omit<Output, 'mark'>) {
  if (range && range.end > filmLength(playedCut(cut))) throw new KernelError('invalid', '导出范围超出剪辑，请重新设置入点和出点')
  return { format, captions, ...(range && { range }), ...(size && { size }), ...(quality && { quality }) }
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

/** Inspection and proposals must not bring a file back from the trash. */
export function resolveAsset(s: Session, inspect = true) {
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

/** The checks that can be made before even asking to install FFmpeg. */
export const checkFilmMedia = (s: Session, cut: Cut, captions: Output['captions'], signal?: AbortSignal) =>
  preflightCut(cut, resolveAsset(s, true), { captions, signal })

/**
 * The AI label of a film: the app's own, once a model made anything that is seen or heard in it. Its id comes from what the
 * film is made of and how, so the same film exported again is the same file, which the project holds once.
 */
export async function filmLabel(
  s: Session,
  cut: Cut,
  { format, captions, mark, range, size, quality }: Choice & Pick<Output, 'range' | 'size' | 'quality'>,
): Promise<string | undefined> {
  const { pictures, sounds } = exportMedia(playedCut(cut), range)
  const assets = pictures.flatMap(({ source }) => source?.asset ?? [])
  for (const sound of sounds) assets.push(sound.source.asset)
  const made = await s.labelOf(assets, { film: true })
  if (made === undefined) return undefined
  const id = createHash('sha256').update(JSON.stringify([cut, format, captions, mark]))
  if (range || size || quality) id.update(JSON.stringify({ range, size, quality }))
  return aiLabel(APP, id.digest('hex').slice(0, 32))
}

export function rendering(processes: ProcessSupervisor, owner: ProcessOwner): FilmRuntime['process'] {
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

type RuntimeParts = Pick<KernelParts, 'ffmpeg' | 'logs' | 'dataDir' | 'temp' | 'diskFloor' | 'accountNeeded'>
type FilmParts = RuntimeParts & Pick<KernelParts, 'current' | 'backends' | 'components' | 'library' | 'gateway' | 'live' | 'preferences'>

export function filmService({ ffmpeg, logs, dataDir, temp, diskFloor, accountNeeded }: RuntimeParts, processes: ProcessSupervisor) {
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
  async function studioMediaInfo(s: Session, asset: string, inspect = true): Promise<StudioMedia> {
    const path = await resolveAsset(s, inspect)(asset)
    if (!path) throw new KernelError('not-found', '找不到创作素材，请重新导入')
    if (isPictureAsset(asset)) return { kind: 'image', asset, ...(await pictureSize(path)) }
    const timing = await mediaTiming(path)
    if ((timing.trackKind ?? mediaKindOf(asset)) === 'audio' && timing.duration)
      return { kind: 'audio', asset, ...SOUND_STRIP, duration: timing.duration }
    const tools = await runtime(undefined, false).catch((error: unknown) => {
      if (error instanceof NoFfmpeg && error.state === 'uninstalled')
        throw new KernelError('unavailable', '请先在「引擎与平台」安装 FFmpeg，再读取视频信息')
      throw error
    })
    const found = await probe(tools, path)
    if (!found) throw new KernelError('invalid', '无法读取素材的时长，请检查文件')
    const { width, height, fps, duration, pictureEnd } = found
    if (!width && found.audio) return { kind: 'audio', asset, ...SOUND_STRIP, duration }
    if (!width || !height || !fps) throw new KernelError('invalid', '无法读取视频尺寸或帧率，请先转为标准帧率视频')
    const size = found.quarterTurn ? { width: height, height: width } : { width, height }
    return { kind: 'video', asset, ...size, fps, duration: pictureEnd > 0 ? pictureEnd : duration }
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
  return { runtime, room, inFolder, explained, start, studioMediaInfo }
}

/** Encode and inspect once. The caller owns the job, its scratch folder and the final record commit. */
export async function renderFilmRecord(
  s: Session,
  cut: Cut,
  output: Output,
  id: string,
  dir: string,
  runtime: FilmRuntime,
  room: (bytes?: number) => Promise<void>,
  { signal, progress }: FilmWork,
): Promise<FilmExport> {
  const { range, name = cut.name } = output
  const options = outputOf(cut, output)
  const label = await filmLabel(s, cut, output)
  const as = { ...options, label, mark: output.mark && label !== undefined }
  const rendered = await renderCut({ cut, dir, runtime, resolve: resolveAsset(s, false), ...as, signal, progress, room })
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
    name,
  }
  return {
    id,
    created: Date.now(),
    cutId: cut.id,
    name,
    video,
    stills,
    frames,
    fps: cut.fps,
    audio,
    black,
    warnings: rendered.inspection.warnings,
    ...(range && { range }),
    ...(options.quality && { quality: options.quality }),
    ...subtitles,
  }
}

export function filmRoutes(parts: FilmParts, processes: ProcessSupervisor) {
  const { current, backends, components, ffmpeg, library, dataDir, temp, diskFloor, gateway, live, preferences } = parts
  const { runtime, room, inFolder, explained, start, studioMediaInfo } = filmService(parts, processes)
  const propose = async <T extends object>(
    kind: 'finish' | 'compose',
    request: Omit<ArgsOut<typeof filmCalls.finishFilm>[0], 'operation'>,
    job: string,
    ctx: CallContext,
    run: (input: FinishInput, media: () => ReturnType<typeof creationMedia>) => Promise<T>,
  ) => {
    requireScope(ctx.principal, 'edit')
    const session = current()
    const account = accountOf(ctx.principal)
    const target = workOn(session, request, () => backends.info(account))
    if (!target) throw changed()
    const { cut, film, episode, media } = target
    const about = { id: job, kind, cut: cut.name, by: namedAccount(ctx.principal) }
    const check = () => {
      if (current() !== session || !target.holds()) throw changed()
    }
    const make = async ({ signal }: FilmWork, heard = (process: FilmRuntime['process']) => process) => {
      check()
      await room()
      let tools: Promise<FilmRuntime> | undefined
      const result = await inFolder(`${kind}-`, (dir) =>
        run(
          {
            cut,
            episode,
            entities: film.entities,
            dir,
            signal,
            room,
            resolve: resolveAsset(session),
            runtime: () => (tools ??= runtime(signal, false).then((found) => ({ ...found, process: heard(found.process) }))),
          },
          media,
        ),
      )
      signal.throwIfAborted()
      check()
      return { ...result, workedOn: { rev: session.bus.rev, cut } }
    }
    const why = `${kind === 'compose' ? '分析剪辑' : '处理剪辑'}失败，请检查素材与本机 FFmpeg`
    if (!gateway) return start(session, about, why, make).done
    const ms = (filmLength(playedCut(cut)) / cut.fps) * 1000
    return start(
      session,
      about,
      why,
      (at) => watched(at, ms, room, make),
      () => gateway.ask('filmTurn', {}),
    ).done
  }
  const routes: Handlers<typeof filmCalls> = {
    finishFilm(request, job, ctx) {
      return propose('finish', request, job, ctx, (input) => finishCut(input, request.operation))
    },
    composeFilm(request, job, ctx) {
      const { operation } = request
      const needsMedia =
        operation.type === 'reference' ||
        operation.type === 'broll' ||
        (operation.type === 'localize' && operation.lines.some((line) => line.audio))
      return propose('compose', request, job, ctx, (input, media) =>
        composeCut({ ...input, newId: randomUUID, media: needsMedia ? media() : [] }, operation),
      )
    },
    async checkFilm(output, ctx: Caller) {
      requireScope(ctx.principal, 'edit')
      const session = current()
      const cut = savedCut(session, output, backends.info(accountOf(ctx.principal)))
      const options = outputOf(cut, output)
      const resolve = resolveAsset(session, !!ctx.agent || ctx.install !== undefined)
      const signal = ctx.signal ?? workUnderWay.getStore()?.signal
      return explained(
        CHECK_MEDIA,
        async () => {
          const media = await preflightCut(cut, resolve, { ...options, signal })
          if (await belowFloor(dataDir, diskFloor)) media.errors.push({ code: 'room', message: DISK_FULL })
          if (media.errors.length) return media
          allowed(ctx)
          // Only the film tool can carry approval to install. A read_app check never does.
          const tools = await runtime(signal, ctx.install ?? !ctx.agent).catch((error: unknown) => {
            if (!(error instanceof NoFfmpeg)) throw error
            media.errors.push({ code: error.state, message: error.message })
            return null
          })
          if (!tools) return media
          return preflightCut(cut, resolve, { ...options, runtime: tools, signal })
        },
        signal,
      )
    },
    studioMediaInfo: (asset, ctx) => studioMediaInfo(current(), asset, !!ctx.agent),
    async filmHasSound(asset, fetch = false, ctx: Caller) {
      return explained(
        CHECK_MEDIA,
        async () => {
          const path = await resolveAsset(current(), !!ctx.agent || ctx.install !== undefined)(asset)
          if (!path) throw new KernelError('not-found', '找不到视频媒体')
          allowed(ctx)
          const tools = await runtime(ctx.signal, fetch && (ctx.install ?? !ctx.agent)).catch((error: unknown) => {
            if (fetch || !(error instanceof NoFfmpeg)) throw error
            return null
          })
          if (!tools) return null
          const source = await probe(tools, path, ctx.signal)
          if (!source) throw new KernelError('unavailable', '视频无法读取')
          return source.audio
        },
        ctx.signal,
      )
    },
    async cancelFilm(job, ctx) {
      await current().films.cancel(job, ctx.principal)
    },
    async transcribeFilmSound(request, job, ctx: Caller) {
      requireScope(ctx.principal, 'edit')
      requireScope(ctx.principal, 'run')
      if (ctx.remote) throw new KernelError('refused', '请在本机转写')
      const session = current()
      const { soundId, language } = request
      const now = () => savedCut(session, request, backends.info(accountOf(ctx.principal)))
      const speech = (cut: Cut) => {
        const { sounds, clips } = laidOut(cut)
        const sound = sounds.get(soundId)
        if (sound) return sound.drawn
        const clip = clips.get(soundId)
        if (clip?.source?.kind === 'video' && !clip.excluded && !detached(cut).has(soundId)) return clip
      }
      const cut = now()
      const sound = speech(cut)
      if (!sound?.source) throw new KernelError('not-found', '找不到这段声音')
      const { asset } = sound.source
      const track = 'track' in sound ? sound.track : 'picture'
      if (cut.locked.includes(track) || cut.locked.includes('captions')) throw new KernelError('refused', '轨道已锁定')
      const about = { id: job, kind: 'transcribe' as const, cut: cut.name, by: namedAccount(ctx.principal) }
      allowed(ctx)
      return start(session, about, '转写失败，请检查音频和 Whisper 模型', async (at) => {
        const signal = ctx.signal ? AbortSignal.any([at.signal, ctx.signal]) : at.signal
        const source = await resolveAsset(session, false)(asset)
        if (!source) throw new KernelError('not-found', '找不到音频文件')
        const using = () => {
          allowed(ctx)
          return runtime(signal, ctx.install)
        }
        const text = await transcribe({ source, sound, fps: cut.fps, language, models: library.dir, temp, signal, runtime: using })
        // The clip it is the sound of may play another version of its shot by now, which says something else.
        if (!equal(speech(now()), sound)) throw changed()
        return text
      }).done
    },
    async exportFilm(output, ctx) {
      requireScope(ctx.principal, 'edit')
      await explained(CHECK_MEDIA, room)
      const s = current()
      const { about, work, turn, check } = prepare(s, output, ctx)
      if (s.films.job?.kind === 'cache') {
        await s.films.yieldCache()
        check()
      }
      return s.films.start(about, work, turn).job
    },
  }

  function prepare(s: Session, output: Output, ctx: Caller, expected?: Cut) {
    const saved = () => savedCut(s, output, backends.info(accountOf(ctx.principal)))
    const cut = saved()
    if (expected && !equal(cut, expected)) throw changed()
    const { episodeId, captions, mark, range, name = cut.name } = output
    const options = outputOf(cut, output)
    const id = randomUUID()
    const of = { episodeId, cutId: cut.id, ...options, mark, ...(output.name && { name }) }
    const about = { id, kind: 'export' as const, cut: name, by: namedAccount(ctx.principal), output: of }
    const check = () => {
      if (current() !== s || !equal(saved(), cut)) throw changed()
    }
    const make = async ({ signal, progress }: FilmWork, heard = (process: FilmRuntime['process']) => process) => {
      if (expected) {
        // A different take may be showing by the time this export reaches the front of its batch.
        check()
        if (!ctx.stands?.()) throw new KernelError('refused', '审核模式已更改，请重新调用')
      }
      const tools = await runtime(signal, ctx.install)
      await inFolder('film-', async (dir) => {
        const used = { ...tools, process: heard(tools.process) }
        const record = await renderFilmRecord(s, cut, output, id, dir, used, room, { signal, progress })
        await keepRecord(s, episodeId, record)
        rememberFilmExport(s, episodeId, cut, captions, record)
      })
    }
    const frames = range ? range.end - range.start : filmLength(playedCut(cut))
    const filmMs = (frames / cut.fps) * 1000
    return {
      about,
      check,
      ...(gateway && { turn: () => gateway.ask('filmTurn', {}) }),
      work: (at: FilmWork) => explained(CHECK_MEDIA, () => (gateway ? watched(at, filmMs, room, make) : make(at)), at.signal),
    }
  }

  const render = {
    studioMediaInfo,
    async missing(signal?: AbortSignal) {
      try {
        await untilStopped(() => ffmpeg(false), signal)
        return null
      } catch (error) {
        if (!(error instanceof NoFfmpeg) || error.state !== 'uninstalled') throw error
        const bytes = gateway ? undefined : components.list().find((c) => c.id === 'ffmpeg')?.size
        return { name: 'FFmpeg', ...(bytes === undefined ? {} : { bytes }) }
      }
    },
    async preview(s: Session, cut: Cut, frames: number[], choice: Choice, ctx: Caller & { signal: AbortSignal }) {
      allowed(ctx)
      const tools = await runtime(ctx.signal, false)
      await room()
      const mark = choice.mark ?? preferences(accountOf(ctx.principal)).aiMark
      return explained(
        CHECK_MEDIA,
        () =>
          inFolder('stills-', async (dir) => {
            const marked = mark && (await filmLabel(s, cut, choice)) !== undefined
            const image = await preview(
              { cut, dir, runtime: tools, resolve: resolveAsset(s, true), ...choice, mark: marked, signal: ctx.signal },
              frames,
            )
            ctx.signal.throwIfAborted()
            return image
          }),
        ctx.signal,
      )
    },
    async export(checked: Checked[], ctx: Caller) {
      requireScope(ctx.principal, 'own')
      requireScope(ctx.principal, 'edit')
      await explained(CHECK_MEDIA, room)
      allowed(ctx)
      const s = current()
      if (s.films.job?.kind === 'cache') {
        await s.films.yieldCache()
        allowed(ctx)
        if (current() !== s) throw changed()
      }
      const defaultMark = preferences(accountOf(ctx.principal)).aiMark
      const entries = checked.map(({ output, expected }) => prepare(s, { ...output, mark: output.mark ?? defaultMark }, ctx, expected))
      const batch = s.films.batch(entries)
      live.filming(batch)
      return batch.jobs
    },
  }
  return { routes, render }
}
