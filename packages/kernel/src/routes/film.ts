/** Encode a saved cut. Pictures, audio and inspection frames never pass through the RPC as bytes or file paths. */
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { equal } from '@picreation/core'
import { preflightCut, renderCut, type FilmRuntime } from '../film/render'
import type { KernelParts } from '../parts'
import { runSpecSchema, type ProcessSupervisor } from '../processes'
import type { Session } from '../session'
import type { filmCalls } from '../shared/calls/film'
import { activeCut, activeEpisode, filmSchema, replaceEpisode, type FilmExport } from '../shared/film'
import { FILM } from '../shared/nodeTypes'
import { KernelError, type ArgsOut, type Handlers } from '../shared/rpc'
import type { FilmSource } from '../shared/timeline'

type Output = ArgsOut<typeof filmCalls.exportFilm>[0]

function savedCut(s: Session, output: Output) {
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

export function filmRoutes({ current, components, emit }: KernelParts, processes: ProcessSupervisor): Handlers<typeof filmCalls> {
  let running: { job: string; client: string | undefined; controller: AbortController } | undefined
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
      const media = await preflightCut(output.cut, resolve)
      if (media.errors.length) return media
      const { encoders } = await runtime()
      return preflightCut(output.cut, resolve, { format: output.format, encoders })
    },
    cancelFilm(job, ctx) {
      if (!running || running.job !== job || running.client !== ctx.client) throw new KernelError('not-found', '未找到导出任务')
      running.controller.abort()
    },
    async exportFilm(output, job, ctx) {
      const s = current()
      savedCut(s, output)
      if (running) throw new KernelError('conflict', '正在导出')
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
