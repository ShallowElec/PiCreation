/** An agent draws normalized geometry, never a path, a file id or a piece of executable graphics markup. */
import { equal } from '@picreation/core'
import { IN_ENGLISH } from '@picreation/plugin-api/issues'
import { z } from 'zod'
import { chooseModel, selectedOffering } from '../computeTarget'
import { renderDrawing } from '../renderDrawing'
import { drawingSchema, jointNames, peopleSchema, strokesSchema, type Drawing } from '../shared/drawing'
import { connectBlocker, currentResult, readImage, recipeSchema, replacedLine, shownResult, type Offering } from '../shared/image'
import { kindOf } from '../shared/media'
import { KernelError } from '../shared/rpc'
import { asked } from './asked'
import { planOf } from './creation'
import { handle } from './handles'
import type { ToolContext } from './registry'

const names = { pose: '姿态', scribble: '涂鸦', lineart: '线稿' }
const schedule = recipeSchema.shape.control.shape
export const drawInput = z
  .strictObject({
    item: asked(
      '连到',
      handle('p').describe('The picture to guide. Its recipe and resolution are used; it must support this kind of drawing.'),
    ),
    drawing: z
      .discriminatedUnion('kind', [
        z.strictObject({
          kind: asked('控制类型', z.literal('pose'), { words: names }),
          people: asked(
            '姿态',
            peopleSchema.describe(`One or two people. For each, 18 normalized x,y joints in COCO order: ${jointNames.join(', ')}.`),
            { count: '人' },
          ),
        }),
        z.strictObject({
          kind: asked('控制类型', z.enum(['scribble', 'lineart']), { words: names }),
          strokes: asked(
            '笔画',
            strokesSchema.describe('In order, with diameter as a fraction of the shorter side. Set erase to true to erase.'),
            { count: '笔' },
          ),
        }),
      ])
      .optional()
      .describe('A new drawing. Coordinates are 0 to 1 from the top left. To change a pose, supply all its joints again.'),
    reuse: asked(
      '复用控制图',
      handle('p')
        .optional()
        .describe(
          'A control source picture read with inspect_item. Copies its current editable drawing at the new resolution, including its processed base if any. With drawing, appends strokes of the same kind.',
        ),
    ),
    strength: asked('构图权重', schedule.strength.optional().describe('Control weight. Defaults to the target recipe’s weight.')),
    start: asked('介入时机', schedule.start.optional().describe('Fraction of sampling steps, default 0. Must be 0 for fullRange.')),
    end: asked('终止时机', schedule.end.optional().describe('Fraction of sampling steps, default 1. Must be 1 for fullRange.')),
  })
  .refine((a) => a.reuse || a.drawing, 'Give drawing or reuse.')
  .refine((a) => (a.start ?? 0) < (a.end ?? 1), 'start must precede end.')
type Args = z.infer<typeof drawInput>

function drawingFor(ctx: ToolContext, { reuse, drawing }: Args): Drawing {
  let result: Drawing | undefined = drawing
  if (reuse) {
    const source = readImage(ctx.session.bus.document.nodes[reuse])
    const file = source && currentResult(source)
    if (!source || source.recipe || !file?.drawing || kindOf(file) !== 'image')
      throw new KernelError('invalid', 'reuse needs a control source card with an editable drawing, not a photo or the picture it guides.')
    const saved = file.drawing
    if (!drawing) return saved
    if (saved.kind === 'pose' || drawing.kind === 'pose' || drawing.kind !== saved.kind)
      throw new KernelError('invalid', 'Only strokes of the same kind can be appended. To replace a drawing, omit reuse.')
    result = { ...saved, strokes: [...saved.strokes, ...drawing.strokes] }
  }
  // The point budget and the nonempty-ink rule hold for the combined drawing, not just the latest strokes.
  const checked = drawingSchema.safeParse(result, IN_ENGLISH)
  if (!checked.success) throw new KernelError('invalid', `Invalid drawing: ${z.prettifyError(checked.error)}`)
  return checked.data
}

/** Pure planning for the question and the call. Replace the old input in the projection before checking the adapter. */
export function controlDraft(ctx: ToolContext, args: Args, available: Offering) {
  const { item, reuse, start = 0, end = 1 } = args
  const { document } = ctx.session.bus
  const recipe = readImage(document.nodes[item])?.recipe
  if (!recipe) throw new KernelError('invalid', 'The target needs a recipe. Use create_pictures first.')
  const info = ctx.compute ? selectedOffering(available, ctx.compute) : available
  if (ctx.compute) chooseModel(info, ctx.compute, recipe)
  const reason = connectBlocker(document, null, item, 'control', info)
  if (reason) throw new KernelError('invalid', `Cannot connect a control map: ${reason}`)
  const drawing = drawingFor(ctx, args)
  const base = drawing.kind === 'pose' ? undefined : drawing.base
  if (base && !ctx.session.project.peekAsset(base))
    throw new KernelError('not-found', 'The processed base of this drawing is missing. Restore it or draw without reuse.')
  const { kind } = drawing
  const settings = { adapter: '', kind, strength: args.strength ?? recipe.control.strength, start, end }
  const plan = planOf(document, item, { ...recipe, control: settings }, info, undefined, true)
  if (plan.problem) throw new KernelError('invalid', `Cannot draw this control: ${plan.problem}`)
  if (!plan.adapter || !plan.tools.drawing?.kinds.includes(kind))
    throw new KernelError('invalid', `No drawing adapter for ${kind} here. Check find_models and the backend of the target.`)
  const control = { ...settings, adapter: plan.adapter.id }
  const old = replacedLine(document, item, 'control')
  const read = reuse ? [item, reuse] : [item]
  return { document, item, read, drawing, base, recipe, control, old, name: `${names[kind]}控制图` }
}

type Draft = ReturnType<typeof controlDraft>

/** A retry after an accepted call must not add another copy of the same map. */
export function alreadyDrawn(ctx: ToolContext, { document, old, drawing, recipe, control }: Draft): boolean {
  if (!old || !equal(control, recipe.control)) return false
  const source = readImage(document.nodes[old.from.node])
  if (!source) return false
  const file = currentResult(source)
  return !!(
    file &&
    file.width === recipe.width &&
    file.height === recipe.height &&
    equal(file.drawing, drawing) &&
    shownResult(source)?.asset === file.asset &&
    ctx.session.project.peekAsset(file.asset)
  )
}

/** Check both sides again after each asynchronous step, before storing a file or committing the single paste. */
export function drawingStillCurrent(ctx: ToolContext, { document, item, read, old }: Draft) {
  const { bus, closed } = ctx.session
  if (ctx.signal.aborted || closed || !ctx.stands()) throw new KernelError('refused', 'Stopped or approval changed. No map was connected.')
  if (
    read.some(
      (id) =>
        !ctx.handles.seen(id) ||
        !ctx.handles.knows(id, bus.document.nodes[id], bus.writtenAt('nodes', id)) ||
        document.nodes[id] !== bus.document.nodes[id],
    ) ||
    !equal(old, replacedLine(bus.document, item, 'control')) ||
    (old && bus.writtenAt('edges', old.id) > Math.max(ctx.handles.readAt([item]), ctx.handles.readAt([old.id])))
  )
    throw new KernelError(
      'conflict',
      'The target, control line or source is unread or changed. Call inspect_item on the cards before drawing.',
    )
}

export async function renderControl(ctx: ToolContext, draft: Draft) {
  const {
    drawing,
    base,
    recipe: { width, height },
  } = draft
  const path = base && ctx.session.project.assetPath(base)
  if (path === null) throw new KernelError('not-found', 'The processed base of this drawing is missing.')
  const bytes = await renderDrawing(drawing, width, height, path).catch((cause: unknown) => {
    throw new KernelError('unavailable', 'Could not render the control image. Check the drawing and its processed base.', { cause })
  })
  drawingStillCurrent(ctx, draft)
  const asset = await ctx.session.project.putAsset(bytes).catch((cause: unknown) => {
    throw new KernelError('unavailable', 'Could not store the control image in this project. No line was changed.', { cause })
  })
  drawingStillCurrent(ctx, draft)
  return { asset, width, height, drawing }
}
