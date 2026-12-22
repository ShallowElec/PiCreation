/**
 * What a file says of whose it is, what it may be used for, and whether AI made it: a picture in XMP, which is RDF written
 * as XML, or in the older IPTC records; a video or a sound in its tags.
 */
import type { MaterialRights } from '../shared/materials.ts'

const NAMESPACES = {
  dc: 'http://purl.org/dc/elements/1.1/',
  rights: 'http://ns.adobe.com/xap/1.0/rights/',
  cc: 'http://creativecommons.org/ns#',
  plus: 'http://ns.useplus.org/ldf/xmp/1.0/',
  iptc: 'http://iptc.org/std/Iptc4xmpExt/2008-02-29/',
  /** China's label of what AI made (TC260-PG-20259A). */
  label: 'http://www.tc260.org.cn/ns/AIGC/1.0/',
}
type Namespace = keyof typeof NAMESPACES

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' }
const unescaped = (text: string) =>
  text
    .replace(/&(?:#(\d{1,7})|#x([\da-f]{1,6})|(lt|gt|quot|apos|amp));/gi, (all, decimal, hex, name) => {
      if (name) return ENTITIES[(name as string).toLowerCase()]!
      const code = decimal ? Number(decimal) : parseInt(hex as string, 16)
      return code <= 0x10ffff ? String.fromCodePoint(code) : all
    })
    .trim()

/**
 * Reads properties of the XMP `packet`, whatever prefix it gives a namespace, and whether it writes one as an attribute,
 * as text, as a link or as a list, whose entry for any language comes first.
 */
function propertiesOf(packet: string): (of: Namespace, name: string) => string[] {
  const prefixes = [...packet.matchAll(/\bxmlns:([\w.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, prefix, one, other]) => ({
    prefix,
    of: one ?? other,
  }))
  return (of, name) => {
    const values: string[] = []
    for (const prefix of new Set(prefixes.filter((known) => known.of === NAMESPACES[of]).map((known) => known.prefix))) {
      const property = `${prefix}:${name}`
      for (let at = packet.indexOf(property); at !== -1; at = packet.indexOf(property, at + 1)) {
        const after = at + property.length
        if (packet[at - 1] !== '<') {
          const [, one, other] = /^\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(packet.slice(after, after + 20_000)) ?? []
          if (/\s/.test(packet[at - 1] ?? '')) values.push(one ?? other ?? '')
          continue
        }
        const opened = packet.indexOf('>', after)
        const tag = packet.slice(after, opened)
        if (opened === -1 || !/^[\s/]|^$/.test(tag)) continue
        const [, link = ''] = /\bresource\s*=\s*["']([^"']*)["']/.exec(tag) ?? []
        values.push(link)
        const closed = packet.indexOf(`</${property}`, opened)
        if (tag.endsWith('/') || closed === -1) continue
        const inside = packet.slice(opened + 1, Math.min(closed, opened + 20_000))
        const entries = [...inside.matchAll(/<[\w.-]+:li\b([^>]*)>([^<]*)/g)]
        entries.sort((a, b) => Number(b[1]!.includes('x-default')) - Number(a[1]!.includes('x-default')))
        values.push(...(entries.length > 0 ? entries.map((entry) => entry[2]!) : [inside.replace(/<!\[CDATA\[|\]\]>/g, '')]))
      }
    }
    return values.map(unescaped).filter(Boolean)
  }
}

/**
 * Text from before UTF-8 was usual, which does not say what its letters are: Chinese if every byte past ASCII is one of a
 * pair as GB 2312 has them, else Western.
 */
function oldText(bytes: Uint8Array): string {
  const chinese = /^(?:[\0-\x7f]|[\xa1-\xa3\xb0-\xf7][\xa1-\xfe])*$/.test(Buffer.from(bytes).toString('latin1'))
  return new TextDecoder(chinese ? 'gbk' : 'windows-1252').decode(bytes)
}

/** The texts of a picture's IPTC records by their number. */
function recordsOf(block: Uint8Array): Map<number, string[]> {
  const bytes = Buffer.from(block.buffer, block.byteOffset, block.length)
  const found = new Map<number, Buffer[]>()
  let utf8 = false
  // In a JPEG they are one of the parts of a block of Photoshop's, the one numbered 0x0404, and follow one another there.
  let at = bytes.indexOf(0x1c, Math.max(0, bytes.indexOf('8BIM\x04\x04')))
  while (at !== -1 && bytes[at] === 0x1c && at + 5 <= bytes.length) {
    const [section, number, length] = [bytes[at + 1]!, bytes[at + 2]!, bytes.readUInt16BE(at + 3)]
    const value = bytes.subarray(at + 5, at + 5 + length)
    if (section === 1 && number === 90) utf8 = value.equals(Buffer.from('\x1b%G'))
    if (section === 2 && value.length === length) found.set(number, [...(found.get(number) ?? []), value])
    at += 5 + length
  }
  const text = (value: Buffer) => {
    const said = new TextDecoder().decode(value)
    // What is older than the mark for UTF-8 is rarely UTF-8 by chance.
    return (utf8 || !said.includes('\ufffd') ? said : oldText(value)).replaceAll('\0', '').trim()
  }
  return new Map([...found].map(([number, values]) => [number, values.map(text).filter(Boolean)]))
}

/** A Creative Commons licence, by its address, as people call it. */
function commonsOf(text: string): string | undefined {
  const [, terms, version, tool] = /creativecommons\.org\/(?:licenses\/([a-z-]+)\/(\d\.\d)|publicdomain\/(zero|mark)\b)/i.exec(text) ?? []
  if (terms) return `CC ${terms.toUpperCase()} ${version}`
  return tool && (tool.toLowerCase() === 'zero' ? 'CC0 1.0' : '公有领域')
}

/** Whether AI made it, as China's label says, whose value is JSON, alone or under its own name. */
function labelled(value: string): MaterialRights['ai'] {
  let label: unknown
  try {
    const said = JSON.parse(value) as { AIGC?: { Label?: unknown }; Label?: unknown } | null
    label = String(said?.AIGC?.Label ?? said?.Label)
  } catch {
    return undefined // a label that is not in the standard's form says nothing
  }
  return label === '1' ? 'made' : label === '2' || label === '3' ? 'maybe' : undefined
}

/** The kinds of source that have to do with AI, of those IPTC lists. */
const SOURCES: Record<string, MaterialRights['ai']> = {
  trainedAlgorithmicMedia: 'made',
  compositeWithTrainedAlgorithmicMedia: 'partly',
  compositeSynthetic: 'partly',
}

/** What a file says of its rights, as a material has it. */
interface Rights {
  author?: string
  licence?: string
  rights?: MaterialRights
}

/** Puts together what was found, `links` being where its licence can be read, or got. */
function rightsFrom(said: {
  author: string | undefined
  copyright: string | undefined
  terms: string | undefined
  links: string[]
  ai: MaterialRights['ai']
}): Rights {
  const { links, ai } = said
  const author = said.author?.slice(0, 300)
  const copyright = said.copyright?.slice(0, 2000)
  const terms = said.terms?.slice(0, 2000)
  const url = links.find((link) => /^https?:\/\//i.test(link) && link.length <= 4000)
  const licence = commonsOf([...links, terms, copyright].join(' '))
  const rights = { ...(copyright && { copyright }), ...(terms && { terms }), ...(url && { url }), ...(ai && { ai }) }
  return { ...(author && { author }), ...(licence && { licence }), ...(Object.keys(rights).length > 0 && { rights }) }
}

/** What the file of a picture with this XMP packet and these IPTC records says of its rights. */
export function rightsOf(xmp: string | undefined, iptc: Uint8Array | undefined): Rights {
  const read = propertiesOf(xmp ?? '')
  const records = recordsOf(iptc ?? new Uint8Array())
  const creators = read('dc', 'creator')
  const source = read('iptc', 'DigitalSourceType')[0]?.split('/').at(-1) ?? ''
  return rightsFrom({
    author: [...new Set(creators.length > 0 ? creators : (records.get(80) ?? []))].join('、'),
    copyright: read('dc', 'rights')[0] ?? records.get(116)?.[0],
    terms: read('rights', 'UsageTerms')[0],
    links: [...read('cc', 'license'), ...read('rights', 'WebStatement'), ...read('plus', 'LicensorURL')],
    ai: read('label', 'AIGC').map(labelled)[0] ?? SOURCES[source],
  })
}

/** What the tags of a video or a sound, as FFmpeg reads them, say of its rights. Their names come in any case. */
export function rightsInTags(tags: Record<string, string>): Rights {
  const said = new Map(Object.entries(tags).map(([name, value]) => [name.toLowerCase(), value]))
  const text = (name: string) => {
    const value = said.get(name)?.trim() ?? ''
    // Old tags say Western for whatever they are in, and FFmpeg believes them.
    const readable = /^[\0-\xff]*$/.test(value) ? oldText(Buffer.from(value, 'latin1')) : value
    return readable.includes('\ufffd') ? undefined : readable
  }
  const label = said.get('aigc')
  return rightsFrom({
    author: text('artist'),
    copyright: text('copyright'),
    terms: text('terms_of_use'),
    links: [text('license') ?? ''],
    ai: label === undefined ? undefined : labelled(label),
  })
}
