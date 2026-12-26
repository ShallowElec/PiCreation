/** A layer change is a new project image, never a rewrite of an engine's original result. */
import { z } from 'zod'
import { composeLayers, prepareLayers } from '../layers'
import { currentResult, type Result } from '../shared/image'
import { KernelError } from '../shared/rpc'
import { layerSchema, type Layer } from '../shared/studio'
import { asked } from './asked'
import type { EditToolsOptions } from './edit'
import { handle } from './handles'
import { sendView } from './pageActions'
import type { ToolContext, ToolDef } from './registry'
import { inspected, layerNumber, mediaField, sourceCard, sourceOf } from './studioMedia'

const field = layerSchema.shape
const selection = {
  item: asked('分层卡片', handle('p')),
  result: asked(
    '第几个结果',
    z.int().positive().optional().describe('Result number from inspect_item, 1-based. Omit for the current result.'),
  ),
}
const operation = z
  .strictObject({
    layer: asked('第几层', layerNumber),
    to: asked('移到第几层', layerNumber.optional()),
    x: asked('横向位置', field.x.optional()),
    y: asked('纵向位置', field.y.optional()),
    scale: asked('缩放', field.scale.optional()),
    opacity: asked('不透明度', field.opacity.optional()),
    visible: asked('显示', field.visible.optional()),
    name: asked('图层名称', field.name.optional()),
    replace: asked('替换素材', mediaField.optional()),
  })
  .refine((op) => Object.keys(op).length > 1, 'Give a change to the layer.')
export const layersInput = z.strictObject({
  ...selection,
  ops: asked(
    '修改图层',
    z
      .array(operation)
      .min(1)
      .max(128)
      .optional()
      .describe(
        'In order, layer and to count from 1 at back after preceding changes. Absolute x,y are the top left in canvas fractions. Replacement stills fit centered with transparent padding.',
      ),
  ),
  output: asked(
    '生成卡片',
    z
      .union([z.literal('stack'), z.literal('flat'), layerNumber])
      .default('stack')
      .describe(
        'stack: editable layers and composite. flat: visible composite only. A number: that layer alone as a new image, showing it even if hidden.',
      ),
    { words: { stack: '可编辑分层图', flat: '合成平面图' } },
  ),
  name: asked('新卡片名称', field.name.optional()),
})
type Edit = z.infer<typeof layersInput>

function stack(ctx: ToolContext, id: string, index: number | undefined) {
  const p = inspected(ctx, id)
  const file = index === undefined ? currentResult(p) : p.results[index - 1]
  if (!file?.layers) throw new KernelError('invalid', 'This result has no layers. Call inspect_item to choose a layered result.')
  return { id, resultIndex: index === undefined ? p.current : index - 1, asset: file.asset, layers: file.layers.slice() }
}

function layerAt(layers: Layer[], number: number): Layer {
  const layer = layers[number - 1]
  if (!layer) throw new KernelError('invalid', `The stack has ${layers.length} layers, not ${number}. Check the order with inspect_item.`)
  return layer
}

export function layerCards({ item, ops }: Edit, ctx: ToolContext) {
  return [...new Set([item, ...(ops ?? []).flatMap((op) => (op.replace ? (sourceCard(ctx, op.replace) ?? []) : []))])]
}

export async function layerImage(args: Edit, ctx: ToolContext): Promise<{ name: string; result: Result }> {
  const { item, ops, output } = args
  const { bus } = ctx.session
  const before = bus.document
  const edit = stack(ctx, item, args.result)
  const { layers } = edit
  for (const { layer, to, replace, ...changes } of ops ?? []) {
    const previous = layerAt(layers, layer)
    const source = replace && sourceOf(ctx, replace)
    if (source && source.kind !== 'image') throw new KernelError('invalid', 'A replacement must be a still image.')
    if (to !== undefined) layerAt(layers, to)
    const next = { ...previous, ...changes, ...(source && { asset: source.asset }) }
    layers.splice(layer - 1, 1)
    layers.splice((to ?? layer) - 1, 0, next)
  }
  if (typeof output === 'number') edit.layers = [{ ...layerAt(layers, output), visible: true }]
  const result = await composeLayers(ctx.session, edit)
  if (bus.document !== before) {
    if (layerCards(args, ctx).some((id) => before.nodes[id] !== bus.document.nodes[id]))
      throw new KernelError('conflict', 'A source changed while compositing. Call inspect_item again.')
    for (const op of ops ?? []) if (op.replace) sourceOf(ctx, op.replace)
  }
  const { asset, width, height } = result
  const name =
    args.name ??
    (typeof output === 'number' ? edit.layers[0]!.name : `${inspected(ctx, item).name} · ${output === 'flat' ? '合成' : '分层'}`)
  return { name, result: output === 'stack' ? result : { asset, width, height } }
}

const exportInput = z.strictObject({
  ...selection,
  format: asked(
    '格式',
    z
      .enum(['psd', 'svg', 'png', 'webp'])
      .describe('webp is an animated parallax loop, not a still. Only visible layers (at least two); reduced to playback size if needed.'),
    { words: { webp: '视差动图 WebP，自动缩小以适合播放，仅包含可见图层' } },
  ),
  layer: asked('单独导出第几层', layerNumber.optional().describe('PNG only. Omit for the whole stack.')),
})

export function exportLayers({ views, prepared }: EditToolsOptions): ToolDef<z.infer<typeof exportInput>> {
  return {
    name: 'export_layers',
    title: '准备图层下载',
    effect: 'read',
    source: 'builtin',
    does: [],
    input: exportInput,
    description:
      'Prepare a layered PSD, raster-layer SVG, composite or single-layer PNG, or animated WebP with a horizontal back-and-forth parallax loop by layer depth. PSD and SVG include hidden layers. Never changes the original. No filesystem path. The person chooses whether to save.',
    targets: ({ item }) => [item],
    async run({ item, result, format, layer }, ctx) {
      const edit = stack(ctx, item, result)
      if (layer !== undefined) {
        if (format !== 'png') throw new KernelError('invalid', 'Single-layer export takes format: png.')
        edit.layers = [{ ...layerAt(edit.layers, layer), visible: true }]
      }
      const file = await prepareLayers(ctx.session, edit, format)
      ctx.signal.throwIfAborted()
      inspected(ctx, item)
      const url = prepared.add(file)
      const type = format === 'webp' ? 'animated parallax WebP' : format.toUpperCase()
      if (ctx.actor.startsWith('external:'))
        return {
          text: `Prepared ${type} for 10 minutes. Give this relative link to the person to open on the signed-in project (not with an agent token): ${url}`,
        }
      const id = url.split('/').at(-2)!
      sendView(
        ctx,
        views,
        format === 'webp' ? '下载视差动图 WebP，自动缩小以适合播放，仅包含可见图层' : `下载${layer ? `第 ${layer} 层` : '图层'}（${type}）`,
        { kind: 'layerDownload', id },
        true,
      )
      return { text: 'Sent a download button to the person’s page. It expires after 10 minutes. The file has not been saved yet.' }
    },
  }
}
