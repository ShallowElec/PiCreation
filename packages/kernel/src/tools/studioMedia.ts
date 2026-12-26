/** The model never supplies filenames, dimensions or playback metadata. A source is a selection in the open document. */
import { z } from 'zod'
import { filmId } from '../shared/film'
import { currentResult, readImage, type ImageParams } from '../shared/image'
import { KernelError } from '../shared/rpc'
import { MAX_LAYERS, studioMedia, type StudioMedia, type TimedPoint } from '../shared/studio'
import type { FilmSource } from '../shared/timeline'
import { asked } from './asked'
import { filmSource, sawFilmCard } from './filmContext'
import { sourceField } from './filmSound'
import { handle } from './handles'
import type { ToolContext } from './registry'

export const layerNumber = z.int().min(1).max(MAX_LAYERS)
export const resultFields = {
  card: asked('来源卡片', handle('p')),
  result: asked('第几个结果', z.int().positive().optional()),
}
const extra = asked('附加结果序号', z.int().positive())
export const extraField = z.strictObject({ ...resultFields, extra })
const selection = z
  .strictObject({
    ...resultFields,
    layer: asked('第几层', layerNumber.optional()),
    mask: asked('追踪蒙版', z.literal(true).optional()),
    extra: extra.optional(),
    input: asked('冻结素材序号', z.int().min(0).max(14).optional()),
  })
  .refine(
    (s) => [s.layer, s.mask, s.input, s.extra].filter((v) => v !== undefined).length <= 1,
    'Choose only one of layer, mask, extra and input.',
  )
export const mediaField = z
  .union([sourceField, selection])
  .describe(
    'Shown card p…, media a… or material m… from read_film; or {card,result?} for a raw result (1-based, default current). Add layer (1-based RGBA, back to front), mask:true (tracking), extra (1-based mask, depth, residual or colorized frame), or input (zero-based frozen input; omit result for the live recipe).',
  )
type Source = z.infer<typeof mediaField>

export function sourceCard(ctx: ToolContext, ref: Source): string | undefined {
  if (typeof ref !== 'string') return ref.card
  return ctx.session.bus.document.nodes[ref] || ref.startsWith('$') ? ref : undefined
}

export function inspected(ctx: ToolContext, id: string, shown = false): ImageParams {
  const { bus } = ctx.session
  const node = bus.document.nodes[id]
  const card = readImage(node)
  if (!card) throw new KernelError('not-found', 'This picture is gone. Look it up again with find_items.')
  if (!(shown && sawFilmCard(ctx, id)) && (!ctx.handles.seen(id) || !ctx.handles.knows(id, node, bus.writtenAt('nodes', id))))
    throw new KernelError(
      'conflict',
      `Read ${ctx.handles.of('p', id)} with inspect_item before using it. Its contents are new or have changed.`,
    )
  return card
}

export function extraOf(ctx: ToolContext, { card, result, extra }: z.infer<typeof extraField>) {
  const p = inspected(ctx, card)
  const file = (result === undefined ? currentResult(p) : p.results[result - 1])?.extras?.[extra - 1]
  if (!file) throw new KernelError('invalid', 'No such extra. Check the selected result with inspect_item.')
  return { file, name: `${p.name} · 附加结果 ${extra}` }
}

export function sourceOf(ctx: ToolContext, ref: Source): FilmSource {
  if (typeof ref === 'string') {
    if (sourceCard(ctx, ref)) inspected(ctx, ref, true)
    else {
      const id = filmId('material', ref)
      const { bus } = ctx.session
      if (bus.document.nodes[id] && !ctx.handles.knows(id, bus.document.nodes[id], bus.writtenAt('nodes', id)))
        throw new KernelError('conflict', 'This material changed. Call read_film again before using it.')
    }
    return filmSource(ctx, ref)
  }
  const { card, result, layer, mask, input } = ref
  if (ref.extra !== undefined) {
    const { name, file } = extraOf(ctx, { card, result, extra: ref.extra })
    return { name, ...file }
  }
  const p = inspected(ctx, card)
  const file = result === undefined ? currentResult(p) : p.results[result - 1]
  if (input !== undefined) {
    const recipe = result === undefined ? p.recipe : file?.made?.recipe
    const media = recipe?.creation?.studio?.media[input]
    if (media) return { ...media, name: `${p.name} · 素材 ${input + 1}` }
  } else if (file) {
    if (layer !== undefined) {
      const part = file.layers?.[layer - 1]
      if (part) return { kind: 'image', asset: part.asset, name: part.name, width: file.width, height: file.height }
    } else if (mask) {
      if (file.tracking) return { ...file.tracking.mask, name: `${p.name} · 蒙版` }
    } else return { ...studioMedia(file), name: p.name }
  }
  throw new KernelError('invalid', `No such source on ${ctx.handles.of('p', card)}. Check its results and saved inputs with inspect_item.`)
}

export function trackedPath(ctx: ToolContext, card: string) {
  const tracking = currentResult(inspected(ctx, card))?.tracking
  if (!tracking)
    throw new KernelError('invalid', 'Use a video tracking card with a saved trajectory. Check its current result with inspect_item.')
  return tracking
}

export function trackedPoints(ctx: ToolContext, card: string, limit: number): TimedPoint[] {
  const { points } = trackedPath(ctx, card)
  if (points.length <= limit) return points
  return Array.from({ length: limit }, (_, i) => points[Math.round((i * (points.length - 1)) / (limit - 1))]!)
}

export function requireFile(ctx: ToolContext, asset: string): void {
  if (!ctx.session.project.peekAsset(asset))
    throw new KernelError('not-found', 'This project is missing a source file. Restore it or choose different media.')
}

/** Only old film records may lack the measurements a model needs. Probe their project files, never guess the frame rate. */
export async function measured(
  ctx: ToolContext,
  file: FilmSource,
  info: (session: ToolContext['session'], asset: string) => Promise<StudioMedia>,
  fps: boolean,
): Promise<StudioMedia> {
  const { asset, width, height, kind } = file
  requireFile(ctx, asset)
  if (!width || !height || (kind !== 'image' && !file.duration) || (kind === 'video' && fps && !file.fps)) return info(ctx.session, asset)
  return studioMedia({ ...file, width, height })
}
