/** The model never supplies filenames, dimensions or playback metadata. A source is a selection in the open document. */
import { z } from 'zod'
import { filmId } from '../shared/film'
import { cardTitle, currentResult, readImage, shownResult, type ImageParams } from '../shared/image'
import { inWords } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { MAX_LAYERS, studioMedia, type StudioMedia, type TimedPoint } from '../shared/studio'
import { pinTrajectory } from '../shared/studioReuse'
import type { FilmSource } from '../shared/timeline'
import { asked } from './asked'
import { filmSource, sawFilmCard, sourceField } from './filmContext'
import { handle } from './handles'
import type { ToolContext } from './registry'

export const layerNumber = z.int().min(1).max(MAX_LAYERS)
export const resultFields = {
  card: asked('来源卡片', handle('p')),
  result: asked('第几个结果', z.int().positive().optional()),
}
export const trackField = z.union([
  handle('p'),
  z.strictObject({
    ...resultFields,
    pin: asked('追踪点序号', z.int().min(1).max(8).describe('Pin number from 1. Select one continuously visible interval.')),
    firstFrame: asked('起始帧', z.int().nonnegative().optional().describe('Zero-based, inclusive. Defaults to 0.')),
    lastFrame: asked('结束帧', z.int().nonnegative().optional().describe('Zero-based, inclusive. Defaults to the last frame.')),
  }),
])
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
    'Shown card p…, media a… or material m… from read_film; or {card,result?} for a raw result (1-based, default current). Add layer (1-based RGBA, back to front), mask:true (tracking or matte/keyer alpha), extra (1-based mask, depth, residual, drawing, page or intermediate frame), or input (zero-based frozen input; omit result for the live recipe).',
  )
type Source = z.infer<typeof mediaField>
type StudioSource = FilmSource & Pick<StudioMedia, 'mesh'>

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

export function studioResult(ctx: ToolContext, { card, result }: { card: string; result?: number | undefined }) {
  const p = inspected(ctx, card)
  const index = result === undefined ? p.current : result - 1
  const file = p.results[index]
  if (!file) throw new KernelError('invalid', 'No such result. Check the card with inspect_item.')
  return { file, index, name: cardTitle(ctx.session.bus.document, p) }
}

export function extraOf(ctx: ToolContext, ref: z.infer<typeof extraField>) {
  const selected = studioResult(ctx, ref)
  const file = selected.file.extras?.[ref.extra - 1]
  if (!file) throw new KernelError('invalid', 'No such extra. Check the selected result with inspect_item.')
  return { file, name: `${selected.name} · 附加结果 ${ref.extra}` }
}

export function sourceOf(ctx: ToolContext, ref: Source): StudioSource {
  if (typeof ref === 'string') {
    if (sourceCard(ctx, ref)) {
      const card = inspected(ctx, ref, true)
      const shown = shownResult(card)
      if (!shown) throw new KernelError('invalid', '卡片还没有结果，请先生成并用 wait_for_run 等待完成。')
      return { ...studioMedia(shown), name: cardTitle(ctx.session.bus.document, card) }
    }
    const id = filmId('material', ref)
    const { bus } = ctx.session
    if (bus.document.nodes[id] && !ctx.handles.knows(id, bus.document.nodes[id], bus.writtenAt('nodes', id)))
      throw new KernelError('conflict', 'This material changed. Call read_film again before using it.')
    return filmSource(ctx, ref)
  }
  const { card, result, layer, mask, input } = ref
  if (ref.extra !== undefined) {
    const { name, file } = extraOf(ctx, { card, result, extra: ref.extra })
    return { name, ...file }
  }
  const p = inspected(ctx, card)
  const title = cardTitle(ctx.session.bus.document, p)
  const file = result === undefined ? currentResult(p) : p.results[result - 1]
  if (input !== undefined) {
    const recipe = result === undefined ? p.recipe : file?.made?.recipe
    const media = recipe?.creation?.studio?.media[input]
    if (media) return { ...media, name: `${title} · 素材 ${input + 1}` }
  } else if (file) {
    if (layer !== undefined) {
      const part = file.layers?.[layer - 1]
      if (part) return { kind: 'image', asset: part.asset, name: part.name, width: file.width, height: file.height }
    } else if (mask) {
      if (file.tracking) return { ...file.tracking.mask, name: `${title} · 蒙版` }
      const kind = file.made?.recipe.creation?.studio?.spec.kind
      const alpha = file.extras?.[0]
      if ((kind === 'matte' || kind === 'keyer') && alpha?.kind === 'video') return { ...alpha, name: `${title} · 透明度蒙版` }
    } else return { ...studioMedia(file), name: title }
  }
  throw new KernelError('invalid', `No such source on ${ctx.handles.of('p', card)}. Check its results and saved inputs with inspect_item.`)
}

export function trackedPath(ctx: ToolContext, ref: z.infer<typeof trackField>, limit?: number): { points: TimedPoint[]; aspect: number } {
  if (typeof ref !== 'string') {
    const { file } = studioResult(ctx, ref)
    const frames = file.studioData?.pinFrames
    if (!frames) throw new KernelError('invalid', 'No multi-point tracking data here. Choose a pins result with inspect_item.')
    try {
      const points = pinTrajectory(frames, ref.pin - 1, ref.firstFrame ?? 0, ref.lastFrame ?? frames.length - 1, limit)
      return { points, aspect: file.width / file.height }
    } catch (error) {
      const reason = error instanceof Error ? inWords(error) : undefined
      if (!reason) throw error
      throw new KernelError('invalid', `${reason}。请用 inspect_item 查看可见区间。`, { cause: error })
    }
  }
  const tracking = currentResult(inspected(ctx, ref))?.tracking
  if (!tracking)
    throw new KernelError('invalid', 'Use a video tracking card with a saved trajectory. Check its current result with inspect_item.')
  const { mask, points } = tracking
  const aspect = mask.width / mask.height
  if (limit === undefined || points.length <= limit) return { points, aspect }
  return { points: Array.from({ length: limit }, (_, i) => points[Math.round((i * (points.length - 1)) / (limit - 1))]!), aspect }
}

export function requireFile(ctx: ToolContext, asset: string): void {
  if (!ctx.session.project.peekAsset(asset))
    throw new KernelError('not-found', 'This project is missing a source file. Restore it or choose different media.')
}

/** Only old film records may lack the measurements a model needs. Probe their project files, never guess the frame rate. */
export async function measured(
  ctx: ToolContext,
  file: StudioSource,
  info: (session: ToolContext['session'], asset: string) => Promise<StudioMedia>,
  fps: boolean,
): Promise<StudioMedia> {
  const { asset, width, height, kind } = file
  requireFile(ctx, asset)
  if (!width || !height || (kind !== 'image' && !file.duration) || (kind === 'video' && fps && !file.fps)) {
    const media = await info(ctx.session, asset)
    return file.mesh ? { ...media, mesh: file.mesh } : media
  }
  return studioMedia({ ...file, width, height })
}
