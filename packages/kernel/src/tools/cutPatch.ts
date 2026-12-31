/** A box the person drew is a mask for one frame, not permission to supply arbitrary files to edit steps. */
import { randomUUID } from 'node:crypto'
import { equal } from '@picreation/core'
import { z } from 'zod'
import { accountOf, requireScope } from '../auth'
import { pictureSize } from '../codec'
import { belowFloor } from '../diskFloor'
import { view } from '../film/visualAnalysis'
import { loadSharp } from '../loadSharp'
import type { KernelParts } from '../parts'
import type { ProcessSupervisor } from '../processes'
import { showsSince } from '../filmWatch'
import { resolveAsset } from '../routes/film'
import { builtinAgent } from '../shared/agent'
import { boxSchema, type Box } from '../shared/finish'
import { cardRects, IMAGE, type ImageParams, type Result } from '../shared/image'
import { NODE_SIZE, placeAround } from '../shared/layout'
import { mediaKindOf } from '../shared/mediaId'
import { DISK_FULL } from '../shared/reason'
import { sourceAt } from '../shared/retime'
import { KernelError } from '../shared/rpc'
import { sizeBlocker, type Size } from '../shared/steps'
import { clipAt, endOf, fadeFrames, framesLeft, playedCut } from '../shared/timeline'
import { activeCutFor, checkCutTarget, cutTarget } from './cut'
import { cutMedia } from './cutMedia'
import { changedStep, kindOf, write } from './edit'
import type { ToolContext, ToolRegistry } from './registry'

const input = z.strictObject({
  ...cutTarget,
  clip: z.string().min(1).max(256),
  frame: z.int().nonnegative().describe('Exact absolute playhead frame from read_cut.selection.'),
  box: boxSchema.describe('Copy read_cut.selection.box exactly; never choose a different region.'),
  prompt: z.string().trim().min(1).max(6000).optional().describe('What to draw inside the box. Omit to erase.'),
})
type Request = z.infer<typeof input>
const changed = () => new KernelError('conflict', '画面或选区已更改，请在当前剪辑中重新框选')

function selected(parts: KernelParts, ctx: ToolContext, args: Request) {
  const by = ctx.callContext
  if (
    !by ||
    !ctx.client ||
    ctx.client !== by.client ||
    ctx.actor !== builtinAgent(by.principal?.account) ||
    ctx.account !== accountOf(by.principal)
  )
    throw new KernelError('forbidden', '请从框选画面的页面发起修补')
  requireScope(by.principal, 'edit')
  // activeCutFor also serves callers with no page. A patch must never borrow another page's selection.
  const selection = parts.views.of(ctx.client)?.view.cut
  const { episodeId, cutId, frame, clip: id } = args
  if (
    !selection ||
    selection.episodeId !== episodeId ||
    selection.cutId !== cutId ||
    selection.frame !== frame ||
    !selection.selectedIds.includes(id) ||
    !equal(selection.box, args.box) ||
    (selection.range && (frame < selection.range.start || frame >= selection.range.end))
  )
    throw changed()
  const active = activeCutFor(ctx, { views: parts.views, catalog: (account) => parts.backends.info(account) })
  checkCutTarget(active, args)
  if (parts.current() !== ctx.session) throw changed()
  const { cut } = active
  const played = playedCut(cut)
  const main = clipAt(played.clips, frame)
  const clip = main?.id === id ? main : played.overlays?.find((c) => c.id === id)
  if (!clip || frame < clip.start || frame >= endOf(clip)) throw changed()
  // The box was drawn on the picture there was.
  if ('shotId' in clip && clip.shotId !== undefined && !showsSince(active.bus, args.rev, clip.shotId)) throw changed()
  if (clip.protected || cut.locked.includes('picture')) throw new KernelError('forbidden', '不能修补已保护的镜头或已锁定的画面轨')
  const source = clip.source
  if (!source || source.kind === 'audio' || mediaKindOf(source.asset) !== source.kind)
    throw new KernelError('invalid', '请选择有画面的片段')
  const step = parts.contributions.get('editSteps', 'picreation.steps-basic', args.prompt ? 'inpaint' : 'erase')
  if (!step?.enabled || step.data.retired || !step.data.media.includes('image') || step.data.settings['mask']?.type !== 'mask')
    throw new KernelError('unavailable', '请先启用「基础编辑」插件的局部重绘和擦除步骤')
  const local = frame - clip.start
  const previous = clip === main && clip.start ? clipAt(played.clips, clip.start - 1) : undefined
  const duration = previous || clip !== main ? Math.min(clip.frames, clip.transitionFrames) : 0
  if (!local && (fadeFrames(clip, previous) || (clip.transition === 'dissolve' && duration))) throw changed()
  if (duration > local && ['wipe', 'zoom', 'blur', 'flash'].includes(clip.transition))
    throw new KernelError('invalid', '请在转场结束后重新框选原片区域')
  const slide = (clip.transition === 'push' ? 1 : clip.transition === 'pull' ? -1 : 0) * (duration > local ? 1 - local / duration : 0)
  return { cut, clip, source, local, slide, selection, step }
}

type Selected = ReturnType<typeof selected>

async function sourceFrame(
  parts: KernelParts,
  processes: ProcessSupervisor,
  ctx: ToolContext,
  { cut, source, local, clip }: Selected,
): Promise<Result> {
  if (source.kind === 'image') {
    const path = await resolveAsset(ctx.session)(source.asset)
    if (!path) throw new KernelError('not-found', '找不到镜头图片，请重新关联素材')
    return { asset: source.asset, ...(await pictureSize(path)) }
  }
  const { fps } = cut
  const frame = await cutMedia(parts, processes, ctx, ({ still }) =>
    still(source, true, (duration) => {
      const last = framesLeft({ ...clip, source: { ...source, duration: source.duration ?? duration } }, fps) - 1
      if (last < 0 || (duration && clip.inFrame / fps >= duration)) throw new KernelError('invalid', '截取范围在素材之外')
      return { fps, local, seconds: sourceAt(clip, clip.retime?.reverse ? local : Math.min(last, local)) / fps }
    }),
  )
  return frame.media!
}

/** Fill pixel centres inside the inverse quadrilateral. Its bounding rectangle would repaint the corners after rotation. */
async function maskOf({ cut, clip, local, slide }: Selected, { width, height }: Size, [l, t, r, b]: Box) {
  const problem = sizeBlocker({ width, height })
  if (problem) throw new KernelError('invalid', problem)
  const image = view(cut, clip, width / height, local)
  const outside = () => new KernelError('invalid', '请在所选片段的可见画面内重新框选，避开留黑区域')
  const flips = clip.effects?.filter((effect) => !effect.disabled && (effect.type === 'flipX' || effect.type === 'flipY')) ?? []
  if (flips.some((effect) => effect.mask)) throw new KernelError('invalid', '请先停用局部翻转，再框选要修改的原片区域')
  const horizontal = flips.filter((effect) => effect.type === 'flipX').length % 2
  const vertical = (flips.length - horizontal) % 2
  const fitted = view(cut, { ...clip, transform: undefined, keyframes: undefined }, width / height, local)
  const corner = (x: number, y: number) => {
    const sourceX = image.u(x - slide, y),
      sourceY = image.v(x - slide, y)
    const u = horizontal ? 2 * fitted.u(0.5, 0.5) - sourceX : sourceX,
      v = vertical ? 2 * fitted.v(0.5, 0.5) - sourceY : sourceY
    if (!image.opacity || u < image.x0 - 1e-9 || v < image.y0 - 1e-9 || u > image.x1 + 1e-9 || v > image.y1 + 1e-9) throw outside()
    return { x: u * width, y: v * height }
  }
  const points = [corner(l, t), corner(r, t), corner(r, b), corner(l, b)]
  const pixels = Buffer.alloc(width * height)
  let painted = false
  for (let y = 0; y < height; y++) {
    const row = y + 0.5
    let left = width,
      right = 0
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!,
        q = points[(i + 1) % points.length]!
      if (p.y > row === q.y > row) continue
      const x = p.x + ((q.x - p.x) * (row - p.y)) / (q.y - p.y)
      left = Math.min(left, Math.ceil(x - 0.5))
      right = Math.max(right, Math.ceil(x - 0.5))
    }
    if (left >= right) continue
    pixels.fill(255, y * width + left, y * width + right)
    painted = true
  }
  if (!painted) throw outside()
  return (await loadSharp())(pixels, { raw: { width, height, channels: 1 } })
    .toColourspace('b-w')
    .png()
    .toBuffer()
}

export function registerCutPatch(registry: ToolRegistry, parts: KernelParts, processes: ProcessSupervisor): void {
  registry.register({
    name: 'prepare_cut_patch',
    does: ['node.create'],
    title: '准备选区修补',
    description:
      'Prepare a separate editable erase or inpaint card from the exact box the person drew on the selected clip. Copy the read_cut target and selection frame and box. Local only: returns no pixels and starts no run. Use the approved plan, generate what:steps, wait_for_run, then edit_timeline for a still. For video this is a reference frame only, not a video replacement.',
    effect: 'edit',
    source: 'builtin',
    audience: ['builtin'],
    input,
    run(args, caller) {
      return caller.session.alongside(async (end) => {
        const ctx = { ...caller, signal: AbortSignal.any([caller.signal, end]) }
        const before = selected(parts, ctx, args)
        const { step, source } = before
        const check = () => {
          const now = selected(parts, ctx, args)
          if (!equal(before.selection, now.selection) || !equal(before.cut, now.cut) || !equal(step, now.step)) throw changed()
        }
        const media = await sourceFrame(parts, processes, ctx, before)
        const png = await maskOf(before, media, args.box)
        if (await belowFloor(parts.dataDir, parts.diskFloor, png.length)) throw new KernelError('refused', DISK_FULL)
        check()
        const mask = await ctx.session.project.putAsset(png)
        check()
        const base = {
          id: randomUUID(),
          kind: kindOf(step),
          version: step.data.version,
          on: true,
          settings: { ...step.data.defaults, mask },
        }
        const edit = changedStep(base, step, args.prompt ? { prompt: args.prompt } : {}, 1)
        const referenceOnly = source.kind === 'video'
        const name = `${source.name} · ${referenceOnly ? '参考帧 · ' : ''}${step.data.name}`
        const params: ImageParams = { name, recipe: null, results: [media], current: 0, size: NODE_SIZE, steps: [edit], outputs: {} }
        const size = { w: NODE_SIZE, h: (NODE_SIZE * media.height) / media.width }
        const { bus } = ctx.session
        const [position] = placeAround([size], { x: 0, y: 0 }, cardRects(bus.document))
        const { id } = write(ctx, 'node.create', { type: IMAGE, position, params }, []) as { id: string }
        ctx.handles.saw([id], bus)
        ctx.cardProgress?.(`画布 · 准备${step.data.name}`, id, '保留原片，在独立卡片上处理所选区域')
        return { text: JSON.stringify({ picture: ctx.handles.of('p', id), step: step.id, referenceOnly }) }
      })
    },
  })
}
