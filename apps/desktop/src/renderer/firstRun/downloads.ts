/** The same download, whether followed on the empty canvas or on the picture waiting for it. */
import type { BackendSummary, EnvInfo } from '@picreation/kernel/shared/api'
import { entryFor, type DownloadGroup, type LibraryEntry } from '@picreation/kernel/shared/models'
import { engineState, envsOf, ownMachine, type LocalStart } from '@picreation/kernel/shared/standing'
import type { LibraryItem } from '@picreation/plugin-api'
import * as act from '../actions'
import { api } from '../bridge'
import { uses } from '../chrome/settings/Components'
import { retryFor } from '../chrome/settings/libraryRow'
import { bytes } from '../chrome/settings/primitives'
import { cancelledFile, forStarter } from '../state/workspace'
import { holds, type State } from '../store'

export const mayDownload = (s: Pick<State, 'principal' | 'server'>) => holds(s, 'admin') && s.server?.role !== 'member'

/** A failed model can keep part of the file on disk. An engine and its environment use the app's disk, not this one. */
export function modelBytes(item: LibraryItem): number | undefined {
  if (item.size === undefined) return
  return item.size - Math.round(item.size * (item.progress?.fraction ?? 0))
}

/** A retry on a picture or a tool no longer has the empty canvas's disk reading. */
export async function checkRoom(size: number): Promise<void> {
  const { free } = await api.libraryDisk()
  if (size > free) throw new Error(`磁盘空间不足：需要 ${bytes(size)}，只剩 ${bytes(free)}`)
}

type Pace = Pick<DownloadGroup, 'etaSeconds' | 'bytesPerSecond'>

/**
 * Some tools report only a fraction. Use the queue's measurement only for a single local transfer with the same
 * name, size and byte count. This is display evidence, never the ID to act on: only the library knows that.
 */
export function toolProgress(item: LibraryItem, downloads: readonly DownloadGroup[] | undefined): Pace | undefined {
  const { progress, size } = item
  if (!downloads || !size || !progress || progress.etaSeconds !== undefined || progress.bytesPerSecond === 0) return progress
  const received = Math.round(size * progress.fraction)
  if (!received || received >= size) return progress
  let match: DownloadGroup | undefined
  for (const g of downloads) {
    if (g.name !== item.name || g.size !== size || g.bytes !== received || !ownMachine(g) || g.upload || g.starter) continue
    if (match || g.state !== 'running' || cancelled(g) || paused(g)) return progress
    match = g
  }
  return match ?? progress
}

/** Parallel transfers finish with the slowest. A queue position, a stall or one unknown time leaves the total unknown. */
export function paceOf(progress: readonly (Pace | undefined)[]) {
  let left: number | undefined = 0
  let speed = 0
  for (const p of progress) {
    const eta = p?.etaSeconds
    const rate = p?.bytesPerSecond
    if (rate !== undefined && rate > 0 && Number.isFinite(rate)) speed += rate
    if (eta === undefined || !Number.isFinite(eta) || eta <= 0 || rate === 0) left = undefined
    else if (left !== undefined) left = Math.max(left, eta)
  }
  return { etaSeconds: left || undefined, bytesPerSecond: speed || undefined }
}

export type Transfer =
  | { state: 'paused' | 'cancelled' | 'restart' | 'done' }
  | { state: 'downloading' | 'installing'; fraction: number | undefined; pace?: ReturnType<typeof paceOf> }
  | {
      state: 'failed'
      engine: boolean
      word: '安装失败' | '下载失败' | '启用失败' | '更新失败'
      problem: string | undefined
      detail?: string | undefined
      size?: number | undefined
      /** Recheck the same item after the disk read: it may have been cancelled or resumed elsewhere. */
      retry(state: State): Promise<unknown>
    }

/** A group resume also resumes paused parts and withdraws a pending cancellation. Neither belongs in a retry. */
const cancelled = (g: DownloadGroup) => g.cancelPending || act.downloads.cancelled(g.id) || cancelledFile(g)
const paused = (g: DownloadGroup) => g.state === 'paused' || g.parts.some((p) => p.state === 'paused')
const resumable = (g: DownloadGroup) => g.state === 'failed' && !cancelled(g) && !paused(g)

export function planTransfer(
  plan: string,
  downloads: readonly DownloadGroup[],
  env: EnvInfo | undefined,
  offer?: { models: LibraryEntry[]; page: string; size: number | undefined },
  earlier?: readonly string[],
): Transfer | undefined {
  const files = downloads.filter((d) => forStarter(d, plan))
  // A final cancellation is history for a new offer. Until then the queue alone can undo it.
  for (const d of files) {
    if (d.cancelPending) return { state: 'cancelled' }
    if (offer && d.state === 'cancelled') continue
    if (cancelledFile(d, earlier) || (d.state !== 'cancelled' && act.downloads.cancelled(d.id))) return { state: 'cancelled' }
  }
  if (files.some(paused)) return { state: 'paused' }
  // Neither a shared environment nor a completed history entry means that this model is here. When offering a new
  // start, ask explicitly for a download if the file is gone. A picture already waiting never starts it again.
  if (offer && files.every((d) => d.state === 'done' || d.state === 'cancelled')) {
    const held =
      files.some((d) => d.path && entryFor(offer.models, d.path)) ||
      offer.models.some(
        (m) =>
          m.path &&
          m.kind === 'model' &&
          m.format === 'folder' &&
          m.source.page &&
          (m.source.page === offer.page || files.some((d) => d.page === m.source.page)),
      )
    if (!held) return files.some((d) => d.state === 'cancelled') ? { state: 'restart' } : undefined
  }
  if (env?.state === 'failed')
    return {
      state: 'failed',
      engine: true,
      word: '安装失败',
      problem: env.problem,
      detail: env.detail,
      size: 0,
      retry: async ({ envs }) => {
        if (envs.some((e) => e.plugin === env.plugin && e.id === env.id && e.state === 'failed')) await api.envInstall(env.plugin, env.id)
      },
    }
  const lost = files.find(resumable)
  if (lost) {
    const size = lost.size ?? offer?.size
    return {
      state: 'failed',
      engine: false,
      word: '下载失败',
      problem: lost.problem,
      size: size === undefined ? undefined : Math.max(0, size - lost.bytes),
      retry: async ({ downloads }) => {
        if (downloads.downloads.some((d) => d.id === lost.id && d.starter === plan && resumable(d)))
          await api.resumeDownload(lost.id, { starter: plan })
      },
    }
  }
  const moving = files.filter((g) => g.state !== 'done' && g.state !== 'cancelled')
  if (moving.length) {
    const size = moving.reduce((sum, g) => sum + (g.size ?? 0), 0)
    return {
      state: 'downloading',
      fraction: moving.every((g) => g.size !== undefined) && size > 0 ? moving.reduce((sum, g) => sum + g.bytes, 0) / size : undefined,
      pace: paceOf(moving.map((g) => (g.state === 'running' ? g : undefined))),
    }
  }
  if (env?.state === 'installing') return { state: 'installing', fraction: env.progress?.fraction }
  if (offer || files.some((d) => d.state === 'done')) return { state: 'done' }
}

/** A busy engine and one still fetching its runtime have not failed, even if their problem names what they lack. */
export function startupProblem(s: State, at: BackendSummary | undefined) {
  if (!at?.problem || engineState(at, envsOf(at, s.envs)) !== 'failed') return
  if (!s.components.some((c) => c.state === 'downloading' && uses(s.contributions.entries, at, c))) return at.problem
}

/** Keep the library's distinction between installing a build and activating a build that is already there. */
export function localTransfer({ engine, model, backend }: LocalStart): Transfer | undefined {
  const items: LibraryItem[] = model ? [engine, model] : [engine]
  for (const item of items) {
    const method = retryFor(item)
    if (method)
      return {
        state: 'failed',
        engine: item === engine,
        word: method === 'use' ? '启用失败' : item.state === 'update' ? '更新失败' : item === engine ? '安装失败' : '下载失败',
        problem: item.problem,
        detail: item.detail,
        size: item === engine ? 0 : modelBytes(item),
        retry: async (s) => {
          const current = s.backend.backends.find((b) => b.id === backend.id)?.library?.items.find((i) => i.id === item.id)
          if (current && current.state === item.state && retryFor(current) === method) await api.libraryCall(method, [item.id], backend.id)
        },
      }
  }
  const moving = items.filter((i) => i.state === 'downloading')
  if (moving.some((i) => i.paused)) return { state: 'paused' }
  if (moving.length)
    return {
      state: model?.state === 'downloading' ? 'downloading' : 'installing',
      fraction: (model?.state === 'downloading' ? model : engine).progress?.fraction,
      pace: paceOf(moving.map((i) => i.progress)),
    }
}
