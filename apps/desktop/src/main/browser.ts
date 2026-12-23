/**
 * The in-app browser for model sites. It knows no site: the plugins turned on describe them, and the kernel gives each
 * one's hosts, sign-in hosts and download paths (`siteRules`). A site opens in a window of its own: a bar on top (back,
 * forward, reload, the address, close; `src/preload/siteBar.ts`) and the page below it, on a persistent session of the
 * site's own (`persist:site-<id>`), so a login stays with its site and survives a restart. The page goes only where the
 * site's hosts are; any other address opens in the system browser. On every page the kernel names the API requests
 * that describe it (`siteStep`), which the page's session fetches, so the site's login and its Cloudflare clearance go
 * with them, until the kernel answers with an offer. Then the site preload shows its button; pressing it opens the
 * offer's menu (`menuOf`) on the page: its groups (a model folder or a set of parts, downloaded whole), its files and
 * its example pictures. A group or file picked goes to the kernel's queue by id (`downloadModel`), with the site's own
 * cookies, and so does a file the site itself starts downloading when the offer lists it; an example is made again on
 * the canvas (`reproduceExample`). A site with no API has capture pages instead, which show no button: there a model
 * file the site itself starts downloading from one of its download paths goes to the queue by its address
 * (`captureDownload`).
 */
import { join } from 'node:path'
import { BaseWindow, dialog, ipcMain, session, WebContentsView, type Session, type WebContents } from 'electron'
import type { Calls } from '@picreation/kernel/shared/api'
import { saying } from '@picreation/kernel/shared/reason'
import { downloadSaid, onHosts, type SiteAnswer, type SiteOffer, type SiteShellRule } from '@picreation/kernel/shared/sites'
import { inFull } from '../shared/failure'
import { siteChannels, type SiteNote } from '../shared/site'
import { siteBarChannels, type SiteBarState, type SiteNavigation } from '../shared/siteBar'
import { openOutside } from './outside'
import { menuOf, navKey, pickOf, typedAddress, windowTitle } from './siteControls'
import { capturedDownload, cookieHeader, listedFile, mayNavigate, mayRedirect, windowAnswer } from './siteGuard'

/** The kernel calls the browser makes. */
export type SiteKernel = Pick<Calls, 'siteRules' | 'siteStep' | 'downloadModel' | 'captureDownload' | 'reproduceExample'>

/** The rounds of requests a page may take, as many as a site rule may ask for, so a rule cannot keep a window busy. */
const ROUNDS = 4
/** The bar's height above the page, in pixels. */
const BAR = 44
/** The bars' session, in memory: they load nothing but their own empty page, and keep nothing. */
const BAR_PARTITION = 'site-bar'

const partition = (site: string) => `persist:site-${site}`
const NAVIGATIONS: readonly unknown[] = ['back', 'forward', 'reload', 'stop', 'close'] satisfies SiteNavigation[]

interface SiteWindow {
  /** The site's rule as the kernel last gave it, which the window's handlers read each time. */
  rule: SiteShellRule
  window: BaseWindow
  /** The site's page. */
  page: WebContents
  /** The bar above it. */
  bar: WebContents
  /** Does what the bar asked: one of its buttons, or going to an address typed into it. */
  navigate(what: SiteNavigation | 'address' | { address: string }): void
}

/** What a note of `report` says while the work goes on and when it fails. */
interface Words {
  busy: string
  failure: string
}

const QUEUEING: Words = { busy: '正在加入下载队列…', failure: '加入下载队列失败' }

/**
 * Says how handing a file over goes, on the button: under way at once, since the kernel may take a while, then done;
 * a failure also says why in a dialog over `window`.
 */
function report(window: BaseWindow, contents: WebContents, work: Promise<string>, words = QUEUEING): void {
  const note = (text: string, state: SiteNote['state']) => {
    if (!contents.isDestroyed()) contents.send(siteChannels.note, { text, state } satisfies SiteNote)
  }
  note(words.busy, 'busy')
  work.then(
    (text) => note(text, 'done'),
    (error: unknown) => {
      note(words.failure, 'failed')
      const options = { type: 'error' as const, message: words.failure, detail: inFull(error) }
      void (window.isDestroyed() ? dialog.showMessageBox(options) : dialog.showMessageBox(window, options))
    },
  )
}

/** One request of a page, fetched with the site's session: its cookies go only with `credentials: 'include'`. */
async function fetchAnswer(rule: SiteShellRule, ses: Session, url: string): Promise<SiteAnswer> {
  // The kit names only the site's own addresses; checked again here, since the site's login goes with the request.
  if (!onHosts(url, rule.hosts)) throw new Error(`${url} is not on ${rule.id}'s hosts`)
  return windowAnswer(await ses.fetch(url, { credentials: 'include', headers: { accept: 'application/json' } }), url)
}

/** A session that may do nothing it asks for: no camera, no notifications, nothing. */
function denyAll(ses: Session): void {
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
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
  let barReady = false

  /** The rule of the site `id` names; undefined for one no plugin turned on describes, such as a stale or made-up id. */
  const ruleOf = async (id: unknown) => (await kernel.siteRules()).find((r) => r.id === id)
  const unknown = (id: unknown) => new Error(`找不到模型网站 ${String(id)}：启用它的插件后重试`)
  const open = () => [...windows.values()].filter((w) => !w.window.isDestroyed())
  const pageOf = (contents: WebContents) => open().find((w) => w.page === contents)

  /** Hands one file or one group of `offer` to the kernel's queue, with the site's cookies so a download behind a login works. */
  async function hand(rule: SiteShellRule, ses: Session, offer: SiteOffer, pick: { file: string } | { group: string }): Promise<string> {
    const cookie = cookieHeader(rule, await ses.cookies.get({}))
    const chosen = 'group' in pick ? { group: pick.group } : { files: [pick.file] }
    // In a window connected to a server, a member's download is a request, which their page says in the same words.
    return downloadSaid(await kernel.downloadModel({ offer: offer.id, ...chosen, ...(cookie ? { cookie } : {}) }))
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
      console.error('[sites] could not look up the model:', error)
      if (current()) contents.send(siteChannels.problem, saying('无法读取模型信息', error))
    }
  }

  /**
   * Prepares a site's session once: nothing it asks for is allowed, and the offered files it downloads, or the model
   * files it downloads on a capture page, go to the queue.
   */
  function prepare(id: string, ses: Session): void {
    denyAll(ses)
    ses.on('will-download', (event, item, contents) => {
      const entry = windows.get(id)
      if (!entry) return
      const page = capturing.get(contents.id)
      const url = page === undefined ? undefined : capturedDownload(entry.rule, item.getURLChain(), item.getFilename())
      if (page !== undefined && url !== undefined) {
        event.preventDefault()
        report(entry.window, contents, handCaptured(entry.rule, ses, page, url, item.getFilename()))
        return
      }
      const offer = shown.get(contents.id)
      const file = listedFile(offer, item.getFilename())
      // Only a file of the offer shown. Anything else, such as a picture, is saved where the user says, as in any browser.
      if (!offer || !file) return
      event.preventDefault()
      report(entry.window, contents, hand(entry.rule, ses, offer, { file }))
    })
  }

  /** The bar's empty page, which its preload fills; it may go nowhere and open nothing. */
  function barView(): WebContentsView {
    if (!barReady) denyAll(session.fromPartition(BAR_PARTITION))
    barReady = true
    const view = new WebContentsView({
      webPreferences: {
        partition: BAR_PARTITION,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        preload: join(import.meta.dirname, '../preload/siteBar.cjs'),
      },
    })
    const contents = view.webContents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    contents.on('will-navigate', (event) => event.preventDefault())
    void contents.loadURL('data:text/html;charset=utf-8,<!doctype html><meta charset="utf-8">')
    return view
  }

  /** Shows the site's home in a new window, kept on the site. */
  function create(rule: SiteShellRule): void {
    const ses = session.fromPartition(partition(rule.id))
    if (!prepared.has(rule.id)) prepare(rule.id, ses)
    prepared.add(rule.id)
    // The bar's colour, so a window that is still loading is not a white flash.
    const window = new BaseWindow({ width: 1400, height: 900, title: rule.name, autoHideMenuBar: true, backgroundColor: '#14110e' })
    const pageView = new WebContentsView({
      webPreferences: {
        partition: partition(rule.id),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        preload: join(import.meta.dirname, '../preload/site.cjs'),
      },
    })
    const bar = barView()
    window.contentView.addChildView(bar)
    window.contentView.addChildView(pageView)
    const layout = () => {
      const { width, height } = window.getContentBounds()
      bar.setBounds({ x: 0, y: 0, width, height: BAR })
      pageView.setBounds({ x: 0, y: BAR, width, height: Math.max(0, height - BAR) })
    }
    layout()
    window.on('resize', layout)
    const contents = pageView.webContents
    const contentsId = contents.id

    // A page that does not load rejects here as well; did-fail-load below tells the user, the log keeps the error.
    const show = (url: string) =>
      void contents.loadURL(url).catch((error: unknown) => console.error(`[sites] could not open ${url}:`, error))
    // At most once a second, so a page cannot open the system browser over and over.
    let left = 0
    const leave = (url: string) => {
      if (!url.startsWith('https://') || Date.now() - left < 1000) return
      left = Date.now()
      openOutside(url, window)
    }
    /** Where the page is and where it can go, for the bar. */
    const tell = () => {
      if (contents.isDestroyed() || bar.webContents.isDestroyed()) return
      const history = contents.navigationHistory
      const state: SiteBarState = {
        url: contents.getURL(),
        back: history.canGoBack(),
        forward: history.canGoForward(),
        loading: contents.isLoading(),
      }
      bar.webContents.send(siteBarChannels.state, state)
    }
    const navigate: SiteWindow['navigate'] = (what) => {
      const history = contents.navigationHistory
      if (typeof what === 'object') {
        // An address off the site goes to the system browser, as a link to it on the page does.
        const url = typedAddress(what.address)
        if (url && mayNavigate(entry.rule, url)) show(url)
        else if (url) leave(url)
        // The bar shows where the page still is in place of an address that went nowhere here.
        tell()
      } else if (what === 'back' && history.canGoBack()) history.goBack()
      else if (what === 'forward' && history.canGoForward()) history.goForward()
      else if (what === 'reload') contents.reload()
      else if (what === 'stop') contents.stop()
      else if (what === 'close') window.close()
      else if (what === 'address') {
        bar.webContents.focus()
        bar.webContents.send(siteBarChannels.address)
      }
    }
    const entry: SiteWindow = { rule, window, page: contents, bar: bar.webContents, navigate }
    windows.set(rule.id, entry)
    window.on('closed', () => {
      shown.delete(contentsId)
      capturing.delete(contentsId)
      looking.delete(contentsId)
      if (windows.get(rule.id) === entry) windows.delete(rule.id)
      // A view's page outlives its window unless closed.
      contents.close()
      bar.webContents.close()
    })
    // The keys a browser has for these, on the page and on the bar alike.
    for (const keyed of [contents, bar.webContents])
      keyed.on('before-input-event', (event, input) => {
        const action = navKey(input, process.platform === 'darwin')
        if (!action) return
        event.preventDefault()
        navigate(action)
      })
    // The mouse's back and forward buttons, which Windows sends as commands.
    window.on('app-command', (_event, command) => {
      if (command === 'browser-backward') navigate('back')
      if (command === 'browser-forward') navigate('forward')
    })
    bar.webContents.on('did-finish-load', tell)
    contents.on('did-start-loading', tell)
    contents.on('did-stop-loading', tell)
    const title = () => window.setTitle(windowTitle(contents.getTitle(), entry.rule.name))
    contents.on('page-title-updated', title)
    // A page that does not load, such as when offline, would leave the window empty: a dialog says why and can try again.
    let failing = false
    const failed = async (url: string, description: string) => {
      failing = true
      const { response } = await dialog.showMessageBox(window, {
        type: 'error',
        message: '网页打开失败',
        detail: inFull(`${url}\n${description}`),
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
      tell()
      void look(entry, contents)
    }
    contents.on('did-navigate', check)
    // Sites change pages by script too, without loading a new document.
    contents.on('did-navigate-in-page', (_event, _url, mainFrame) => {
      if (mainFrame) check()
    })
    show(rule.home)
  }

  // The button on a site's page asks for the menu of what the page offers, which the page shows itself.
  ipcMain.handle(siteChannels.menu, (event) => {
    const offer = shown.get(event.sender.id)
    return pageOf(event.sender) && offer ? menuOf(offer) : null
  })

  // An item of that menu: a group or a file goes to the queue, an example is made again on the canvas.
  ipcMain.on(siteChannels.pick, (event, id: unknown) => {
    const entry = pageOf(event.sender)
    const offer = shown.get(event.sender.id)
    const pick = offer && pickOf(offer, id)
    if (!entry || !offer || !pick) return
    const { session: ses } = event.sender
    if ('example' in pick)
      report(entry.window, event.sender, reproduce(entry.rule, ses, offer, pick.example), {
        busy: '正在新建…',
        failure: '示例图复现失败',
      })
    else report(entry.window, event.sender, hand(entry.rule, ses, offer, pick))
  })

  // The bar's buttons and the address typed into it.
  ipcMain.on(siteBarChannels.navigate, (event, what: unknown) => {
    const entry = open().find((w) => w.bar === event.sender)
    if (!entry) return
    if (NAVIGATIONS.includes(what)) entry.navigate(what as SiteNavigation)
    else if (typeof what === 'object' && what && 'address' in what && typeof what.address === 'string')
      entry.navigate({ address: what.address })
  })

  return {
    /** Opens a site's window, or brings it to the front; a site no plugin turned on describes is refused and closed. */
    async open(id: unknown): Promise<void> {
      const rule = await ruleOf(id)
      const entry = typeof id === 'string' ? windows.get(id) : undefined
      if (!rule) {
        entry?.window.close()
        throw unknown(id)
      }
      if (!entry || entry.window.isDestroyed()) return create(rule)
      entry.rule = rule
      entry.window.focus()
    },

    /** Signs the app out of a site: forgets its session's cookies, storage and cache. */
    async clear(id: unknown): Promise<void> {
      const rule = await ruleOf(id)
      if (!rule) throw unknown(id)
      const ses = session.fromPartition(partition(rule.id))
      await ses.clearStorageData()
      await ses.clearCache()
      // An open window would go on showing the page signed in; loaded again, it shows the site without the login.
      const entry = windows.get(rule.id)
      if (entry && !entry.window.isDestroyed()) entry.page.reload()
    },

    /** Closes the sites' windows, which go with the app's own: they must not keep the app running without it. */
    close(): void {
      for (const { window } of windows.values()) if (!window.isDestroyed()) window.close()
    },
  }
}
