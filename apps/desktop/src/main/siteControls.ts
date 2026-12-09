/**
 * What a model site's window offers a person besides the page, decided without Electron so each is tested on its own:
 * the menu of what a model's page installs, the bar's navigation by key and by a typed address, and the window's title.
 */
import type { SiteOffer } from '@picreation/kernel/shared/sites'
import { sizeText } from '@picreation/kernel/shared/size'
import type { SiteMenu } from '../shared/site'
import type { SiteNavigation } from '../shared/siteBar'

/** The most example pictures the menu lists, so it stays short enough to read. */
const EXAMPLES = 6

const exampleLabel = (prompt: string) => {
  const line = prompt.replace(/\s+/g, ' ').trim()
  return `复现：${line.length > 40 ? `${line.slice(0, 40)}…` : line}`
}

/** The menu of `offer`: its groups (a model folder or a set of parts, downloaded whole), its files, its examples. */
export function menuOf(offer: SiteOffer): SiteMenu {
  const sized = (size: number | undefined) => (size === undefined ? [] : [sizeText(size)])
  const sections = [
    {
      heading: '整个文件夹',
      items: offer.groups.map((g) => ({ id: `g:${g.id}`, label: g.name, facts: [`${g.files.length} 个文件`, ...sized(g.size)] })),
    },
    {
      heading: '单个文件',
      items: offer.files.map((f) => ({ id: `f:${f.id}`, label: f.name, facts: sized(f.size), ...(f.have ? { have: true } : {}) })),
    },
    {
      heading: '示例图',
      items: (offer.examples ?? [])
        .slice(0, EXAMPLES)
        .map((e) => ({ id: `e:${e.index}`, label: exampleLabel(e.fields.prompt), facts: [] })),
    },
  ]
  return { title: offer.card.name, sections: sections.filter((s) => s.items.length > 0) }
}

/** What the menu's item `id` installs from `offer`; undefined for an id the menu of `offer` does not list. */
export function pickOf(offer: SiteOffer, id: unknown): { group: string } | { file: string } | { example: number } | undefined {
  if (typeof id !== 'string') return undefined
  const [kind, rest = ''] = [id.slice(0, 2), id.slice(2)]
  if (kind === 'g:' && offer.groups.some((g) => g.id === rest)) return { group: rest }
  if (kind === 'f:' && offer.files.some((f) => f.id === rest)) return { file: rest }
  const listed = (offer.examples ?? []).slice(0, EXAMPLES)
  if (kind === 'e:' && listed.some((e) => String(e.index) === rest)) return { example: Number(rest) }
  return undefined
}

/** A key as Electron's `before-input-event` tells it. */
export interface KeyInput {
  type: string
  key: string
  alt: boolean
  control: boolean
  meta: boolean
  shift: boolean
}

/**
 * What a key does in the window, as in a browser: Alt+←/→ (⌘[ / ⌘] on macOS) go back and forward, F5 or Ctrl+R
 * reloads, Ctrl+L or F6 goes to the address, Ctrl+W closes; `address` for the address, undefined for any other key.
 */
export function navKey(input: KeyInput, mac: boolean): SiteNavigation | 'address' | undefined {
  if (input.type !== 'keyDown') return undefined
  const { key, alt, control, meta, shift } = input
  const command = mac ? meta && !control : control && !meta
  if (!command && !alt && !shift && (key === 'F5' || key === 'F6')) return key === 'F5' ? 'reload' : 'address'
  if (alt && !command && !shift && !mac) {
    if (key === 'ArrowLeft') return 'back'
    if (key === 'ArrowRight') return 'forward'
  }
  if (!command || alt || shift) return undefined
  const lower = key.toLowerCase()
  // Not ⌘←/→, which the key reaches before a field does: in the address or a page's own field it moves to the line's end.
  if (mac && key === '[') return 'back'
  if (mac && key === ']') return 'forward'
  if (lower === 'r') return 'reload'
  if (lower === 'l') return 'address'
  if (lower === 'w') return 'close'
  return undefined
}

/**
 * The address typed into the bar, as a browser reads it: one with no scheme is https. Undefined for what is no web
 * address, such as a word with no dot, which has no page to go to.
 */
export function typedAddress(text: string): string | undefined {
  const typed = text.trim()
  if (!typed || /\s/.test(typed)) return undefined
  const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`)
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || !url.hostname.includes('.')) return undefined
  return url.href
}

/** The window's title: the page's, after the site's name unless it names the site already, as most do; the site's alone before it has one. */
export function windowTitle(page: string, site: string): string {
  if (!page) return site
  return page.toLowerCase().includes(site.toLowerCase()) ? page : `${page} — ${site}`
}
