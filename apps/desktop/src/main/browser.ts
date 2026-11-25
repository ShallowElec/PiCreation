/**
 * The model sites, each in a window of its own on a persistent session of its own (`persist:site-<id>`), so a login
 * stays with its site and survives a restart. The window goes only where the site's hosts are; any other address opens
 * in the system browser. On a model's page the shell asks the site's API what the model is and shows the button the
 * site preload draws; pressing it lists the model files, and the one picked goes to the kernel's download queue with
 * the site's cookies for it. A file the site itself starts downloading goes there the same way when the API listed it.
 */
import { join } from 'node:path'
import { BrowserWindow, dialog, ipcMain, Menu, session, shell, type Session, type WebContents } from 'electron'
import { onHosts, type ModelDownload } from '@picreation/kernel/shared/models'
import { MODEL_SITES, type SiteId } from '../shared/shell'
import { siteChannels } from '../shared/site'
import { isDownload, onSite, SITES, type Site, type SiteFile, type SiteModel } from './sites'

type Download = (request: ModelDownload) => Promise<void>

const windows = new Map<SiteId, BrowserWindow>()
/** Sites whose session is set up; a session outlives its window. */
const prepared = new Set<SiteId>()
/** The model on each site window's page, by its web contents. */
const shown = new Map<number, SiteModel>()

const siteName = (site: Site) => MODEL_SITES.find((s) => s.id === site.id)?.name ?? site.id
const bytes = (n: number) => (n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 2 ** 20))} MB`)

/** Hands `file` to the kernel's queue, with the site's cookies for its address so a download behind a login works. */
async function hand(site: Site, ses: Session, file: SiteFile, model: SiteModel, download: Download): Promise<void> {
  // Only the site's own cookies: a sign-in provider's never leave the session.
  const cookies = onHosts(file.url, site.hosts) ? await ses.cookies.get({ url: file.url }) : []
  await download({
    urls: [file.url],
    file: file.file,
    name: model.card.name,
    ...(file.size !== undefined ? { size: file.size } : {}),
    ...(file.sha256 ? { sha256: file.sha256 } : {}),
    ...(cookies.length ? { headers: { Cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; ') } } : {}),
    model: { ...(file.kind ? { kind: file.kind } : {}), card: model.card, site: siteName(site), page: model.page },
  })
}

/** Says how handing a file over went, on the button, or in a dialog when it failed. */
function report(contents: WebContents, work: Promise<void>): void {
  work.then(
    () => {
      if (!contents.isDestroyed()) contents.send(siteChannels.note, '已加入下载队列')
    },
    (error: unknown) => {
      const window = BrowserWindow.fromWebContents(contents)
      const options = {
        type: 'error' as const,
        message: '没能加入下载队列',
        detail: error instanceof Error ? error.message : String(error),
      }
      void (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options))
    },
  )
}

/**
 * Asks the site's API about the page now shown and shows the button when it is a model's with files to install. The
 * button goes first, so none is left from a page before, whatever happens next.
 */
async function look(site: Site, ses: Session, contents: WebContents): Promise<void> {
  const page = contents.getURL()
  shown.delete(contents.id)
  contents.send(siteChannels.model, false)
  const api = site.api(new URL(page))
  if (!api) return
  const answer = await ses.fetch(api, { headers: { accept: 'application/json' } })
  // Any other answer, such as Hugging Face's 401 for a private or unknown repo, means there is nothing to install.
  if (!answer.ok) return
  const model = site.model(await answer.json(), new URL(page))
  // Asked for a page the user has left since: that answer no longer matters.
  if (contents.isDestroyed() || contents.getURL() !== page || !model.files.length) return
  shown.set(contents.id, model)
  contents.send(siteChannels.model, true)
}

/** Prepares a site's session once: nothing it asks for is allowed, and the model files it downloads go to the queue. */
function prepare(site: Site, ses: Session, download: Download): void {
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  ses.on('will-download', (event, item, contents) => {
    const model = shown.get(contents.id)
    const matching = model?.files.filter((f) => f.name.split('/').pop() === item.getFilename()) ?? []
    // Only a file the API listed for the page shown, fetched from where the API says. Anything else, such as a
    // picture, is saved where the user says, as in any browser.
    const [listed, ...others] = matching
    if (!model || !listed || others.length) return
    event.preventDefault()
    report(contents, hand(site, ses, listed, model, download))
  })
}

/** Opens a site's window, or brings it to the front. */
export function openSite(id: SiteId, download: Download): void {
  const open = windows.get(id)
  if (open && !open.isDestroyed()) return open.focus()
  const site = SITES[id]
  const partition = `persist:site-${id}`
  const ses = session.fromPartition(partition)
  if (!prepared.has(id)) prepare(site, ses, download)
  prepared.add(id)
  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    title: siteName(site),
    autoHideMenuBar: true,
    webPreferences: {
      partition,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(import.meta.dirname, '../preload/site.cjs'),
    },
  })
  windows.set(id, window)
  const contents = window.webContents
  const contentsId = contents.id
  window.on('closed', () => shown.delete(contentsId))
  // There is no address bar: the title says which host the page is on.
  const title = () => window.setTitle(`${URL.parse(contents.getURL())?.host ?? siteName(site)} — ${contents.getTitle()}`)
  window.on('page-title-updated', (event) => {
    event.preventDefault()
    title()
  })
  // A page that does not load, such as when offline, leaves the window empty; the log says why.
  const show = (url: string) => void contents.loadURL(url).catch((error: unknown) => console.error(`[sites] could not open ${url}:`, error))
  // At most once a second, so a page cannot open the system browser over and over.
  let left = 0
  const leave = (url: string) => {
    if (!url.startsWith('https://') || Date.now() - left < 1000) return
    left = Date.now()
    void shell.openExternal(url)
  }
  // A link to a new window stays in this one when it is on the site, else it goes to the system browser.
  contents.setWindowOpenHandler(({ url }) => {
    if (onSite(site, url)) show(url)
    else leave(url)
    return { action: 'deny' }
  })
  contents.on('will-navigate', (event) => {
    if (onSite(site, event.url)) return
    event.preventDefault()
    leave(event.url)
  })
  // A redirect off the site goes to the system browser, unless the navigation began on one of the site's download
  // addresses: that redirect leads to where the file is stored, and will-download decides what to take over.
  let started = ''
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) started = event.url
  })
  contents.on('will-redirect', (event) => {
    if (!event.isMainFrame || onSite(site, event.url) || isDownload(site, started)) return
    event.preventDefault()
    leave(event.url)
  })
  const check = () => {
    title()
    void look(site, ses, contents).catch((error: unknown) => console.error(`[sites] could not look up ${contents.getURL()}:`, error))
  }
  contents.on('did-navigate', check)
  // Both sites change pages by script, without loading a new document.
  contents.on('did-navigate-in-page', (_event, _url, mainFrame) => {
    if (mainFrame) check()
  })
  show(site.home)
}

/** Closes the sites' windows, which go with the app's own: they must not keep the app running without it. */
export function closeSites(): void {
  for (const window of windows.values()) if (!window.isDestroyed()) window.close()
}

/** Answers the button on a site's page: lists the model's files in a menu, and hands the one picked to the queue. */
export function handleSites(download: Download): void {
  ipcMain.on(siteChannels.install, (event) => {
    const entry = [...windows.entries()].find(([, w]) => !w.isDestroyed() && w.webContents === event.sender)
    const model = shown.get(event.sender.id)
    if (!entry || !model) return
    const [id, window] = entry
    const site = SITES[id]
    const ses = session.fromPartition(`persist:site-${id}`)
    Menu.buildFromTemplate([
      { label: model.card.name, enabled: false },
      { type: 'separator' },
      ...model.files.map((file) => ({
        label: file.size !== undefined ? `${file.name}（${bytes(file.size)}）` : file.name,
        click: () => report(event.sender, hand(site, ses, file, model, download)),
      })),
    ]).popup({ window })
  })
}
