/**
 * Taking over a model download that a site with no API that describes its models starts itself on one of its capture
 * pages. The browser's download goes on unless the user clicks the notification 改用 PiCreation 下载; then its start
 * address goes to the kernel (`captureDownload`), with the login on the site only as the user decided for the site
 * (`consent.ts`), and only once the kernel queued it is the browser's download cancelled, so a refused one goes on.
 * The kernel checks again that the address is one of the site's download paths, the page a capture page and the file a
 * model file.
 */
import { MODEL_FORMATS } from '@picreation/kernel/shared/models'
import { isDownloadStart, type SiteShellRule } from '@picreation/kernel/shared/sites'
import { loginOn, remembered } from './consent'
import { kernel, pairing, type Pairing, siteRules } from './kernel'

/** The optional permissions taking over downloads needs: seeing them start, and asking the user about each. */
export const WATCH_DOWNLOADS = ['downloads', 'notifications']

/** Notification ids: the offer to take over a download, and what came of it, each followed by the download's id. */
const OFFER = 'take-over:'
const OUTCOME = 'taken-over:'

interface Takeover {
  paired: Pairing
  site: SiteShellRule
  request: Parameters<ReturnType<typeof kernel>['captureDownload']>[0]
}

/**
 * The download `id` as the kernel would take it over: one still running, of a model file, that started on one of a
 * site's download paths from a page the kernel says is one of that site's capture pages. Undefined for any other.
 */
async function takeover(id: number): Promise<Takeover | undefined> {
  const [item] = await chrome.downloads.search({ id })
  if (item?.state !== 'in_progress' || !item.referrer) return undefined
  const filename = item.filename.split(/[\\/]/).pop() ?? ''
  const extension = /\.[^.]+$/.exec(filename)?.[0].toLowerCase() ?? ''
  if (!Object.hasOwn(MODEL_FORMATS, extension)) return undefined
  const paired = await pairing()
  if (!paired) return undefined
  const site = (await siteRules(paired)).find((r) => isDownloadStart(r, item.url))
  if (!site) return undefined
  const step = await kernel(paired).siteStep(site.id, item.referrer, {})
  if (!('capture' in step)) return undefined
  return { paired, site, request: { site: site.id, page: step.capture.page, url: item.url, filename } }
}

const tell = (id: string, title: string, message: string) =>
  chrome.notifications.create(id, { type: 'basic', iconUrl: chrome.runtime.getURL('icon.png'), title, message })

/** Offers to take over the download `id` when the kernel would. */
async function offer(id: number): Promise<void> {
  const taken = await takeover(id)
  if (!taken) return
  const { filename } = taken.request
  await tell(
    `${OFFER}${id}`,
    '改用 PiCreation 下载',
    `点这里把 ${filename} 交给 ${taken.paired.address} 的模型库，浏览器里的这次下载随后取消`,
  )
}

/** Checks the offer again on the click and returns the file name only once the kernel has accepted it. */
async function queue(id: number): Promise<string | undefined> {
  const taken = await takeover(id)
  if (!taken) return
  const cookie = (await remembered(taken.site, taken.paired.address))?.give ? await loginOn(taken.site) : undefined
  await kernel(taken.paired).captureDownload({ ...taken.request, ...(cookie ? { cookie } : {}) })
  return taken.request.filename
}

const why = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Takes over the download the notification `notification` offered, as the user clicked it. */
async function accept(notification: string): Promise<void> {
  if (!notification.startsWith(OFFER)) return
  const id = Number(notification.slice(OFFER.length))
  const outcome = `${OUTCOME}${id}`
  let filename: string | undefined
  try {
    await chrome.notifications.clear(notification)
    filename = await queue(id)
  } catch (error) {
    // Nothing else shows a failure here, in the background; the browser's download goes on.
    await tell(outcome, '加入下载队列失败', why(error))
    return
  }
  if (filename === undefined) {
    await tell(outcome, '没有交给 PiCreation', '这次下载已经结束，或者不再能改用 PiCreation 下载')
    return
  }
  try {
    await chrome.downloads.cancel(id)
  } catch (error) {
    await tell(outcome, '已加入下载队列', `${filename} 已交给 PiCreation，但未能取消浏览器下载：${why(error)}`)
    return
  }
  await tell(outcome, '已加入下载队列', `${filename} 改由 PiCreation 下载`)
}

/**
 * Watches the browser's downloads once the user let the extension take them over, at start or when granted. Chrome
 * names the file after the download is created, so its name may come with a change; Firefox has it at once.
 */
export function watch(): void {
  let watching = false
  const start = () => {
    if (watching || !('downloads' in chrome) || !('notifications' in chrome)) return
    watching = true
    chrome.downloads.onCreated.addListener((item) => {
      if (item.filename) void offer(item.id)
    })
    chrome.downloads.onChanged.addListener((delta) => {
      if (delta.filename?.current) void offer(delta.id)
    })
    chrome.notifications.onClicked.addListener((id) => void accept(id))
  }
  start()
  chrome.permissions.onAdded.addListener(start)
}
