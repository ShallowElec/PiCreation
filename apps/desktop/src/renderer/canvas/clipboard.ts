/**
 * Pictures on the clipboard: what ⌘C puts there and ⌘V reads back, so a copy survives switching projects. Other apps
 * get the prompts as plain text; the cards travel as JSON inside the HTML beside it (`transfer`), as design tools keep
 * their own data there, so a text field pasted into gets words and never the data. The connections among the copied pictures go with them; connections to pictures left behind do not, so a
 * picture copied without the text that gives it its description carries that description in its own recipe instead.
 * The text can be pasted anywhere, so it names no path: its models by hash or name (`pathFreeChanges`), and not the
 * project it was copied from, whose files a paste finds by their hashes among the person's projects.
 */
import type { ProjectDocument } from '@picreation/core'
import { choicesNamed, pathFreeChanges, type StepFields } from '@picreation/kernel/shared/exported'
import { ASSET_ID, PROMPT, promptSource, readImage, runRecipe, type Offering } from '@picreation/kernel/shared/image'
import { readText } from '@picreation/kernel/shared/text'
import type { Point, Rect } from './camera'
import { bounds, cardRect, clearSpot, nodeRect } from './geometry'

export interface Copied {
  kind: 'picreation/pictures'
  nodes: { key: string; type: string; position: Point; params: Record<string, unknown> }[]
  edges: { from: string; to: string; port: string; fromPort: string }[]
}

/** The cards of `ids` as copied, `fields` giving each edit step kind's settings. */
export function copy(doc: ProjectDocument, ids: Iterable<string>, fields: StepFields): Copied | null {
  const chosen = new Set([...ids].filter((id) => doc.nodes[id]))
  if (chosen.size === 0) return null
  return {
    kind: 'picreation/pictures',
    nodes: [...chosen].flatMap((id) => {
      const node = doc.nodes[id]
      if (!node) return []
      const p = readImage(node)
      if (!p) return [{ key: id, type: node.type, position: node.position, params: node.params }]
      const source = promptSource(doc, id)
      const drawn = p.recipe && source && !chosen.has(source.edge.from.node) ? { ...p, recipe: runRecipe(doc, id, p.recipe) } : p
      const params = { ...node.params, ...(drawn === p ? {} : { recipe: drawn.recipe }), ...pathFreeChanges(drawn, fields) }
      return [{ key: id, type: node.type, position: node.position, params }]
    }),
    edges: Object.values(doc.edges)
      .filter((e) => chosen.has(e.from.node) && chosen.has(e.to.node))
      .map((e) => ({ from: e.from.node, to: e.to.node, port: e.to.port, fromPort: e.from.port })),
  }
}

/**
 * The copied pictures with each edit step model and ControlNet that the copy named by its file's name alone named again
 * as the choice of `info` of that name (`choicesNamed`), so a paste on the machine of the copy keeps them.
 */
export function namedHere(nodes: Copied['nodes'], info: Offering, fields: StepFields): Copied['nodes'] {
  return nodes.map((n) => {
    const p = readImage({ id: n.key, type: n.type, position: n.position, params: n.params as never })
    return p ? { ...n, params: { ...n.params, ...choicesNamed(p, info, fields) } } : n
  })
}

/** The HTML attribute that holds the copied cards, as URI-encoded JSON: no quote or ampersand to escape. */
const DATA = 'data-picreation-pictures'

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/**
 * What goes on the clipboard for `copied`: its prompts, once each, as plain text, and the cards in HTML around them. A
 * picture whose description comes from a copied text gives none of its own: the text's words are the ones it is drawn
 * from.
 */
export function transfer(copied: Copied): { text: string; html: string } {
  const described = new Set(copied.edges.flatMap((e) => (e.port === PROMPT ? [e.to] : [])))
  const prompts = copied.nodes.flatMap((n) => {
    const node = { id: n.key, type: n.type, position: n.position, params: n.params as never }
    const words = readText(node)?.text ?? (described.has(n.key) ? '' : (readImage(node)?.recipe?.prompt ?? ''))
    return words.trim() ? [words.trim()] : []
  })
  const text = [...new Set(prompts)].join('\n\n')
  return { text, html: `<span ${DATA}="${encodeURIComponent(JSON.stringify(copied))}">${escapeHtml(text)}</span>` }
}

/**
 * The clipboard's HTML as copied pictures, or null when it is anything else. The system may wrap the fragment in a
 * document of its own (Windows does), so the attribute is looked for rather than the whole HTML read.
 */
export function readCopied(html: string): Copied | null {
  const found = new RegExp(`${DATA}="([^"]*)"`).exec(html)?.[1]
  if (!found) return null
  try {
    const value = JSON.parse(decodeURIComponent(found)) as Partial<Copied>
    return value.kind === 'picreation/pictures' && Array.isArray(value.nodes) && Array.isArray(value.edges) ? (value as Copied) : null
  } catch {
    return null // mangled on the way: no pictures to paste
  }
}

/**
 * The copied pictures moved so that together they are centred on `at`, or on the nearest place there clear of the cards
 * at `others` (`clearSpot`), keeping their places to one another: pasting twice in one place does not stack the copies.
 * Inside world box `view` when there is such a place there, as a new card lands clear of the tool rail and the window's
 * edges.
 */
export function placed(copied: Copied, at: Point, others: Rect[], view?: Rect): Copied['nodes'] {
  const rects = copied.nodes.map((n) => {
    const node = { id: n.key, type: n.type, position: n.position, params: n.params as never }
    const p = readImage(node)
    return p ? nodeRect(node, p) : cardRect(node)
  })
  const box = bounds(rects) ?? { x: at.x, y: at.y, w: 0, h: 0 }
  const middle = clearSpot(at, box, others, view)
  const dx = middle.x - (box.x + box.w / 2)
  const dy = middle.y - (box.y + box.h / 2)
  return copied.nodes.map((n) => ({ ...n, position: { x: n.position.x + dx, y: n.position.y + dy } }))
}

/**
 * Every file the copied pictures refer to, so they can be brought over from another project: their pictures and the
 * workflow file a recipe's model came from.
 */
export function assetsOf(copied: Copied): string[] {
  const found = new Set<string>()
  // A video's poster is a file of its own beside the video.
  const add = (m: { asset?: unknown; poster?: unknown }) => {
    // A plugin's node type keeps params nothing checks, and the kernel refuses a paste naming anything but asset ids.
    for (const v of [m.asset, m.poster]) if (typeof v === 'string' && ASSET_ID.test(v)) found.add(v)
  }
  for (const n of copied.nodes) {
    const { results = [], recipe } = n.params as {
      results?: { asset?: unknown; poster?: unknown }[]
      recipe?: { source?: { asset?: unknown } } | null
    }
    for (const r of results) add(r)
    if (recipe?.source) add(recipe.source)
    // Edit steps keep files of their own: each step's output and every variant its run made, which can be chosen as the
    // output later, and those their settings name, such as a painted mask.
    const { outputs = {}, steps = [] } = n.params as {
      outputs?: Record<string, { asset?: unknown; poster?: unknown; variants?: { asset?: unknown; poster?: unknown }[] }>
      steps?: { settings?: Record<string, unknown> }[]
    }
    for (const o of Object.values(outputs)) for (const m of [o, ...(o.variants ?? [])]) add(m)
    for (const st of steps) for (const v of Object.values(st.settings ?? {})) if (typeof v === 'string' && ASSET_ID.test(v)) found.add(v)
  }
  return [...found]
}
