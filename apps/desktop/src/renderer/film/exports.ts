/**
 * A film export in the page: the project's job in the kernel (`State.filmJob`), which goes on whatever the page shows,
 * and the record it leaves in the film.
 */
import type { ProjectDocument } from '@picreation/core'
import { OWNER } from '@picreation/kernel/shared/calls/worker'
import { filmSchema, type Film, type FilmExport } from '@picreation/kernel/shared/film'
import type { FilmJob } from '@picreation/kernel/shared/filmExport'
import { FILM } from '@picreation/kernel/shared/nodeTypes'
import * as act from '../actions'
import { ACTION_MS } from '../actions/projects'
import { api } from '../bridge'
import type { State, Store } from '../store'
import { keep, toast, type ToastAction } from '../toast'

/** The export under way, whoever started it. */
export const exportUnderWay = ({ filmJob }: State): FilmJob | null =>
  filmJob?.kind === 'export' && filmJob.state === 'running' ? filmJob : null

/** Whether the page's person started `job`, on whichever page: they alone may stop it. */
export const mayCancel = ({ principal }: State, job: FilmJob): boolean => job.by.id === (principal.account ?? OWNER.id)

const filmIn = (doc: ProjectDocument): Film | undefined => filmSchema.safeParse(doc.nodes[FILM]?.params).data

/** The record export `id` left, of whichever episode; none while it runs, or once its step is undone. */
export const exportRecord = (doc: ProjectDocument, id: string): FilmExport | undefined =>
  filmIn(doc)
    ?.episodes.flatMap((episode) => episode.exports)
    .find((record) => record.id === id)

/** Starts an export again as `job` was asked for, of its cut as the project has it by now. */
async function again(store: Store, { output }: FilmJob): Promise<void> {
  const { documentId, doc } = store.state
  const episode = filmIn(doc)?.episodes.find(({ id }) => id === output?.episodeId)
  const cut = episode?.cuts.find(({ id }) => id === output?.cutId)
  if (!output || !cut) toast('剪辑已删除')
  else {
    const { episodeId, format, captions, mark } = output
    await api.exportFilm({ documentId, episodeId, cut, format, captions, mark }).catch(act.failed)
  }
}

/** Where a device keeps which export's end it told last, by id. */
const TOLD = 'picreation.toldExport'

/**
 * Tells how each export of the page's person ended unless the export dialog does, and until they close it, as an export
 * takes long enough to leave the screen for. 查看 shows its record over whatever they are at by then. One that failed or
 * was interrupted while no page could tell is told as the page loads, once on the device `storage` is of.
 */
export function followExports(store: Store, storage: Pick<Storage, 'getItem' | 'setItem'>): void {
  const say = (text: string, action?: ToastAction) => keep(toast(text, ACTION_MS, action))
  const retry = (job: FilmJob): ToastAction => ({ label: '重试', run: () => void again(store, job) })
  const tell = (job: FilmJob) => {
    storage.setItem(TOLD, job.id)
    const { exportDialog, place } = store.state
    if (exportDialog && !exportDialog.record && place.place === 'canvas') return
    // Its cut is in the project open before.
    if (job.state === 'interrupted') say(`导出「${job.cut}」已中断`)
    else if (job.error !== undefined) say(`导出「${job.cut}」失败：${job.error}`, retry(job))
    else if (job.state === 'done')
      say(`已导出「${job.cut}」`, {
        label: '查看',
        run: () => {
          const record = exportRecord(store.state.doc, job.id)
          if (record) store.set({ exportDialog: { record } })
          else toast('导出记录已删除')
        },
      })
  }
  const last = store.state.filmJob
  const wrong = last?.kind === 'export' && (last.state === 'failed' || last.state === 'interrupted')
  if (wrong && mayCancel(store.state, last) && storage.getItem(TOLD) !== last.id) tell(last)
  let running = exportUnderWay(store.state)
  store.subscribe(() => {
    const before = running
    running = exportUnderWay(store.state)
    if (!before || running?.id === before.id || !mayCancel(store.state, before)) return
    const job = store.state.filmJob
    // A kernel that started anew knows of no export, nor does the dialog.
    if (!job) say(`导出「${before.cut}」已中断`, retry(before))
    // An interrupted one is told by the page this one reloads into, as another project has opened.
    else if (job.id === before.id && job.state !== 'interrupted') tell(job)
  })
}
