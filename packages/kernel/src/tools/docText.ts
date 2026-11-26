/**
 * An HTML page as text a model reads well: its words with headings as `#` lines, list items, table rows with their
 * cells between `|`, code blocks fenced and inline code in backticks, and links that lead elsewhere as `[text](url)`.
 * Scripts, styles, images and the site's navigation are left out. It reads HTML forgivingly rather than to the
 * standard: what it gets wrong on a strange page costs a model a few odd characters, and a full parser is a dependency.
 */

/** Elements whose content is never text to read; those with raw content are cut out before the markup is read. */
const RAW = /<(script|style|noscript|template|textarea)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi
const SKIPPED = new Set(['svg', 'nav', 'select', 'button'])
const BLOCKS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'body',
  'caption',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'header',
  'hr',
  'main',
  'ol',
  'p',
  'section',
  'summary',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'title',
  'ul',
])

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  shy: '',
  zwj: '',
  zwnj: '',
  copy: '©',
  reg: '®',
  trade: '™',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  laquo: '«',
  raquo: '»',
  bull: '•',
  middot: '·',
  times: '×',
  divide: '÷',
  minus: '−',
  plusmn: '±',
  le: '≤',
  ge: '≥',
  ne: '≠',
  deg: '°',
  larr: '←',
  rarr: '→',
  uarr: '↑',
  darr: '↓',
  euro: '€',
  pound: '£',
  yen: '¥',
  cent: '¢',
  sect: '§',
  para: '¶',
}

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, name: string) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1))
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '�'
  })
}

const attribute = (attributes: string, name: string): string | undefined => {
  const found = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attributes)
  return found ? decode(found[1] ?? found[2] ?? found[3] ?? '') : undefined
}

/** A link's address as the text shows it: absolute http(s) only, as anchors and scripts lead nowhere for a reader. */
function linkTo(href: string | undefined, base: string): string | undefined {
  if (href === undefined || href.startsWith('#')) return undefined
  try {
    const url = new URL(href, base)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch {
    // An address no browser could follow is text without a link.
    return undefined
  }
}

/**
 * A page's comments, declarations, tags and text. A tag that fails to match gives up at the next `<`, and its attributes
 * start with a character a name cannot have, so the two never trade characters: a page of tags that never close takes
 * time in proportion to its length. This runs on the kernel's one thread, where a slow page would stall every project.
 * RAW's opening tag stops at the next `<` for the same reason.
 */
const TOKEN = /<!--[\s\S]*?(?:-->|$)|<![^<>]*>|<\?[^<>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:[^\w:<>-][^<>]*)?)>|([^<]+|<)/g

/** `html`, a page at `base` that its relative links are resolved against, as text. */
export function htmlToText(html: string, base: string): string {
  const out: string[] = []
  const code: string[] = []
  // Each link knows how many words or code blocks had been written when it opened, to tell whether it holds any.
  const links: { at: number; url: string | undefined; written: number }[] = []
  let written = 0
  const skipping: string[] = []
  const skipped = new Map<string, number>()
  let pre: string[] | undefined
  let cells = 0
  const endCode = (): void => {
    if (!pre) return
    out.push(`\n\ue000${code.length}\ue000\n`)
    code.push(pre.join('').replace(/^\n+/, '').trimEnd())
    written++
    pre = undefined
  }
  // Code blocks keep their spaces and lines, so they wait as numbered marks until the rest is tidied.
  const source = html.replaceAll('\ue000', '').replace(RAW, ' ')
  for (const [, closing, tagName, attributes = '', text] of source.matchAll(TOKEN)) {
    if (text !== undefined) {
      if (skipping.length) continue
      if (pre) pre.push(decode(text))
      else {
        const words = decode(text).replace(/\s+/g, ' ')
        out.push(words)
        if (words.trim()) written++
      }
      continue
    }
    if (tagName === undefined) continue
    const tag = tagName.toLowerCase()
    const open = closing !== '/'
    if (SKIPPED.has(tag)) {
      if (!open && skipped.get(tag)) {
        for (const left of skipping.splice(skipping.lastIndexOf(tag))) skipped.set(left, (skipped.get(left) ?? 1) - 1)
      } else if (open && !attributes.endsWith('/')) {
        skipping.push(tag)
        skipped.set(tag, (skipped.get(tag) ?? 0) + 1)
      }
      continue
    }
    if (skipping.length) continue
    if (pre) {
      if (tag === 'pre' && !open) endCode()
      else if (tag === 'br') pre.push('\n')
      continue
    }
    const heading = /^h([1-6])$/.exec(tag)
    if (heading) out.push(open ? `\n\n${'#'.repeat(Number(heading[1]))} ` : '\n\n')
    else if (tag === 'pre' && open) pre = []
    else if (tag === 'br') out.push('\n')
    else if (tag === 'li' && open) out.push('\n- ')
    else if (tag === 'tr' && open) {
      cells = 0
      out.push('\n')
    } else if ((tag === 'td' || tag === 'th') && open) out.push(cells++ > 0 ? ' | ' : '')
    else if (tag === 'code') out.push('`')
    else if (tag === 'a' && open) {
      const url = linkTo(attribute(attributes, 'href'), base)
      links.push({ at: out.length, url, written })
      if (url) out.push('[')
    } else if (tag === 'a') {
      const link = links.pop()
      if (link?.url) {
        if (written === link.written) out[link.at] = ''
        else out.push(`](${link.url})`)
      }
    } else if (BLOCKS.has(tag)) out.push('\n')
  }
  endCode()
  const lines = out
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
  const kept = lines.filter((line, i) => line !== '' || (i > 0 && lines[i - 1] !== ''))
  return kept
    .join('\n')
    .trim()
    .replace(/\ue000(\d+)\ue000/g, (_, i: string) => `\`\`\`\n${code[Number(i)] ?? ''}\n\`\`\``)
}
