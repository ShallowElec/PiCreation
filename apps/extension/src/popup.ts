/**
 * The popup: pairing with a kernel while there is none, else the files the model on the active tab's page offers, one
 * of which a click sends to the kernel's download queue, with the user's login on the site if the user agrees. On a
 * page of a site with no API that describes its models, it offers to take over the downloads the site starts itself
 * (`capture.ts`). What it shows is a `View`, made by `opened`, `pairWith`, `pick`, `answer` and `takeOver` without
 * the page, and drawn by `mount`.
 */
import { downloadSaid, type SiteFileGroup, type SiteFileOffer, type SiteOffer } from '@picreation/kernel/shared/sites'
import { WATCH_DOWNLOADS } from './capture'
import { forLogin, loginOn, release, remember, remembered, type Site } from './consent'
import { kernel, pair, pairing, type Pairing, siteOf, Unpaired } from './kernel'
import { lookUp } from './tab'

/** A file of an offer by its id, or one of its groups whole. */
export type Choice = { file: string } | { group: string }

/**
 * `kernel` is the paired kernel's address; `login` what the user said about handing the login on the site over, absent
 * until the user said it with 记住这个网站的选择.
 */
export interface OfferView {
  kind: 'offer'
  offer: SiteOffer
  site: Site
  kernel: string
  login?: boolean
  note?: string
  repair?: string
}

/** The question before a pick goes to the kernel with the user's login on the site, or without it. */
export interface ConsentView {
  kind: 'consent'
  offer: OfferView
  choice: Choice
}

/** A capture page while the extension does not take over the site's downloads yet. */
export interface CaptureView {
  kind: 'capture'
  site: Site
  kernel: string
  note?: string
}

/** `repair`, on a failure while paired, is the kept kernel's address, which pairing again starts from. */
export type View =
  { kind: 'pair'; address: string; note?: string } | { kind: 'note'; text: string; repair?: string } | OfferView | ConsentView | CaptureView

const NOT_A_MODEL: View = { kind: 'note', text: '这个页面不是已知网站的模型页' }
const TAKING_OVER = '在这个网站上用它自己的下载按钮下载模型时，扩展会提出改用 PiCreation 下载'
const hostsOf = (site: Site) => site.hosts.join('、')

/**
 * Pairing again on a refused token; any other failure shown, in the offer's place when there is one, with a way to
 * pair again, since the kernel may have moved: the app's listens on the next free port when its own was taken.
 * The kept pairing stays until a new one is made.
 */
async function shown(paired: Pairing, work: () => Promise<View>, offer?: OfferView): Promise<View> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof Unpaired) return { kind: 'pair', address: error.address, note: error.message }
    const text = error instanceof Error ? error.message : String(error)
    const repair = paired.address
    return offer ? { ...offer, note: text, repair } : { kind: 'note', text, repair }
  }
}

/** What the popup shows when it opens: pairing, or what the page in the active tab offers. */
export async function opened(): Promise<View> {
  const paired = await pairing()
  if (!paired) return { kind: 'pair', address: '' }
  const finished = await unfinished(paired)
  if (finished) return finished
  return shown(paired, async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    const page = tab?.url
    if (tab?.id === undefined || !page) return NOT_A_MODEL
    const rule = await siteOf(paired, page)
    if (!rule) return NOT_A_MODEL
    const step = await lookUp(paired, tab.id, rule, page)
    if ('offer' in step) {
      if (!step.offer.files.length && !step.offer.groups.length) return { kind: 'note', text: '这个模型页没有可下载的文件' }
      const login = (await remembered(rule, paired.address))?.give
      return { kind: 'offer', offer: step.offer, site: rule, kernel: paired.address, ...(login === undefined ? {} : { login }) }
    }
    // A site with no API that describes its models hands over only the downloads it starts itself.
    if ('capture' in step) {
      const watching = await chrome.permissions.contains({ permissions: WATCH_DOWNLOADS })
      return watching && (await remembered(rule, paired.address))
        ? { kind: 'note', text: TAKING_OVER }
        : { kind: 'capture', site: rule, kernel: paired.address }
    }
    return NOT_A_MODEL
  })
}

/** Pairs with the kernel at `address` by `code`, then shows the page; called in the click's handler, see `pair`. */
export async function pairWith(address: string, code: string): Promise<View> {
  try {
    await pair(address, code)
  } catch (error) {
    return { kind: 'pair', address, note: error instanceof Error ? error.message : String(error) }
  }
  return opened()
}

/**
 * Queues `choice` of the offer of `view` in the kernel's downloads, with the site's cookies when `login` reads them;
 * a failure to read them shows as the kernel's would.
 */
async function send(view: OfferView, choice: Choice, login?: () => Promise<string | undefined>): Promise<View> {
  const paired = await pairing()
  if (!paired) return { kind: 'pair', address: '' }
  return shown(
    paired,
    async () => {
      const cookie = await login?.()
      const chosen = 'group' in choice ? { group: choice.group } : { files: [choice.file] }
      const result = await kernel(paired).downloadModel({
        offer: view.offer.id,
        ...chosen,
        ...(cookie ? { cookie } : {}),
      })
      // A server member's download waits for the owner: their page says so in the same words, and the file's row too.
      const requested = 'file' in choice && result.requested?.length
      const files = view.offer.files.map((f) => (requested && f.id === choice.file ? { ...f, asked: 'waiting' as const } : f))
      return { ...view, offer: { ...view.offer, files }, note: downloadSaid(result) }
    },
    view,
  )
}

/**
 * What a click on `choice` leads to: the question about the login on the site while the user has not said, else the
 * download, with the login when the user said 交给.
 */
export async function pick(view: OfferView, choice: Choice): Promise<View> {
  if (view.login === undefined) return { kind: 'consent', offer: view, choice }
  return send(view, choice, view.login ? () => loginOn(view.site) : undefined)
}

/**
 * An answer that asked the browser for permissions, kept until it was carried out. Firefox shows the browser's question
 * behind the popup, and closing the popup to reach it ends the popup's script before the answer comes back (Mozilla
 * bug 1798454), so the next opening carries the answer out instead (`unfinished`).
 */
type Asked = { view: ConsentView; keep: boolean } | { view: CaptureView; give: boolean }

const ASKED = 'askedAnswer'

const needs = (asked: Asked): chrome.permissions.Permissions =>
  'keep' in asked
    ? forLogin(asked.view.offer.site)
    : asked.give
      ? forLogin(asked.view.site, WATCH_DOWNLOADS)
      : { permissions: WATCH_DOWNLOADS }

/**
 * Asks the browser for what `asked` needs and keeps `asked` until it is carried out or refused. Called in the click's
 * handler: the browser asks only during the click, so the request goes out before any await.
 */
async function ask(asked: Asked): Promise<boolean> {
  const granted = chrome.permissions.request(needs(asked))
  await chrome.storage.local.set({ [ASKED]: asked })
  if (await granted) return true
  await chrome.storage.local.remove(ASKED)
  return false
}

/**
 * Queues the pick of `view` with the login on its site, which the browser now lets the extension read, remembering the
 * answer when `keep`. Given for this download alone, the access goes back once the pick was queued or failed to be.
 */
async function given(view: ConsentView, keep: boolean): Promise<View> {
  const { site, kernel } = view.offer
  if (keep) await remember(site, kernel, true)
  try {
    return await send({ ...view.offer, ...(keep ? { login: true } : {}) }, view.choice, () => loginOn(site))
  } finally {
    if (!keep) await release(site.hosts)
    await chrome.storage.local.remove(ASKED)
  }
}

async function takenOver(view: CaptureView, give: boolean): Promise<View> {
  await remember(view.site, view.kernel, give)
  await chrome.storage.local.remove(ASKED)
  return { kind: 'note', text: TAKING_OVER }
}

/**
 * The answer kept by `ask` carried out, when the browser granted what it asked for and the extension is still paired
 * with the kernel it named. Otherwise it is dropped, and a login it got for another kernel given back.
 */
async function unfinished(paired: Pairing): Promise<View | undefined> {
  const asked = (await chrome.storage.local.get(ASKED))[ASKED] as Asked | undefined
  if (!asked) return undefined
  const kernel = 'keep' in asked ? asked.view.offer.kernel : asked.view.kernel
  if (kernel === paired.address && (await chrome.permissions.contains(needs(asked))))
    return 'keep' in asked ? given(asked.view, asked.keep) : takenOver(asked.view, asked.give)
  await chrome.storage.local.remove(ASKED)
  const site = 'keep' in asked ? asked.view.offer.site : asked.view.site
  if (('keep' in asked || asked.give) && !(await remembered(site, paired.address))?.give) await release(site.hosts)
  return undefined
}

/**
 * Queues the pick of `view` as the user answered: `give` hands the login on the site over, for this download alone
 * unless `keep`, which remembers the answer for the site. Called in the click's handler: see `ask`.
 */
export async function answer(view: ConsentView, give: boolean, keep: boolean): Promise<View> {
  if (give)
    return (await ask({ view, keep }))
      ? given(view, keep)
      : { ...view.offer, note: `未加入下载队列：浏览器不允许读取 ${hostsOf(view.offer.site)} 的登录信息` }
  if (keep) await remember(view.offer.site, view.offer.kernel, false)
  return send({ ...view.offer, ...(keep ? { login: false } : {}) }, view.choice)
}

/**
 * Lets the extension take over the downloads the site of `view` starts itself, `give` handing the login on the site
 * over with each. The answer is remembered, since it is for downloads still to come. Called in the click's handler.
 */
export async function takeOver(view: CaptureView, give: boolean): Promise<View> {
  return (await ask({ view, give })) ? takenOver(view, give) : { ...view, note: '浏览器没有允许扩展接管下载' }
}

const bytes = (n: number | undefined) =>
  n === undefined ? '' : n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 2 ** 20))} MB`
const groupDetail = ({ files, size }: SiteFileGroup) => [`${files.length} 个文件`, bytes(size)].filter(Boolean).join(' · ')
const ASKED_SAYS = { waiting: '等待批准', declined: '已拒绝' } as const
const fileDetail = ({ size, have, asked }: SiteFileOffer) =>
  [bytes(size), have ? '已在模型库中' : asked ? ASKED_SAYS[asked] : ''].filter(Boolean).join(' · ')

/** An element with its text; text only, as names come from the site. */
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag)
  made.textContent = text
  if (className) made.className = className
  return made
}

/** Draws the popup in `root` and keeps it current with what each click leads to. */
export function mount(root: HTMLElement): void {
  let current: View
  const show = (view: View) => {
    current = view
    root.replaceChildren(...render(view))
  }
  const draw = (work: Promise<View>, from?: OfferView) =>
    void work.then((next) => {
      if (!from || current === from) return show(next)
      // Another pick finished first. Keep its waiting rows, but never return to an offer the user left.
      if (current.kind !== 'offer' || current.kernel !== from.kernel || current.offer.id !== from.offer.id) return
      if (next.kind !== 'offer') return show(next)
      const waiting = new Map<string, SiteFileOffer>()
      for (const file of current.offer.files) if (file.asked === 'waiting') waiting.set(file.id, file)
      const files = next.offer.files.map((file) => waiting.get(file.id) ?? file)
      show({ ...next, offer: { ...next.offer, files } })
    })

  function item(label: string, detail: string, onClick: () => void): HTMLButtonElement {
    const button = element('button', '', 'item')
    button.append(element('span', label), element('small', detail))
    button.addEventListener('click', onClick)
    return button
  }

  /** 交给 and 不交给, each calling its handler in the click. */
  function choices(give: () => void, refuse: () => void): HTMLElement {
    const row = element('div', '', 'choices')
    const yes = element('button', '交给', 'primary')
    const no = element('button', '不交给')
    yes.addEventListener('click', give)
    no.addEventListener('click', refuse)
    row.append(yes, no)
    return row
  }

  /** A note, with the button that pairs again from the kept address `repair` when there is one. */
  function note(text = '', repair?: string): HTMLElement {
    const said = element('p', text, 'note')
    if (repair === undefined) return said
    const address = repair
    const again = element('button', '↻', 'icon')
    again.title = '重新配对'
    again.setAttribute('aria-label', '重新配对')
    again.addEventListener('click', () => show({ kind: 'pair', address }))
    const row = element('div', '', 'fault')
    row.append(said, again)
    return row
  }

  function render(view: View): HTMLElement[] {
    if (view.kind === 'note') return [note(view.text, view.repair)]
    if (view.kind === 'offer') {
      const { offer } = view
      const picked = (choice: Choice) => {
        root.querySelector('.note')?.replaceChildren('正在加入下载队列…')
        draw(pick(view, choice), view)
      }
      return [
        element('h1', offer.card.name),
        ...offer.groups.map((g) => item(`${g.name}（整个文件夹）`, groupDetail(g), () => picked({ group: g.id }))),
        ...offer.files.map((f) => item(f.name, fileDetail(f), () => picked({ file: f.id }))),
        note(view.note, view.repair),
      ]
    }
    if (view.kind === 'consent') {
      const { site, kernel } = view.offer
      const keep = Object.assign(element('input'), { type: 'checkbox' })
      const kept = element('label', '', 'check')
      kept.append(keep, '记住这个网站的选择')
      // `answer` asks the browser for the cookies while it counts the click as the user's, so it is called right here.
      return [
        element('p', `要把你在 ${hostsOf(site)} 的登录信息交给 ${kernel} 吗？只用于这次下载，下载结束后删除。`),
        kept,
        choices(
          () => draw(answer(view, true, keep.checked)),
          () => draw(answer(view, false, keep.checked)),
        ),
      ]
    }
    if (view.kind === 'capture') {
      const { site, kernel } = view
      return [
        element('p', `扩展可以接管 ${site.name} 自己开始的模型下载，改用 PiCreation 下载。`),
        element('p', `要把你在 ${hostsOf(site)} 的登录信息一并交给 ${kernel} 吗？只用于这些下载，每次下载结束后删除。`),
        element('p', '这个选择会记住，可以在扩展的选项里撤回', 'quiet'),
        choices(
          () => draw(takeOver(view, true)),
          () => draw(takeOver(view, false)),
        ),
        note(view.note),
      ]
    }
    const form = element('form')
    const address = Object.assign(element('input'), { name: 'address', value: view.address, required: true, spellcheck: false })
    address.placeholder = 'http://192.168.1.5:47600'
    const code = Object.assign(element('input'), { name: 'code', required: true, inputMode: 'numeric', maxLength: 6, autocomplete: 'off' })
    code.placeholder = '六位数字'
    const submit = element('button', '配对')
    const field = (text: string, input: HTMLInputElement) => {
      const label = element('label', text)
      label.append(input)
      return label
    }
    form.append(
      element('h1', '连接 PiCreation'),
      element('p', '在 PiCreation 的「模型库 › 获取模型」中点「连接浏览器扩展」，可看到地址和配对码', 'quiet'),
      field('PiCreation 地址', address),
      field('配对码', code),
      submit,
      element('p', view.note ?? '', 'note'),
    )
    form.addEventListener('submit', (event) => {
      event.preventDefault()
      submit.disabled = true
      // Called here, not after an await: `pair` asks for the permission while the browser counts the submit as the user's.
      draw(pairWith(address.value, code.value))
    })
    return [form]
  }

  root.replaceChildren(element('p', '正在读取模型信息…', 'quiet'))
  draw(opened())
}
