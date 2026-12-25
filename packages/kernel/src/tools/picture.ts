/**
 * Pictures handed to agents: a project picture made small enough for a model's context, and a schematic of what a page
 * shows, drawn here from the document rather than captured from the page, so it needs no page and comes out the same
 * for the same canvas.
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import type { OverlayOptions, Sharp } from 'sharp'
import { loadSharp } from '../loadSharp'
import { frameBox, membersOf, readFrame, type Box, type FrameParams } from '../shared/frame'
import { nodeRect, readImage, shownResult, sockets, type ImageParams, type Socket } from '../shared/image'
import { cardRect } from '../shared/layout'
import { stillOf } from '../shared/media'
import { roleHue } from '../shared/roles'
import { readNote, readText, type TextParams } from '../shared/text'
import { steppedWidth, type ThumbWidth } from '../shared/thumbs'
import type { ClientView } from '../shared/view'

/** The longest side of a picture an agent is given: what vision models take without scaling it down again. */
const MAX_SIDE = 1024

export interface AgentPicture {
  mime: 'image/webp'
  /** Base64. */
  data: string
}

const webp = async (image: Sharp): Promise<AgentPicture> => ({
  mime: 'image/webp',
  data: (await image.webp({ quality: 80 }).toBuffer()).toString('base64'),
})

/** The picture at `path` as it shows, as a WebP of at most `max` pixels on its longest side, never enlarged. */
export async function downscale(path: string, max = MAX_SIDE): Promise<AgentPicture> {
  const image = (await loadSharp())(path).autoOrient()
  return webp(image.resize({ width: max, height: max, fit: 'inside', withoutEnlargement: true }))
}

export interface ScenePicture {
  id: string
  node: NodeRecord
  p: ImageParams
  rect: Box
  /** The collapsed frame it is folded into, which the page shows in its place. */
  hidden?: string
}

/** A text, or a note, which holds the same. */
export interface SceneText {
  id: string
  t: TextParams
  rect: Box
  /** The collapsed frame it is folded into, which the page shows in its place. */
  hidden?: string
}

export interface SceneFrame {
  id: string
  f: FrameParams
  box: Box
  members: string[]
}

/**
 * The pictures, texts, notes and frames of `doc` where the page draws them. Nodes that only a plugin draws have no box
 * here.
 */
export function sceneOf(doc: ProjectDocument): {
  pictures: ScenePicture[]
  texts: SceneText[]
  notes: SceneText[]
  frames: SceneFrame[]
} {
  const pictures = Object.values(doc.nodes).flatMap((node) => {
    const p = readImage(node)
    return p ? [{ id: node.id, node, p, rect: nodeRect(node, p) }] : []
  })
  const cards = (read: typeof readText) =>
    Object.values(doc.nodes).flatMap((node) => {
      const t = read(node)
      return t ? [{ id: node.id, t, rect: cardRect(node) }] : []
    })
  const texts = cards(readText)
  const notes = cards(readNote)
  // A text or a note folds into a collapsed frame as a picture does, as on the page.
  const rects = new Map([...pictures, ...texts, ...notes].map((s) => [s.id, s.rect]))
  const frames = Object.values(doc.nodes).flatMap((node) => {
    const f = readFrame(node)
    return f ? [{ id: node.id, f, box: frameBox(node, f), members: membersOf(doc, node.id, (n) => rects.get(n.id) ?? null) }] : []
  })
  const folded = new Map(frames.filter((s) => s.f.collapsed).flatMap((s) => s.members.map((m): [string, string] => [m, s.id])))
  const fold = <T extends { id: string }>(s: T): T & { hidden?: string } => {
    const hidden = folded.get(s.id)
    return hidden === undefined ? s : { ...s, hidden }
  }
  return { pictures: pictures.map(fold), texts: texts.map(fold), notes: notes.map(fold), frames }
}

/** An oklch colour in sRGB hex, since the SVG renderer does not read oklch. */
function oklch(l: number, c: number, hue: number): string {
  const a = c * Math.cos((hue * Math.PI) / 180)
  const b = c * Math.sin((hue * Math.PI) / 180)
  const lms = [l + 0.3963377774 * a + 0.2158037573 * b, l - 0.1055613458 * a - 0.0638541728 * b, l - 0.0894841775 * a - 1.291485548 * b]
  const [L, M, S] = lms.map((v) => v ** 3) as [number, number, number]
  const linear = [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ]
  const channel = (v: number) => {
    const x = Math.min(1, Math.max(0, v))
    const gamma = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055
    return Math.round(gamma * 255)
      .toString(16)
      .padStart(2, '0')
  }
  return `#${linear.map(channel).join('')}`
}

/** A line's colour: the lightness and chroma of the page's lines (`--stroke` in shell.css) at the role's hue. */
const lineColour = (role: Socket) => oklch(0.8, 0.11, roleHue[role])

const BACKGROUND = '#0b0d14'
const EMPTY = '#2a2f3d'
const FRAME_LINE = '#8a90a6'
const FRAME_CARD = '#1c2030'
/** A text's card: the frame card's tone, tinted to the hue of text lines. */
const TEXT_CARD = oklch(0.3, 0.05, roleHue.prompt)

const escape = (text: string) =>
  text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch] ?? ch)

const svg = (width: number, height: number, body: string[]): OverlayOptions => ({
  input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body.join('')}</svg>`),
  left: 0,
  top: 0,
})

/**
 * What the page `view` is looking at, drawn from `doc` as a WebP of at most 1024 pixels on its longest side and never
 * more than the page's own pixels: each picture's thumbnail (from `thumbnail`) at its place, frames as named outlines,
 * texts and notes as cards with their names and the start of their words, lines in their roles' colours, the selection
 * with a light contour, and each picture's, text's and note's handle (`label`) in its corner, so a model can tie what it
 * sees to the records it reads.
 */
export async function composeView(
  doc: ProjectDocument,
  view: ClientView,
  thumbnail: (asset: string, width: ThumbWidth) => Promise<Uint8Array | null>,
  label: (id: string) => string,
): Promise<AgentPicture & { width: number; height: number }> {
  const sharp = await loadSharp()
  const { x: vx, y: vy, width: vw, height: vh, zoom } = view.viewport
  const long = Math.max(1, Math.min(MAX_SIDE, Math.round(Math.max(vw, vh) * zoom)))
  const width = vw >= vh ? long : Math.max(1, Math.round((long * vw) / vh))
  const height = vw >= vh ? Math.max(1, Math.round((long * vh) / vw)) : long
  const scale = width / vw
  const at = (r: Box): Box => ({ x: (r.x - vx) * scale, y: (r.y - vy) * scale, w: r.w * scale, h: r.h * scale })
  const box = (r: Box) => `x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}"`

  const { pictures, texts, notes, frames } = sceneOf(doc)
  const shown = pictures.flatMap((s) => (s.hidden === undefined ? [{ ...s, r: at(s.rect) }] : []))
  const cards = [...texts, ...notes].flatMap((s) => (s.hidden === undefined ? [{ ...s, r: at(s.rect) }] : []))
  const rects = new Map([...shown, ...cards].map((s) => [s.id, s.r]))
  const below: string[] = []
  const above: string[] = []
  const handleLabel = (id: string, r: Box) => {
    const name = escape(label(id))
    above.push(
      `<rect x="${r.x}" y="${r.y}" width="${8 + 7.5 * name.length}" height="18" fill="#000000" fill-opacity="0.6"/>`,
      `<text x="${r.x + 4}" y="${r.y + 13}" font-family="sans-serif" font-size="12" fill="#ffffff">${name}</text>`,
    )
  }
  for (const { f, box: b } of frames) {
    const r = at(b)
    below.push(
      f.collapsed
        ? `<rect ${box(r)} rx="6" fill="${FRAME_CARD}"/>`
        : `<rect ${box(r)} rx="6" fill="none" stroke="${FRAME_LINE}" stroke-width="1.5"/>`,
    )
    above.push(`<text x="${r.x + 6}" y="${r.y + 16}" font-family="sans-serif" font-size="13" fill="#d8dbe6">${escape(f.name)}</text>`)
  }
  for (const edge of Object.values(doc.edges)) {
    const role = sockets.find((r) => r === edge.to.port)
    const from = rects.get(edge.from.node)
    const to = rects.get(edge.to.node)
    if (!role || !from || !to) continue
    below.push(
      `<line x1="${from.x + from.w}" y1="${from.y + from.h / 2}" x2="${to.x}" y2="${to.y + to.h / 2}" stroke="${lineColour(role)}" stroke-width="2"/>`,
    )
  }

  const selected = new Set(view.selection)
  const outline = (r: Box) =>
    above.push(`<rect ${box({ x: r.x - 2, y: r.y - 2, w: r.w + 4, h: r.h + 4 })} fill="none" stroke="#ffffff" stroke-width="2"/>`)
  for (const { id, t, r } of cards) {
    below.push(`<rect ${box(r)} rx="6" fill="${TEXT_CARD}"/>`)
    // Its name and the start of its words under the handle, only where the card has room for them: a character of
    // 12 px type is at most 12 px wide.
    const words = [...t.text.replace(/\s+/g, ' ').trim()]
    const fits = Math.floor((r.w - 12) / 12)
    if (r.h >= 60)
      above.push(
        `<text x="${r.x + 6}" y="${r.y + 34}" font-family="sans-serif" font-size="13" fill="#d8dbe6">${escape(t.name)}</text>`,
        `<text x="${r.x + 6}" y="${r.y + 52}" font-family="sans-serif" font-size="12" fill="#a9adbd">${escape(words.length > fits ? `${words.slice(0, fits - 1).join('')}…` : words.join(''))}</text>`,
      )
    if (selected.has(id)) outline(r)
    handleLabel(id, r)
  }

  const layers: OverlayOptions[] = []
  for (const { id, p, r } of shown) {
    const left = Math.max(0, Math.floor(r.x))
    const top = Math.max(0, Math.floor(r.y))
    const right = Math.min(width, Math.ceil(r.x + r.w))
    const bottom = Math.min(height, Math.ceil(r.y + r.h))
    if (right <= left || bottom <= top) continue
    const result = shownResult(p)
    const still = result && stillOf(result)
    const bytes = still === undefined ? null : await thumbnail(still, steppedWidth(r.w, 1) ?? MAX_SIDE)
    if (bytes) layers.push({ input: await visiblePart(bytes, r, { left, top, right, bottom }), left, top })
    else below.push(`<rect ${box(r)} fill="${EMPTY}"/>`)
    if (selected.has(id)) outline(r)
    handleLabel(id, r)
  }

  const image = sharp({ create: { width, height, channels: 3, background: BACKGROUND } }).composite([
    svg(width, height, below),
    ...layers,
    svg(width, height, above),
  ])
  return { ...(await webp(image)), width, height }
}

/**
 * The part of the thumbnail `bytes` that falls on the canvas, scaled to it, for a picture drawn at `r`. Cut before it
 * is scaled, so a picture zoomed far past the canvas is never enlarged whole.
 */
async function visiblePart(bytes: Uint8Array, r: Box, on: { left: number; top: number; right: number; bottom: number }): Promise<Buffer> {
  const source = (await loadSharp())(bytes)
  const { width: tw = 1, height: th = 1 } = await source.metadata()
  const cut = (from: number, to: number, start: number, size: number, of: number) => {
    const a = Math.min(of - 1, Math.max(0, Math.floor(((from - start) / size) * of)))
    const b = Math.max(a + 1, Math.min(of, Math.ceil(((to - start) / size) * of)))
    return [a, b - a] as const
  }
  const [left, w] = cut(on.left, on.right, r.x, r.w, tw)
  const [top, h] = cut(on.top, on.bottom, r.y, r.h, th)
  return source
    .extract({ left, top, width: w, height: h })
    .resize(on.right - on.left, on.bottom - on.top, { fit: 'fill' })
    .png()
    .toBuffer()
}
