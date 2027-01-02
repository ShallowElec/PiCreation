/**
 * A film export in the page: the project's job in the kernel (`State.filmJob`), which goes on whatever the page shows,
 * and the record it leaves in the film.
 */
import type { ProjectDocument } from '@picreation/core'
import { OWNER } from '@picreation/kernel/shared/calls/worker'
import { readFilm } from '@picreation/kernel/shared/film'
import { filmUnderWay, type FilmJob } from '@picreation/kernel/shared/filmExport'
import * as act from '../actions'
import { ACTION_MS } from '../actions/projects'
import { api } from '../bridge'
import { saveHere, serverSaves } from '../shell'
import { projectKey, type State, type Store } from '../store'
import { keep, toast, type ToastAction } from '../toast'

/** The export under way, whoever started it, or waiting for others on its server. */
export const exportUnderWay = ({ filmJob }: State): FilmJob | null => (filmJob?.kind === 'export' && filmUnderWay(filmJob) ? filmJob : null)

export function hearHandoffs() {
  api.on('handoff', ({ download, name }) => {
    keep(
      toast(`小派已打包「${name}」，请在 10 分钟内保存`, 10 * 60_000, {
        label: '保存交付包',
        run: () => {
          if (serverSaves) void saveHere(download, false).catch(act.failed)
          else act.download(download, name)
        },
      }),
    )
  })
}

/** Whether the page's person started `job`, on whichever page: they alone may stop it. */
export const mayCancel = ({ principal }: State, job: FilmJob): boolean => job.by.id === (principal.account ?? OWNER.id)

/** Export ids belong to an episode. Without that episode, never guess between matching records. */
export function exportRecord(doc: ProjectDocument, id: string, episodeId?: string) {
  const { film } = readFilm(doc.nodes)
  let match
  for (const episode of film.episodes) {
    if (episodeId !== undefined && episode.id !== episodeId) continue
    const record = episode.exports.find((item) => item.id === id)
    if (!record) continue
    if (match) return
    match = { film, episode, record }
    if (episodeId !== undefined) break
  }
  return match
}

/** Starts an export again as `job` was asked for, of its cut as the project has it by now. */
async function again(store: Store, { output }: FilmJob): Promise<void> {
  const { documentId, doc } = store.state
  const episode = readFilm(doc.nodes).film.episodes.find(({ id }) => id === output?.episodeId)
  const cut = episode?.cuts.find(({ id }) => id === output?.cutId)
  if (!output || !cut) toast('剪辑已删除')
  else {
    const { cutId: _cutId, ...request } = output
    await api.exportFilm({ documentId, cut, ...request }).catch(act.failed)
  }
}

/**
 * Tells how each export of the page's person ended unless the export dialog does, and until they close it, as an export
 * takes long enough to leave the screen for. 查看 shows its record over whatever they are at by then. One that failed or
 * was interrupted while no page could tell is told as the page loads, once on the device `storage` is of, which keeps
 * the last one told in each project.
 */
export function followExports(store: Store, storage: Pick<Storage, 'getItem' | 'setItem'> | undefined): void {
  const told = () => projectKey('toldExport', store.state)
  const say = (text: string, action?: ToastAction, detail?: string) => keep(toast(text, ACTION_MS, action, detail))
  const retry = (job: FilmJob): ToastAction => ({ label: '重试', run: () => void again(store, job) })
  const tell = (job: FilmJob) => {
    try {
      storage?.setItem(told(), job.id)
    } catch (error) {
      console.warn('[exports] could not remember the last notification:', error)
    }
    const { exportDialog, place } = store.state
    if (exportDialog && !exportDialog.record && place.place === 'canvas') return
    // Its cut is in the project open before.
    if (job.state === 'interrupted') say(`导出「${job.cut}」已中断`)
    else if (job.error !== undefined) say(`导出「${job.cut}」失败：${job.error}`, retry(job), job.detail)
    else if (job.state === 'done')
      say(`已导出「${job.cut}」`, {
        label: '查看',
        run: () => {
          const record = exportRecord(store.state.doc, job.id)?.record
          if (record) store.set({ exportDialog: { record } })
          else toast('导出记录已删除')
        },
      })
  }
  const last = store.state.filmJob
  const wrong = last?.kind === 'export' && (last.state === 'failed' || last.state === 'interrupted')
  if (wrong && mayCancel(store.state, last) && storage?.getItem(told()) !== last.id) tell(last)
  let underWay = exportUnderWay(store.state)
  store.subscribe(() => {
    const before = underWay
    underWay = exportUnderWay(store.state)
    if (!before || underWay?.id === before.id || !mayCancel(store.state, before)) return
    const job = store.state.filmJob
    // A kernel that started anew knows of no export, nor does the dialog.
    if (!job) say(`导出「${before.cut}」已中断`, retry(before))
    // An interrupted one is told by the page this one reloads into, as another project has opened.
    else if (job.id === before.id && job.state !== 'interrupted') tell(job)
  })
}
