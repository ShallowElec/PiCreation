/**
 * The in-app browser for model sites. It knows no site: the plugins turned on describe them, and the kernel gives each
 * one's hosts, sign-in hosts and download paths (`siteRules`). A site opens in a window of its own on a persistent
 * session of its own (`persist:site-<id>`), so a login stays with its site and survives a restart, and the window goes
 * only where the site's hosts are; any other address opens in the system browser. On every page the kernel names the
 * API requests that describe it (`siteStep`), which the window's session fetches, so the site's login and its
 * Cloudflare clearance go with them, until the kernel answers with an offer. Then the site preload shows its button;
 * pressing it lists the offer's groups (a model folder or a set of parts, downloaded whole) and files, and the one picked
 * goes to the kernel's queue by id (`downloadModel`), with the site's own cookies. A file the site itself starts downloading goes there the same way when the offer lists it.
 * The menu also lists the offer's example pictures, one of which the kernel makes again on the canvas (`reproduceExample`).
 * A site with no API has capture pages instead, which show no button: there a model file the site itself starts
 * downloading from one of its download paths goes to the queue by its address (`captureDownload`).
 */
import { join } from 'node:path'
import { BrowserWindow, dialog, ipcMain, Menu, session, shell, type Session, type WebContents } from 'electron'
import type { Calls } from '@picreation/kernel/shared/api'
import {
  onHosts,
  type SiteAnswer,
  type SiteExample,
  type SiteFileGroup,
  type SiteFileOffer,
  type SiteOffer,
  type SiteShellRule,
} from '@picreation/kernel/shared/sites'
import { siteChannels } from '../shared/site'
import { capturedDownload, cookieHeader, listedFile, mayNavigate, mayRedirect, windowAnswer } from './siteGuard'

/** The kernel calls the browser makes. */
export type SiteKernel = Pick<Calls, 'siteRules' | 'siteStep' | 'downloadModel' | 'captureDownload' | 'reproduceExample'>

/** The rounds of requests a page may take, as many as a site rule may ask for, so a rule cannot keep a window busy. */
const ROUNDS = 4

const partition = (site: string) => `persist:site-${site}`
const bytes = (n: number) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 2 ** 20))} MB`)
const label = ({ name, size, have }: SiteFileOffer) =>
  `${size !== undefined ? `${name}（${bytes(size)}）` : name}${have ? ' · 已在模型库中' : ''}`
const groupLabel = ({ name, files, size }: SiteFileGroup) =>
  `${name}（${files.length} 个文件${size !== undefined ? `，${bytes(size)}` : ''}）`
/** The most example pictures the menu lists, so it stays short enough to read. */
const EXAMPLES = 6
const exampleLabel = ({ fields }: SiteExample) => {
  const prompt = fields.prompt.replace(/\s+/g, ' ').trim()
  return `复现：${prompt.length > 40 ? `${prompt.slice(0, 40)}…` : prompt}`
}

interface SiteWindow {
  /** The site's rule as the kernel last gave it, which the window's handlers read each time. */
  rule: SiteShellRule
  window: BrowserWindow
}

/** Says how handing a file over went, on the button, or in a dialog that says `failure` when it failed. */
function report(contents: WebContents, work: Promise<string>, failure = '没能加入下载队列'): void {
  work.then(
    (note) => {
      if (!contents.isDestroyed()) contents.send(siteChannels.note, note)
    },
    (error: unknown) => {
      const window = BrowserWindow.fromWebContents(contents)
      const options = {
        type: 'error' as const,
        message: failure,
        detail: error instanceof Error ? error.message : String(error),
      }
      void (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))
    },
  )
}

/** One request of a page, fetched with the site's session: its cookies go only with `credentials: 'include'`. */
async function fetchAnswer(rule: SiteShellRule, ses: Session, url: string): Promise<SiteAnswer> {
  // The kit names only the site's own addresses; checked again here, since the site's login goes with the request.
  if (!onHosts(url, rule.hosts)) throw new Error(`${url} is not on ${rule.id}'s hosts`)
  return windowAnswer(await ses.fetch(url, { credentials: 'include', headers: { accept: 'application/json' } }), url)
}

/** The model sites' windows, which open, look up their pages and hand files to the kernel through `kernel`. */
export function siteBrowser(kernel: SiteKernel) {
  const windows = new Map<string, SiteWindow>()
  /** Sites whose session is set up; a session outlives its window. */
  const prepared = new Set<string>()
  /** The offer on each site window's page, by its web contents. */
  const shown = new Map<number, SiteOffer>()
  /** The capture page each site window shows, by its web contents, whose own downloads go to the queue. */
  const capturing = new Map<number, string>()
  /** The lookup that counts for each window, by its web contents: one for a page left since is ignored. */
  const looking = new Map<number, object>()

  /** The rule of the site `id` names; undefined for one no plugin turned on describes, such as a stale or made-up id. */
  const ruleOf = async (id: unknown) => (await kernel.siteRules()).find((r) => r.id === id)
  const unknown = (id: unknown) => new Error(`没有模型网站 ${String(id)}，它的插件可能已经关闭`)

  /** Hands one file or one group of `offer` to the kernel's queue, with the site's cookies so a download behind a login works. */
  async function hand(rule: SiteShellRule, ses: Session, offer: SiteOffer, pick: { file: string } | { group: string }): Promise<string> {
    const cookie = cookieHeader(rule, await ses.cookies.get({}))
    const chosen = 'group' in pick ? { group: pick.group } : { files: [pick.file] }
    const { queued } = await kernel.downloadModel({ offer: offer.id, ...chosen, ...(cookie ? { cookie } : {}) })
    return queued.length ? '已加入下载队列' : '模型库中已有'
  }

  /**
   * Makes example `index` of `offer` again on the canvas, which queues the models it needs that the library lacks, with
   * the site's cookies as `hand` sends them.
   */
  async function reproduce(rule: SiteShellRule, ses: Session, offer: SiteOffer, index: number): Promise<string> {
    const { queued } = await kernel.reproduceExample(offer.id, index, cookieHeader(rule, await ses.cookies.get({})))
    return queued.length ? '已在画布上新建，缺的模型正在下载' : '已在画布上新建'
  }

  /** Hands a download the site started on the capture page `page` to the kernel's queue, with the site's cookies. */
  async function handCaptured(rule: SiteShellRule, ses: Session, page: string, url: string, filename: string): Promise<string> {
    const cookie = cookieHeader(rule, await ses.cookies.get({}))
    await kernel.captureDownload({ site: rule.id, page, url, filename, ...(cookie ? { cookie } : {}) })
    return '已加入下载队列'
  }

  /**
   * Runs the kernel's steps for the page now shown and shows the button when it offers files to install. The button
   * goes first, so none is left from a page before, whatever happens next. A lookup that fails, such as on a site's
   * refusal, a kernel error or a network error, shows why in the button's place, since nothing showing would look like a
   * page with no model.
   */
  async function look({ rule }: SiteWindow, contents: WebContents): Promise<void> {
    const page = contents.getURL()
    const ticket = {}
    looking.set(contents.id, ticket)
    shown.delete(contents.id)
    capturing.delete(contents.id)
    contents.send(siteChannels.model, false)
    const current = () => !contents.isDestroyed() && looking.get(contents.id) === ticket
    let answers: Record<string, SiteAnswer> = {}
    try {
      for (let round = 0; ; round++) {
        const next = await kernel.siteStep(rule.id, page, answers)
        if (!current()) return
        if ('offer' in next) {
          if (!next.offer.files.length && !next.offer.groups.length) return
          shown.set(contents.id, next.offer)
          contents.send(siteChannels.model, true)
          return
        }
        if ('capture' in next) {
          capturing.set(contents.id, next.capture.page)
          return
        }
        if (!('fetch' in next) || round === ROUNDS) return
        const fetched = await Promise.all(
          next.fetch.map(async ({ name, url }) => [name, await fetchAnswer(rule, contents.session, url)] as const),
        )
        if (!current()) return
        answers = { ...answers, ...Object.fromEntries(fetched) }
      }
    } catch (error) {
      if (current()) contents.send(siteChannels.problem, `没能读出这个模型：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Prepares a site's session once: nothing it asks for is allowed, and the offered files it downloads, or the model
   * files it downloads on a capture page, go to the queue.
   */
  function prepare(id: string, ses: Session): void {
    ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
    ses.setPermissionCheckHandler(() => false)
    ses.on('will-download', (event, item, contents) => {
      const open = windows.get(id)
      if (!open) return
      const page = capturing.get(contents.id)
      const url = page === undefined ? undefined : capturedDownload(open.rule, item.getURLChain(), item.getFilename())
      if (page !== undefined && url !== undefined) {
        event.preventDefault()
        report(contents, handCaptured(open.rule, ses, page, url, item.getFilename()))
        return
      }
      const offer = shown.get(contents.id)
      const file = listedFile(offer, item.getFilename())
      // Only a file of the offer shown. Anything else, such as a picture, is saved where the user says, as in any browser.
      if (!offer || !file) return
      event.preventDefault()
      report(contents, hand(open.rule, ses, offer, { file }))
    })
  }

  /** Shows the site's home in a new window, kept on the site. */
  function create(rule: SiteShellRule): void {
    const ses = session.fromPartition(partition(rule.id))
    if (!prepared.has(rule.id)) prepare(rule.id, ses)
    prepared.add(rule.id)
    const window = new BrowserWindow({
      width: 1400,
      height: 900,
      title: rule.name,
      autoHideMenuBar: true,
      webPreferences: {
        partition: partition(rule.id),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        preload: join(import.meta.dirname, '../preload/site.cjs'),
      },
    })
    const entry: SiteWindow = { rule, window }
    windows.set(rule.id, entry)
    const contents = window.webContents
    const contentsId = contents.id
    window.on('closed', () => {
      shown.delete(contentsId)
      capturing.delete(contentsId)
      looking.delete(contentsId)
      if (windows.get(rule.id) === entry) windows.delete(rule.id)
    })
    // There is no address bar: the title says which host the page is on.
    const title = () => window.setTitle(`${URL.parse(contents.getURL())?.host ?? entry.rule.name} — ${contents.getTitle()}`)
    window.on('page-title-updated', (event) => {
      event.preventDefault()
      title()
    })
    // A page that does not load rejects here as well; did-fail-load below tells the user, the log keeps the error.
    const show = (url: string) =>
      void contents.loadURL(url).catch((error: unknown) => console.error(`[sites] could not open ${url}:`, error))
    // A page that does not load, such as when offline, would leave the window empty: a dialog says why and can try again.
    let failing = false
    const failed = async (url: string, description: string) => {
      failing = true
      const { response } = await dialog.showMessageBox(window, {
        type: 'error',
        message: '没能打开这个网页',
        detail: `${url}\n${description}`,
        buttons: ['重试', '关闭'],
        defaultId: 0,
        cancelId: 1,
      })
      failing = false
      if (response === 0 && !window.isDestroyed() && mayNavigate(entry.rule, url)) show(url)
    }
    contents.on('did-fail-load', (_event, code, description, url, mainFrame) => {
      // -3 is a load stopped on purpose, such as a download or a navigation the guards below turned away. One dialog at a
      // time, so a page failing again behind it does not stack them.
      if (mainFrame && code !== -3 && !failing) void failed(url, description)
    })
    // At most once a second, so a page cannot open the system browser over and over.
    let left = 0
    const leave = (url: string) => {
      if (!url.startsWith('https://') || Date.now() - left < 1000) return
      left = Date.now()
      void shell.openExternal(url)
    }
    // A link to a new window stays in this one when it is on the site, else it goes to the system browser.
    contents.setWindowOpenHandler(({ url }) => {
      if (mayNavigate(entry.rule, url)) show(url)
      else leave(url)
      return { action: 'deny' }
    })
    contents.on('will-navigate', (event) => {
      if (mayNavigate(entry.rule, event.url)) return
      event.preventDefault()
      leave(event.url)
    })
    let started = ''
    contents.on('did-start-navigation', (event) => {
      if (event.isMainFrame && !event.isSameDocument) started = event.url
    })
    contents.on('will-redirect', (event) => {
      if (!event.isMainFrame || mayRedirect(entry.rule, event.url, started)) return
      event.preventDefault()
      leave(event.url)
    })
    const check = () => {
      title()
      void look(entry, contents)
    }
    contents.on('did-navigate', check)
    // Sites change pages by script too, without loading a new document.
    contents.on('did-navigate-in-page', (_event, _url, mainFrame) => {
      if (mainFrame) check()
    })
    show(rule.home)
  }

  // The button on a site's page: lists the offer's groups, then its files, in a menu, and hands the one picked to the queue;
  // below them, its example pictures, one of which the canvas makes again.
  ipcMain.on(siteChannels.install, (event) => {
    const open = [...windows.values()].find((w) => !w.window.isDestroyed() && w.window.webContents === event.sender)
    const offer = shown.get(event.sender.id)
    if (!open || !offer) return
    const examples = (offer.examples ?? []).slice(0, EXAMPLES)
    Menu.buildFromTemplate([
      { label: offer.card.name, enabled: false },
      { type: 'separator' },
      ...offer.groups.map((group) => ({
        label: groupLabel(group),
        click: () => report(event.sender, hand(open.rule, event.sender.session, offer, { group: group.id })),
      })),
      ...(offer.groups.length && offer.files.length ? [{ type: 'separator' as const }] : []),
      ...offer.files.map((file) => ({
        label: label(file),
        click: () => report(event.sender, hand(open.rule, event.sender.session, offer, { file: file.id })),
      })),
      ...(examples.length ? [{ type: 'separator' as const }, { label: '示例图', enabled: false }] : []),
      ...examples.map((example) => ({
        label: exampleLabel(example),
        click: () => report(event.sender, reproduce(open.rule, event.sender.session, offer, example.index), '没能复现这张示例图'),
      })),
    ]).popup({ window: open.window })
  })

  return {
    /** Opens a site's window, or brings it to the front; a site no plugin turned on describes is refused and closed. */
    async open(id: unknown): Promise<void> {
      const rule = await ruleOf(id)
      const open = typeof id === 'string' ? windows.get(id) : undefined
      if (!rule) {
        open?.window.close()
        throw unknown(id)
      }
      if (!open || open.window.isDestroyed()) return create(rule)
      open.rule = rule
      open.window.focus()
    },

    /** Signs the app out of a site: forgets its session's cookies, storage and cache. */
    async clear(id: unknown): Promise<void> {
      const rule = await ruleOf(id)
      if (!rule) throw unknown(id)
      const ses = session.fromPartition(partition(rule.id))
      await ses.clearStorageData()
      await ses.clearCache()
      // An open window would go on showing the page signed in; loaded again, it shows the site without the login.
      const open = windows.get(rule.id)
      if (open && !open.window.isDestroyed()) open.window.webContents.reload()
    },

    /** Closes the sites' windows, which go with the app's own: they must not keep the app running without it. */
    close(): void {
      for (const { window } of windows.values()) if (!window.isDestroyed()) window.close()
    },
  }
}
