/**
 * The popup: pairing with a kernel while there is none, else the files the model on the active tab's page offers, one
 * of which a click sends to the kernel's download queue. What it shows is a `View`, made by `opened`, `pairWith` and
 * `send` without the page, and drawn by `mount`.
 */
import type { SiteFileGroup, SiteFileOffer, SiteOffer } from '@picreation/kernel/shared/sites'
import { kernel, pair, pairing, type Pairing, siteOf, Unpaired } from './kernel'
import { lookUp } from './tab'

/** A file of an offer by its id, or one of its groups whole. */
export type Choice = { file: string } | { group: string }

/** `repair`, on a failure while paired, is the kept kernel's address, which pairing again starts from. */
export type View =
  | { kind: 'pair'; address: string; note?: string }
  | { kind: 'note'; text: string; repair?: string }
  | { kind: 'offer'; offer: SiteOffer; note?: string; repair?: string }

const NOT_A_MODEL: View = { kind: 'note', text: '这个页面不是已知网站的模型页' }

/**
 * Pairing again on a refused token; any other failure shown, in the offer's place when there is one, with a way to
 * pair again, since the kernel may have moved: the app's takes a new port at each launch unless remote access is on.
 * The kept pairing stays until a new one is made.
 */
async function shown(paired: Pairing, work: () => Promise<View>, offer?: SiteOffer): Promise<View> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof Unpaired) return { kind: 'pair', address: error.address, note: error.message }
    const text = error instanceof Error ? error.message : String(error)
    const repair = paired.address
    return offer ? { kind: 'offer', offer, note: text, repair } : { kind: 'note', text, repair }
  }
}

/** What the popup shows when it opens: pairing, or what the page in the active tab offers. */
export async function opened(): Promise<View> {
  const paired = await pairing()
  if (!paired) return { kind: 'pair', address: '' }
  return shown(paired, async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    const page = tab?.url
    if (tab?.id === undefined || !page) return NOT_A_MODEL
    const rule = await siteOf(paired, page)
    if (!rule) return NOT_A_MODEL
    const step = await lookUp(paired, tab.id, rule, page)
    if ('offer' in step)
      return step.offer.files.length || step.offer.groups.length
        ? { kind: 'offer', offer: step.offer }
        : { kind: 'note', text: '这个模型页没有可下载的文件' }
    // A site with no API that describes its models hands over only the downloads it starts itself.
    if ('capture' in step) return { kind: 'note', text: '这个网站的模型要在 PiCreation 的网站窗口里，用网站自己的下载按钮下载' }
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

/** Queues `choice` of `offer` in the kernel's downloads, with no cookie: the kernel downloads it as it would anyone's. */
export async function send(offer: SiteOffer, choice: Choice): Promise<View> {
  const paired = await pairing()
  if (!paired) return { kind: 'pair', address: '' }
  return shown(
    paired,
    async () => {
      const chosen = 'group' in choice ? { group: choice.group } : { files: [choice.file] }
      const { queued } = await kernel(paired).downloadModel({ offer: offer.id, ...chosen })
      return { kind: 'offer', offer, note: queued.length ? '已加入下载队列' : '模型库中已有' }
    },
    offer,
  )
}

const bytes = (n: number | undefined) =>
  n === undefined ? '' : n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.max(1, Math.round(n / 2 ** 20))} MB`
const groupDetail = ({ files, size }: SiteFileGroup) => [`${files.length} 个文件`, bytes(size)].filter(Boolean).join(' · ')
const fileDetail = ({ size, have }: SiteFileOffer) => [bytes(size), have ? '已在模型库中' : ''].filter(Boolean).join(' · ')

/** An element with its text; text only, as names come from the site. */
function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const made = document.createElement(tag)
  made.textContent = text
  if (className) made.className = className
  return made
}

/** Draws the popup in `root` and keeps it current with what each click leads to. */
export function mount(root: HTMLElement): void {
  const draw = (work: Promise<View>) => void work.then((view) => root.replaceChildren(...render(view)))

  function item(label: string, detail: string, onClick: () => void): HTMLButtonElement {
    const button = element('button', '', 'item')
    button.append(element('span', label), element('small', detail))
    button.addEventListener('click', onClick)
    return button
  }

  /** The note of `view`, with the button that pairs again from the kept address when it has one. */
  function note(view: Exclude<View, { kind: 'pair' }>, text = ''): HTMLElement {
    const said = element('p', text, 'note')
    if (view.repair === undefined) return said
    const address = view.repair
    const again = element('button', '↻', 'icon')
    again.title = '重新配对'
    again.setAttribute('aria-label', '重新配对')
    again.addEventListener('click', () => root.replaceChildren(...render({ kind: 'pair', address })))
    const row = element('div', '', 'fault')
    row.append(said, again)
    return row
  }

  function render(view: View): HTMLElement[] {
    if (view.kind === 'note') return [note(view, view.text)]
    if (view.kind === 'offer') {
      const { offer } = view
      const pick = (choice: Choice) => {
        root.querySelector('.note')?.replaceChildren('正在加入下载队列…')
        draw(send(offer, choice))
      }
      return [
        element('h1', offer.card.name),
        ...offer.groups.map((g) => item(`整个文件夹 · ${g.name}`, groupDetail(g), () => pick({ group: g.id }))),
        ...offer.files.map((f) => item(f.name, fileDetail(f), () => pick({ file: f.id }))),
        note(view, view.note),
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
      element('p', '在 PiCreation 的 ✦ → 模型网站 → 连接浏览器扩展 里可以看到内核地址和配对码', 'quiet'),
      field('内核地址', address),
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
