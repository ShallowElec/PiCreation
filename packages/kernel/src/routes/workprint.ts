import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rm } from 'node:fs/promises'
import { publishArchive } from '../bundle'
import { join } from 'node:path'
import { equal } from '@picreation/core'
import { accountOf, namedAccount, requireScope } from '../auth'
import { freeName } from '../delivery'
import { NoFfmpeg } from '../film/ffmpeg'
import { checkHandoff, writeHandoff } from '../film/handoff'
import type { FilmWork } from '../film/jobs'
import { previewCache } from '../film/previewCache'
import type { FilmRuntime } from '../film/render'
import { watched } from '../film/watched'
import { seenSince } from '../filmWatch'
import { jailed } from '../jail'
import type { KernelParts } from '../parts'
import type { ProcessSupervisor } from '../processes'
import type { workprintCalls } from '../shared/calls/workprint'
import { cleanName } from '../shared/delivery'
import { messageOf } from '../shared/reason'
import { KernelError, type ArgsOut, type CallContext, type Handlers } from '../shared/rpc'
import { filmLength, playedCut } from '../shared/timeline'
import type { PreparedDownloads } from './delivery'
import { filmLabel, filmService, resolveAsset, savedCut } from './film'

type Target = Omit<ArgsOut<typeof workprintCalls.checkHandoff>[0], 'options'>
type JobInput = FilmWork & { dir: string; runtime: () => Promise<FilmRuntime> }

export function workprintRoutes(
  parts: KernelParts,
  processes: ProcessSupervisor,
  prepared: PreparedDownloads,
): Handlers<typeof workprintCalls> {
  const { current, backends, gateway } = parts
  const { runtime, room, explained, start, inFolder } = filmService(parts, processes)
  const cacheRoot = join(parts.dataDir, 'film-cache')

  function snapshot(request: Target, ctx: CallContext) {
    requireScope(ctx.principal, 'own')
    requireScope(ctx.principal, 'edit')
    const session = current()
    const by = namedAccount(ctx.principal)
    const changed = () => new KernelError('conflict', '剪辑已更改，请重新检查')
    const latest = () => savedCut(session, request, backends.info(accountOf(ctx.principal)))
    const cut = latest()
    // Only the cut is packed or cached, so nothing else in the project stops either.
    const check = () => {
      if (current() !== session || !equal(latest(), cut)) throw changed()
    }
    if (!seenSince(session.bus, request.rev, cut)) throw changed()
    const resolve = resolveAsset(session)
    function schedule<T>(kind: 'cache' | 'handoff', id: string, heavy: boolean, work: (input: JobInput) => Promise<T>) {
      const make = ({ signal, progress }: FilmWork, heard = (process: FilmRuntime['process']) => process) => {
        check()
        if (heavy && kind === 'cache' && session.runs.states().some((run) => run.state !== 'failed'))
          throw new KernelError('conflict', '正在生成素材，请在生成结束后建立预览缓存')
        let tools: Promise<FilmRuntime> | undefined
        const run = (dir: string) =>
          work({
            dir,
            signal,
            progress,
            runtime: () => (tools ??= runtime(signal, false).then((found) => ({ ...found, process: heard(found.process) }))),
          })
        return heavy ? inFolder(`${kind}-`, run) : run('')
      }
      const about = { id, kind, cut: cut.name, by }
      const why = kind === 'cache' ? '预览缓存失败，请检查素材、可用空间和 FFmpeg' : '打包失败，请检查素材和保存位置'
      if (!gateway || !heavy) return start(session, about, why, make).done
      const ms = (1000 * filmLength(playedCut(cut))) / cut.fps
      return start(
        session,
        about,
        why,
        (at) => watched(at, ms, room, make),
        () => gateway.ask('filmTurn', {}),
      ).done
    }
    return { session, cut, resolve, check, schedule }
  }

  return {
    async filmCache(request, id, ctx) {
      const { session, cut, resolve, check, schedule } = snapshot(request, ctx)
      const { action } = request
      const input = { project: session.project.dir, cacheRoot, base: parts.base, cut, resolve, room, action }
      if (action.type === 'status') {
        return explained('无法读取预览缓存', async () => {
          const signal = new AbortController().signal
          const state = await previewCache({ ...input, dir: '', signal, runtime: () => runtime(signal, false), progress: () => {} })
          check()
          return state
        })
      }
      return schedule('cache', id, action.type === 'proxy' || action.type === 'render', async (job) => {
        const result = await previewCache({ ...input, ...job })
        job.signal.throwIfAborted()
        check()
        return result
      })
    },
    async checkHandoff(request, ctx) {
      const { cut, resolve, check } = snapshot(request, ctx)
      const { options } = request
      return explained('无法检查交付文件，请检查素材', async () => {
        let tools: FilmRuntime | undefined, missing: string | undefined
        if (options.reference || options.stems?.length) {
          try {
            tools = await runtime(undefined, false)
          } catch (error) {
            if (!(error instanceof NoFfmpeg)) throw error
            missing = error.message
          }
        }
        const report = await checkHandoff({ cut, resolve, options, ...(tools && { runtime: tools }) })
        check()
        if (missing) report.errors.push(`${missing}，请先安装或连接后再导出参考片和分轨声音`)
        return report
      })
    },
    async handoffFilm(request, id, ctx) {
      const { session, cut, resolve, check, schedule } = snapshot(request, ctx)
      const { options } = request
      if (!options.otio && !options.project && !options.reference && !options.stems?.length && !options.subtitles)
        throw new KernelError('invalid', '请选择交付内容')
      const folder = request.folder === undefined ? undefined : await jailed(ctx.principal, request.folder)
      return schedule('handoff', id, true, async (job) => {
        const { signal } = job
        await room()
        const label = options.reference ? await filmLabel(session, cut, { captions: 'burn', format: 'mp4', mark: true }) : undefined
        return filmZip(parts, prepared, ctx, folder, signal, check, `${cleanName(cut.name)} 交付包`, (send) =>
          writeHandoff({ ...job, cut, resolve, options, version: parts.version, room, ...(label !== undefined && { label }) }, send),
        )
      })
    },
  }
}

/** Publish only a complete ZIP of the approved snapshot, either inside the person's folder or as a private download. */
export async function filmZip(
  parts: KernelParts,
  prepared: PreparedDownloads,
  ctx: CallContext,
  folder: string | undefined,
  signal: AbortSignal,
  check: () => void,
  base: string,
  write: (send: (chunk: Uint8Array) => Promise<void>) => Promise<void>,
) {
  const pack = async (path: string) => {
    const file = await open(path, 'wx', 0o600)
    try {
      await write(async (chunk) => {
        signal.throwIfAborted()
        await file.writeFile(chunk)
      })
      await file.sync()
    } finally {
      await file.close()
    }
    signal.throwIfAborted()
    check()
  }
  if (folder) {
    await mkdir(folder, { recursive: true })
    return parts.unfinished.in(folder, async (temporary) => {
      await pack(temporary)
      const name = `${await freeName(folder, base, 'zip')}.zip`
      const path = join(folder, name)
      signal.throwIfAborted()
      check()
      await publishArchive(temporary, path)
      return { name, path }
    })
  }
  const session = parts.current()
  const name = `${base}.zip`
  const path = join(parts.temp, `picreation-handoff-${randomUUID()}.zip`)
  const remove = () =>
    rm(path, { force: true }).catch((error: unknown) => parts.logs.add('kernel', 'warn', `could not clear a handoff: ${messageOf(error)}`))
  try {
    await pack(path)
    const download = prepared.add(
      {
        name,
        type: 'application/zip',
        account: accountOf(ctx.principal),
        available: () => !session.closed,
        async send(send) {
          for await (const chunk of createReadStream(path)) await send(chunk as Uint8Array)
        },
      },
      () => void remove(),
    )
    return { name, download }
  } catch (error) {
    await remove()
    throw error
  }
}
