import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Layer as PsdLayer } from 'ag-psd'
import { codec } from './codec'
import { inBands, type Bitmap } from './edits'
import { jailedTo } from './jail'
import { loadSharp } from './loadSharp'
import { parallax } from './parallax'
import type { Download } from './routes/delivery'
import type { Session } from './session'
import { labelledPicture } from './shared/aiLabel'
import { packetWith } from './shared/aiLabelXmp'
import type { Composition, LayerEdit } from './shared/calls/delivery'
import { cleanName } from './shared/delivery'
import { cardTitle, readImage } from './shared/image'
import { kindOf } from './shared/media'
import { assetType } from './shared/mediaId'
import { KernelError } from './shared/rpc'
import { layersSchema, type Layer } from './shared/studio'

type Format = 'png' | 'psd' | 'svg' | 'webp'
type Size = { width: number; height: number }
type Source = { path: string; fullPng: boolean; pixels: number }
type Placed = Size & { left: number; top: number; layer: Layer; source: Source }
export type Stack = Size & { name: string; layers: Placed[]; label?: string }

const M = 1024 * 1024
const MAX_BYTES = 64 * M
const input = { limitInputPixels: 64 * M }
const transparent = { r: 0, g: 0, b: 0, alpha: 0 }
const tooLarge = () => new KernelError('refused', '图层文件过大，请缩小图片或减少图层后重试')
const changed = () => new KernelError('conflict', '项目或分层结果已更改，请重新打开图层')

/** Even an imported project can name only stills in its own asset store. Check the file, not a caller's dimensions. */
async function sourceOf(session: Session, asset: string, canvas: Size): Promise<Source> {
  const { project } = session
  const found = project.assetPath(asset)
  if (!found) throw new KernelError('not-found', '找不到图层图片，请重新选择素材')
  const path = await jailedTo(project.dir, found)
  const file = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new KernelError('not-found', '找不到图层图片，请重新选择素材')
    throw error
  })
  if (basename(path) !== asset || !file.isFile()) throw new KernelError('refused', '不是项目图片')
  if (file.size > MAX_BYTES) throw tooLarge()
  const sharp = await loadSharp()
  const meta = await sharp(path, input)
    .metadata()
    .catch((cause: unknown) => {
      throw new KernelError('invalid', '图片太大或已损坏，无法读取图层', { cause })
    })
  if (assetType(asset) !== `image/${meta.format}` || (meta.pages ?? 1) !== 1) throw new KernelError('invalid', '请选择单张静态图片')
  const { width, height } = meta.autoOrient
  const fullPng = meta.format === 'png' && width === canvas.width && height === canvas.height && (meta.orientation ?? 1) === 1
  return { path, fullPng, pixels: width * height }
}

/** The card may be showing a different candidate now. The selected original must still belong to it. */
async function stackOf(session: Session, { id, resultIndex, asset, layers }: LayerEdit, format: Format): Promise<Stack> {
  const card = readImage(session.bus.document.nodes[id])
  const result = card?.results[resultIndex]
  if (!card || !result?.layers?.length || result.asset !== asset || kindOf(result) !== 'image') throw changed()
  // Agent tools call this directly, without passing through the page's RPC parser.
  const parsed = layersSchema.safeParse(layers)
  if (!parsed.success) throw new KernelError('invalid', '请检查图层名称、素材、位置和透明度')
  if (format === 'webp' && parsed.data.filter((l) => l.visible && l.opacity > 0).length < 2)
    throw new KernelError('refused', '视差动图需要至少两个可见图层')
  const { width, height } = result
  const area = width * height
  if (Math.max(width, height) > 8192 || area > 16 * M || area * layers.length > 256 * M) throw tooLarge()
  const sources = new Map<string, Source>()
  const placed: Placed[] = []
  let decoded = 0
  let psd = area
  for (const layer of parsed.data) {
    const size = { width: Math.max(1, Math.round(width * layer.scale)), height: Math.max(1, Math.round(height * layer.scale)) }
    // PSD keeps the whole bitmap of every layer, including the pixels beyond the frame. PNG clips while resizing.
    psd += size.width * size.height
    if (format === 'psd' && (psd > 48 * M || Math.max(size.width, size.height) > 30000))
      throw new KernelError('refused', 'PSD 图层过大，请降低缩放比例或改用 SVG')
    const source = sources.get(layer.asset) ?? (await sourceOf(session, layer.asset, result))
    sources.set(layer.asset, source)
    decoded += source.pixels
    if (decoded > 256 * M) throw tooLarge()
    placed.push({ layer, source, ...size, left: Math.round(layer.x * width), top: Math.round(layer.y * height) })
  }
  const original = sources.get(asset) ?? (await sourceOf(session, asset, result))
  if (!original.fullPng) throw changed()
  const label = await session.labelOf([asset, ...sources.keys()])
  if (session.closed) throw changed()
  return { width, height, layers: placed, name: cardTitle(session.bus.document, card), label }
}

/** A replacement fits inside the original frame. Re-encoding also strips any embedded recipes from SVG payloads. */
async function fullPng({ width, height }: Size, source: Source) {
  const sharp = await loadSharp()
  return sharp(source.path, input)
    .autoOrient()
    .resize(width, height, { fit: 'contain', background: transparent })
    .toColourspace('srgb')
    .ensureAlpha()
    .png()
    .toBuffer()
}

/** Straight-alpha source-over in bands. This leaves a PSD layer's own alpha and out-of-frame pixels intact. */
async function over(canvas: Bitmap, source: Bitmap, left: number, top: number, opacity: number) {
  const x = Math.max(0, left),
    y = Math.max(0, top)
  const w = Math.min(canvas.width, left + source.width) - x
  const h = Math.min(canvas.height, top + source.height) - y
  if (w <= 0 || h <= 0) return
  const a = source.data,
    b = canvas.data
  await inBands(h, w, (from, to) => {
    for (let row = y + from; row < y + to; row++) {
      let i = ((row - top) * source.width + x - left) * 4
      let j = (row * canvas.width + x) * 4
      for (let end = j + w * 4; j < end; i += 4, j += 4) {
        const alpha = a[i + 3]! * opacity
        if (!alpha) continue
        const behind = b[j + 3]! * (1 - alpha / 255)
        const sum = alpha + behind
        for (let c = 0; c < 3; c++) b[j + c] = Math.round((a[i + c]! * alpha + b[j + c]! * behind) / sum)
        b[j + 3] = Math.round(sum)
      }
    }
  })
}

/** The saved composite and padded replacements must pass the same size check when reopened. */
function storePng(session: Session, bytes: Uint8Array) {
  if (bytes.byteLength > MAX_BYTES) throw tooLarge()
  return session.project.putAsset(bytes)
}

/** Only a PSD needs to hold more than the canvas and one clipped layer at a time. */
async function raster(stack: Stack, format: 'png' | 'psd', session?: Session) {
  const sharp = await loadSharp()
  const { width, height, label } = stack
  const imageData: Bitmap = { width, height, data: new Uint8Array(width * height * 4) }
  const children: PsdLayer[] = []
  const layers: Layer[] = []
  for (const placed of stack.layers) {
    if (session?.closed) throw changed()
    const { layer, source } = placed
    const { opacity, visible, name } = layer
    const shows = visible && opacity > 0
    if (!session && format === 'png' && !shows) continue
    const file = source.fullPng ? source.path : await fullPng(stack, source)
    if (session) {
      if (typeof file === 'string') layers.push(layer)
      else {
        const own = await session.labelOf([layer.asset])
        const asset = await storePng(session, own ? await labelledPicture(file, own) : file)
        layers.push({ ...layer, asset })
      }
    }
    if (format === 'png' && !shows) continue
    let { left, top, width: w, height: h } = placed
    const draw = sharp(file, input).toColourspace('srgb').ensureAlpha()
    if (width !== w || height !== h) draw.resize(w, h, { fit: 'fill' })
    if (format === 'png' && (w > width || h > height)) {
      const dx = Math.max(0, -left),
        dy = Math.max(0, -top)
      left += dx
      top += dy
      w = Math.min(width - left, w - dx)
      h = Math.min(height - top, h - dy)
      if (w <= 0 || h <= 0) continue
      draw.extract({ left: dx, top: dy, width: w, height: h })
    }
    const bitmap = { width: w, height: h, data: await draw.raw().toBuffer() }
    if (shows) await over(imageData, bitmap, left, top, opacity)
    if (format === 'psd') children.push({ name, hidden: !visible, opacity, left, top, imageData: bitmap })
  }
  if (format === 'psd') {
    const { writePsdUint8Array } = await import('ag-psd')
    const imageResources = label ? { xmpMetadata: new TextDecoder().decode(packetWith(label)) } : undefined
    const bytes = writePsdUint8Array({ width, height, imageData, children, imageResources }, { noBackground: true })
    return { bytes, layers }
  }
  const png = await codec.encode(imageData)
  return { bytes: label ? await labelledPicture(png, label) : png, layers }
}

const xml = (s: string) =>
  s
    .replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/gu, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')

/** Self-contained raster layers, not paths traced from a flattened preview. */
async function svg(stack: Stack, write: Parameters<Download['send']>[0]) {
  const { width, height, label } = stack
  await write(
    Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    ),
  )
  if (label) await write(Buffer.from(`<metadata>${new TextDecoder().decode(packetWith(label))}</metadata>`))
  for (const [i, item] of stack.layers.entries()) {
    const { layer, left, top } = item
    const name = xml(layer.name)
    const hidden = layer.visible ? '' : ' style="display:none"'
    const png = await fullPng(stack, item.source)
    await write(
      Buffer.from(
        `<g id="layer-${i + 1}" inkscape:groupmode="layer" inkscape:label="${name}" opacity="${layer.opacity}"${hidden}><title>${name}</title><image x="${left}" y="${top}" width="${item.width}" height="${item.height}" preserveAspectRatio="none" xlink:href="data:image/png;base64,`,
      ),
    )
    // Split on a multiple of three, so only the last base64 chunk is padded.
    const chunk = 3 * 65536
    for (let at = 0; at < png.length; at += chunk) await write(Buffer.from(png.toString('base64', at, at + chunk)))
    await write(Buffer.from('"/></g>'))
  }
  await write(Buffer.from('</svg>'))
}

export async function composeLayers(session: Session, edit: LayerEdit): Promise<Composition> {
  return session.alongside(async (ending) => {
    const stack = await stackOf(session, edit, 'png')
    const { bytes, layers } = await raster(stack, 'png', session)
    ending.throwIfAborted()
    const asset = await storePng(session, bytes)
    return { asset, width: stack.width, height: stack.height, layers }
  })
}

/** Prepare only the inputs. A download that is never taken holds neither decoded pixels nor a closed project. */
export async function prepareLayers(session: Session, edit: LayerEdit, format: Format): Promise<Download> {
  const stack = await stackOf(session, edit, format)
  const here = new WeakRef(session)
  const available = () => here.deref()?.closed === false
  const name = format === 'png' && stack.layers.length === 1 ? stack.layers[0]!.layer.name : stack.name
  return {
    name: `${cleanName(name).slice(0, 112).toWellFormed()}.${format}`,
    type: { png: 'image/png', psd: 'image/vnd.adobe.photoshop', svg: 'image/svg+xml', webp: 'image/webp' }[format],
    available,
    async send(write) {
      if (!available()) throw changed()
      if (format === 'svg') return svg(stack, write)
      const bytes = format === 'webp' ? await parallax(stack, available, over) : (await raster(stack, format)).bytes
      if (!available()) throw changed()
      await write(bytes)
    },
  }
}
