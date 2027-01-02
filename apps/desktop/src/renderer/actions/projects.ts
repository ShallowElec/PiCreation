/**
 * What a project's menu does to it, and bringing a project file in. A step that can be taken back says so in a toast with
 * 撤销; a failure is the caller's to show.
 *
 * Opening a project loads the page anew with it when the kernel hears `project`; on a server, where each project has a
 * page of its own, the kernel answers that page's address instead (`Navigation`), and this page goes there.
 */
import type { ImportReport, Navigation, ProjectSummary } from '@picreation/kernel/shared/api'
import { BUNDLE_EXTENSION, EXPORTING_NOW } from '@picreation/kernel/shared/calls/bundle'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { api, randomId, uploadProject } from '../bridge'
import { bytes } from '../chrome/settings/primitives'
import { dropHomeProject, homeOrganizationKey } from '../home/home'
import { loadPage } from '../reload'
import { pickPath, serverPath, serverShell, shell } from '../shell'
import { browserStorage } from '../state/persistence'
import { dropStart, reloadAfter, removeNext, type Store, type ToRemove } from '../store'
import { keep as keepToast, toast } from '../toast'
import { saveToOpen } from '../unsaved'
import { wordsOf } from '../../shared/failure'
import { allSaved, failed, Stays } from './commands'
import { chooseFile, download } from './files'

type Listed = Pick<ProjectSummary, 'dir' | 'name' | 'open'>
type Named = Pick<ProjectSummary, 'dir' | 'name'>

/** How long a toast with a button stays: long enough to read it and reach the button. */
export const ACTION_MS = 8000

/** Where the report of an import waits, across the reload, for the page of the project it opened. */
const IMPORTED = 'picreation.imported'

/** Keeps `report` for the page that loads next; without storage that page cannot show it, but the import stands. */
function keep(report: ImportReport): void {
  try {
    sessionStorage.setItem(IMPORTED, JSON.stringify(report))
  } catch (error) {
    console.warn('[projects] could not keep the import report for the next page:', error)
  }
}

/**
 * What is done at once before another project opens from this page, as the page that then loads would undo or lose it: a
 * project still waiting out its 撤销 comes off the list, a new picture being written is kept (`beforeOpening`), and a
 * browser has the file it asked for.
 */
const unfinished = new Set<() => Promise<void>>()

const finishNow = () => Promise.all([...unfinished].map((finish) => finish()))

/** Has this page ready for another project to open, with nothing left that only it knows of but what the person gives up. */
async function readyToOpen(): Promise<void> {
  if (!(await saveToOpen())) throw new Stays()
  await finishNow()
}

/** Has every way from this page to another project wait for `finish` first, until what it returns is called. */
export function beforeOpening(finish: () => Promise<void>): () => void {
  unfinished.add(finish)
  return () => void unfinished.delete(finish)
}

/** On a server this page can still save while the other project opens. Locally the project event owns the reload. */
async function go<T extends Navigation | ImportReport | null>(call: Promise<T>, prepare?: (answer: T) => void): Promise<void> {
  reloadAfter(call, prepare)
  const answer = await call
  if (!answer?.navigate) return
  if (!(await saveToOpen())) throw new Stays()
  prepare?.(answer)
  loadPage(answer.navigate)
}

/**
 * Opens the first project of `dirs` that opens, which one another copy of the app has open does not, else a new one.
 * None does while the one to remove cannot be left (`unavailable`), as the person was just asked.
 */
async function openAny(dirs: readonly string[]): Promise<Navigation | null> {
  for (const dir of dirs)
    try {
      return await api.openProject(dir)
    } catch (error) {
      if (error instanceof KernelError && error.code === 'unavailable') throw error
      console.warn(`[projects] could not open ${dir} in place of the project to remove:`, error)
    }
  return api.newProject()
}

/**
 * Imports a project file and waits for it, keeping its report for the page that then loads anew with the project, once
 * what this page has unfinished is done.
 */
async function opened(importing: () => Promise<ImportReport>): Promise<void> {
  await readyToOpen()
  await go(importing(), keep)
}

/** Imports a project file, one dropped on the page or one on the kernel's machine. */
async function importFrom(source: { file: File } | { path: string }): Promise<void> {
  const from = 'file' in source ? { upload: await uploadProject(source.file) } : source
  await opened(() => api.importProject(from))
}

let report: ImportReport | null | undefined

/** The report of the import that loaded this page, read once and then forgotten by storage; null for any other load. */
export function importedReport(): ImportReport | null {
  if (report !== undefined) return report
  try {
    const text = sessionStorage.getItem(IMPORTED)
    sessionStorage.removeItem(IMPORTED)
    report = text ? (JSON.parse(text) as ImportReport) : null
  } catch (error) {
    console.warn('[projects] could not read the import report:', error)
    report = null
  }
  return report
}

/** A project this window has the kernel export into a folder, by a `job` of its own (`exportProject`). */
interface Exporting {
  job: string
  folder: string
  dir: string
  name: string
}

/** Where a window keeps those under way, for the page that loads next. */
const EXPORTING = 'picreation.exporting'
const underExport = () => JSON.parse(sessionStorage.getItem(EXPORTING) ?? '[]') as Exporting[]

/**
 * Has the kernel export as `asked`, or go on with it if a page asked before, and says how that ended. A page that goes
 * meanwhile, however it is loaded anew, never hears (`bridge.ts`), so the export is the next page's to hear.
 */
async function exported(asked: Exporting): Promise<void> {
  const keepWith = (...now: Exporting[]) =>
    sessionStorage.setItem(EXPORTING, JSON.stringify([...underExport().filter(({ job }) => job !== asked.job), ...now]))
  try {
    keepWith(asked)
  } catch (error) {
    keepToast(toast(`未能保存「${asked.name}」的导出记录，请检查浏览器存储后重试`, ACTION_MS, undefined, wordsOf(error).message))
    return
  }
  const { name, ...given } = asked
  try {
    const { path } = await api.exportProject(given)
    if (path) toast(`已导出「${name}」`, ACTION_MS, { label: '在文件夹中显示', run: () => void shell?.reveal(path).catch(failed) })
  } catch (error) {
    console.error(error)
    // Stays until closed: who takes the project for exported may delete it.
    const { message, detail } = wordsOf(error)
    keepToast(toast(`导出「${name}」失败：${message}`, ACTION_MS, undefined, detail))
  } finally {
    try {
      keepWith()
    } catch (error) {
      keepToast(toast(`未能清除「${name}」的导出记录，重新打开后可能再次收到通知`, ACTION_MS, undefined, wordsOf(error).message))
    }
  }
}

/** Hears out the exports the page before this one asked for. */
export function hearExports(): void {
  if (!browserStorage('sessionStorage')) return
  for (const asked of underExport()) void exported(asked)
}

export const projects = {
  async open(dir: string): Promise<void> {
    await readyToOpen()
    await go(api.openProject(dir))
  },

  /**
   * Opens the listed project `gone`, whose folder is gone, in `dir`, where the person says it is now. `followed` hears
   * how it is listed there, for what the page keeps about it by its key, before the page that then loads anew reads
   * that; not when the kernel opened another project instead (`openProject`).
   */
  async locate(gone: string, dir: string, followed: (now: ProjectSummary) => void): Promise<void> {
    await readyToOpen()
    const locating = (async () => {
      const before = new Set((await api.listProjects()).map((p) => p.dir))
      const answer = await api.openProject(dir, gone)
      const listed = await api.listProjects()
      // On a server this page's own project stays the open one.
      const now = listed.find((p) => (answer ? !before.has(p.dir) : p.open))
      if (now && !listed.some((p) => p.dir === gone)) followed(now)
      return answer
    })()
    await go(locating)
  },

  /** Opens a new project; `prepare` hears where it is once the page that then loads anew with it is certain to. */
  async create(prepare?: (answer: Navigation | null) => void): Promise<void> {
    await readyToOpen()
    await go(api.newProject(), prepare)
  },

  async rename(store: Store, p: Listed, name: string): Promise<void> {
    await api.renameProject(name, p.dir)
    if (p.open) store.set({ project: { ...store.state.project, name } })
  },

  /**
   * The desktop app asks for a folder to write the file into; a browser downloads it. The open project is exported with
   * what was just made here in it, such as a stroke still being stored.
   */
  async export({ dir, name, open }: Listed): Promise<void> {
    const ready = () => (open ? allSaved('导出') : Promise.resolve(true))
    if (!shell) {
      const fetched = ready().then(async (all) => {
        const { download: url } = all ? await api.exportProject({ dir }) : {}
        if (url) download(url)
      })
      // Where it fails nothing opens either, once: the next page would not show why.
      return fetched.finally(beforeOpening(() => fetched))
    }
    const folder = await shell.pickPath('folder', '导出到哪个文件夹')
    if (folder && (await ready())) await exported({ job: randomId(), folder, dir, name })
  },

  /**
   * Deletes the open project, or takes it off the list, which only one that is not open can be: the kernel opens the
   * first of `others`, the folders of other projects, that opens, else a new one, and the page that loads for that one
   * removes this one (`State.toRemove`).
   */
  async removeOpen(project: ToRemove, others: readonly string[]): Promise<void> {
    if (!browserStorage('sessionStorage')) throw new Error('请先打开其他项目，再从首页移除此项目')
    // As the kernel would refuse once another had opened in its place, for nothing.
    if (!project.forget && underExport().some(({ dir }) => dir === project.dir)) throw new Error(EXPORTING_NOW)
    // Deleted, it takes what is not saved along.
    await (project.forget ? readyToOpen() : finishNow())
    await go(openAny(others), () => removeNext(project))
  },

  /**
   * Moves the project to the trash, what this browser keeps by its folder going with it, as a new project may get that;
   * `listed` lists the projects again, after the move and after 撤销.
   */
  async trash(store: Store, p: Named & Pick<ProjectSummary, 'key'>, listed: () => void): Promise<void> {
    const { batch } = await api.trashProject(p.dir)
    const { principal, server } = store.state
    const dropped = [dropStart(store.state, p.dir), dropHomeProject(homeOrganizationKey(principal, server), p)]
    listed()
    const restored = () => {
      for (const putBack of dropped) putBack()
      listed()
    }
    toast(`已删除「${p.name}」`, ACTION_MS, { label: '撤销', run: () => void api.restoreProject(batch).then(restored, failed) })
  },

  /**
   * Takes a project off the list, its folder left as it is, once the toast offering 撤销 has gone: the kernel keeps
   * nothing to bring it back with (on a server it drops the project from the gateway's index, with whom it was shared),
   * so until then the library only hides it. `hidden(false)` shows it again after 撤销 or a failure; `listed` lists the
   * projects once it is off.
   */
  forget(p: Named, hidden: (on: boolean) => void, listed: () => void): void {
    hidden(true)
    const now = () => {
      clearTimeout(later)
      unfinished.delete(now)
      return api.forgetProject(p.dir).then(listed, (error: unknown) => {
        hidden(false)
        failed(error)
      })
    }
    const later = setTimeout(() => void now(), ACTION_MS)
    unfinished.add(now)
    toast(`已从列表移除「${p.name}」`, ACTION_MS, {
      label: '撤销',
      run: () => {
        clearTimeout(later)
        unfinished.delete(now)
        hidden(false)
      },
    })
  },

  /**
   * Moves the open project's unused files to its trash, once those of what was just made here are known to be used;
   * `counted` counts them again, after the move and after 撤销.
   */
  async clean(counted: () => void): Promise<void> {
    if (!(await allSaved('清理'))) return
    const { batch, count, bytes: size } = await api.cleanUnused()
    counted()
    if (!batch) {
      toast('没有未使用的文件')
      return
    }
    toast(`已移走 ${count} 个未使用的文件（${bytes(size)}）`, ACTION_MS, {
      label: '撤销',
      run: () => void api.restoreUnused(batch).then(counted, failed),
    })
  },

  importFile: (file: File): Promise<void> => importFrom({ file }),

  /** Opens the sample board the app came with as a new project; with `keep` the open one stays though nothing is in it. */
  openSampleBoard: (keep: boolean): Promise<void> => opened(() => api.openSampleBoard(keep)),

  /**
   * Asks for a project file on the kernel's machine and imports it; a desktop window on a server asks for one on this
   * computer and uploads it, as the server cannot read this computer's files, and so does a browser, whose person's
   * files are on the computer it runs on and not the kernel's.
   */
  async importPicked(): Promise<void> {
    if (!shell && !serverShell) {
      const file = await chooseFile(`.${BUNDLE_EXTENSION}`)
      if (file) await importFrom({ file })
      return
    }
    if (serverShell) {
      const [sent] = (await serverShell.pickAndUpload(serverPath('projects/import'), '导入项目', [BUNDLE_EXTENSION])) as {
        upload: string
      }[]
      if (sent) await opened(() => api.importProject({ upload: sent.upload }))
      return
    }
    const path = await pickPath('file', '导入项目', [BUNDLE_EXTENSION])
    if (path) await importFrom({ path })
  },
}
