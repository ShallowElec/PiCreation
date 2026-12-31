/** Reusable inputs for generation. Only generate starts a run; only edit_timeline puts its result in the film. */
import { equal } from '@picreation/core'
import { z } from 'zod'
import type { KernelParts } from '../parts'
import type { ProcessSupervisor } from '../processes'
import { creationMedia } from '../shared/creationMedia'
import { cardRects, cardTitle, IMAGE, readImage, shownResult, type ImageParams, type Result } from '../shared/image'
import { NODE_SIZE, placeAround } from '../shared/layout'
import { mediaOf } from '../shared/media'
import { mediaKindOf } from '../shared/mediaId'
import { sourceAt } from '../shared/retime'
import { KernelError } from '../shared/rpc'
import { inPointIn, playedCut, type Cut, type FilmSource } from '../shared/timeline'
import { activeCutFor, checkCutTarget, cutTarget } from './cut'
import { cutMedia } from './cutMedia'
import { pictureOf, write } from './edit'
import { handle } from './handles'
import { MAX_IMAGES, type ToolContext, type ToolRegistry, type ToolResult } from './registry'

const id = z.string().min(1).max(256)
const frame = z.int().min(0).max(10_000_000)
const sample = z
  .strictObject({
    ref: id.optional().describe('A project visual from search_cut_media. Use alone, with a source frame.'),
    clip: id.optional().describe('Main clip or overlay id from read_cut. Use its trim, speed and held end.'),
    picture: handle('p').optional().describe('A candidate card. Without clip, sample the whole file at the cut fps.'),
    result: z.int().nonnegative().optional().describe('Zero-based result on picture. Omit for the shown result, including edit steps.'),
    frame: z
      .union([frame, z.enum(['first', 'middle', 'last'])])
      .default('middle')
      .describe('Local frame starting at 0, not cut time.'),
  })
  .refine(
    (s) =>
      s.ref !== undefined
        ? !s.picture && !s.clip && s.result === undefined
        : s.picture !== undefined || (s.clip !== undefined && s.result === undefined),
    'Give a ref alone or a clip or picture; result needs picture.',
  )
const MAX_EXTRACTED = 4
const frameInput = (limit: number) => z.strictObject({ ...cutTarget, frames: z.array(sample).min(1).max(limit) })
const input = frameInput(MAX_IMAGES)
const segment = z.strictObject({
  ...cutTarget,
  clip: id,
  range: z.strictObject({ start: frame, end: frame }).optional().describe('Optional local frames [start,end) within this clip.'),
})

function visual(source?: FilmSource) {
  if (!source || source.kind === 'audio' || mediaKindOf(source.asset) !== source.kind)
    throw new KernelError('invalid', 'No picture or video to read. Choose a visual result from read_cut or find_items.')
  return source
}

function target(
  ctx: ToolContext,
  cut: Cut,
  { clip: id, picture, result, frame, ref }: z.infer<typeof sample>,
  media?: Map<string, FilmSource>,
) {
  const clip = id === undefined ? undefined : (cut.clips.find((c) => c.id === id) ?? cut.overlays?.find((c) => c.id === id))
  if (id !== undefined && !clip) throw new KernelError('not-found', 'No such visual clip. Call read_cut again.')
  let candidate = ref ? media?.get(ref) : clip?.source
  if (picture !== undefined) {
    const p = pictureOf(ctx, picture)
    result ??= p.current
    const file = result === p.current ? shownResult(p) : p.results[result]
    if (!file) throw new KernelError('not-found', 'No such result. Inspect the card or wait_for_run first.')
    candidate = mediaOf(cardTitle(ctx.session.bus.document, p), file, picture)
  }
  const source = visual(candidate)
  const inFrame = !clip ? 0 : clip.source?.asset === source.asset ? clip.inFrame : inPointIn(clip, source, cut.fps)
  return {
    source,
    frame,
    inFrame,
    speed: clip?.speed ?? 1,
    retime: clip?.retime,
    frames: clip?.frames,
    origin: {
      ...(ref !== undefined && { ref }),
      ...(id !== undefined && { clip: id }),
      ...(picture !== undefined && { picture: ctx.handles.of('p', picture), result }),
    },
  }
}

/** A segment gets its own step chain. Stills can share a card, except that two sockets require different cards. */
function inputs(ctx: ToolContext, files: { name: string; media: Result }[]): string[] {
  const { bus } = ctx.session
  const doc = bus.document
  const available = new Map<string, string[]>()
  const wanted = new Set(files.filter(({ media }) => media.kind !== 'video').map(({ media }) => media.asset))
  if (wanted.size) {
    for (const node of Object.values(doc.nodes)) {
      const p = readImage(node)
      if (!p || p.shotId || p.recipe || p.steps.length || p.results.length !== 1) continue
      const asset = p.results[p.current]?.asset
      if (!asset || !wanted.has(asset)) continue
      const ids = available.get(asset) ?? []
      ids.push(node.id)
      available.set(asset, ids)
    }
  }
  const ids = files.map(({ media }) => available.get(media.asset)?.pop())
  const add = files.flatMap((f, i) => (ids[i] === undefined ? [{ ...f, i }] : []))
  if (add.length) {
    const sizes = add.map(({ media }) => ({ w: NODE_SIZE, h: (NODE_SIZE * media.height) / media.width }))
    const positions = placeAround(sizes, { x: 0, y: 0 }, cardRects(doc))
    const nodes = add.map(({ name, media }, i) => ({
      key: String(i),
      type: IMAGE,
      position: positions[i]!,
      params: { name, recipe: null, results: [media], current: 0, size: NODE_SIZE, steps: [], outputs: {} } satisfies ImageParams,
    }))
    const made = write(ctx, 'canvas.paste', { nodes, edges: [] }, []) as { ids: string[] }
    add.forEach(({ i }, j) => (ids[i] = made.ids[j]!))
  }
  return ids.map((id) => {
    ctx.handles.saw([id!], bus)
    return ctx.handles.of('p', id!)
  })
}

export function registerCutGeneration(registry: ToolRegistry, parts: KernelParts, processes: ProcessSupervisor): void {
  const options = { views: parts.views, catalog: (account: string) => parts.backends.info(account) }
  const current = (ctx: ToolContext, args: z.infer<typeof input> | z.infer<typeof segment>, before?: Cut) => {
    const active = activeCutFor(ctx, options)
    checkCutTarget(active, args)
    if (parts.current() !== ctx.session || (before && !equal(before, active.cut)))
      throw new KernelError('conflict', 'The project or active cut changed. Call read_cut again before preparing inputs.')
    return active
  }

  const selection = (ctx: ToolContext, args: z.infer<typeof input>) => {
    const { document, film, offering, cut } = current(ctx, args)
    let media: Map<string, FilmSource> | undefined
    if (args.frames.some((s) => s.ref)) media = new Map(creationMedia(document, film, offering).map(({ ref, source }) => [ref, source]))
    const requests = args.frames.map((s) => target(ctx, cut, s, media))
    return { document, cut, requests, recipient: ctx.recipient }
  }

  // Pin the exact takes and timing shown in this call's question, even if a followed cut changes without a new revision.
  const pending = new WeakMap<ToolContext, ReturnType<typeof selection>>()
  async function frames(args: z.infer<typeof input>, ctx: ToolContext, keep: boolean): Promise<ToolResult> {
    const selected = ctx.callContext ? pending.get(ctx) : selection(ctx, args)
    pending.delete(ctx)
    if (!selected) throw new KernelError('refused', '未获准发送素材画面')
    const { cut, requests, document, recipient } = selected
    const check = () => {
      if (current(ctx, args, cut).document !== document || ctx.recipient !== recipient)
        throw new KernelError('conflict', '素材或接收模型已更改，请重新核对')
    }
    if (ctx.callContext) check()
    const pictures = await cutMedia(parts, processes, ctx, async ({ still }) => {
      const output = []
      for (const request of requests) {
        const { source, speed, inFrame, origin, frame, retime } = request
        const shot = await still(source, keep, (duration) => {
          const length = request.frames ?? (duration ? Math.max(1, Math.ceil(duration * cut.fps - 1e-6)) : 1)
          const local = typeof frame === 'number' ? frame : frame === 'first' ? 0 : frame === 'last' ? length - 1 : Math.floor(length / 2)
          if (local >= length) throw new KernelError('invalid', `Frame ${local} is outside this ${length}-frame source.`)
          if (duration && inFrame / cut.fps >= duration) throw new KernelError('invalid', 'The in-point is past the end of the video.')
          return { local, seconds: sourceAt({ inFrame, speed, retime, frames: length }, local) / cut.fps, fps: cut.fps }
        })
        output.push({ ...shot, origin, name: `${source.name} · 第 ${shot.local + 1} 帧` })
      }
      return output
    })
    check()
    const handles = keep
      ? inputs(
          ctx,
          pictures.map(({ name, media }) => ({ name, media: media! })),
        )
      : []
    const at = pictures.find(({ origin }) => origin.clip !== undefined)
    if (keep && handles.length && ctx.cardProgress)
      ctx.cardProgress('画布 · 准备参考帧', ctx.handles.id('p', handles[0]!, 'input'), '用选定的画面衔接镜头，保留原剪辑')
    else if (at) {
      const played = playedCut(cut)
      const clip = played.clips.find((c) => c.id === at.origin.clip) ?? played.overlays?.find((c) => c.id === at.origin.clip)
      if (clip)
        ctx.progress(keep ? '剪辑 · 提取首尾帧' : '剪辑 · 查看镜头画面', {
          episodeId: args.episodeId,
          cutId: cut.id,
          rev: ctx.session.bus.rev,
          frame: clip.start + at.local,
          clip: clip.id,
        })
    }
    return {
      text: JSON.stringify({
        frames: pictures.map(({ origin, local, seconds, held }, i) => ({
          ...origin,
          frame: local,
          ...(seconds !== undefined && { sourceSeconds: seconds, ...(held && { held }) }),
          ...(keep && { input: handles[i] }),
        })),
      }),
      images: pictures.map(({ image }) => image),
    }
  }

  // An external client already reads its own requested media. A built-in tool's images go on to the person's provider.
  function confirmFrames(args: z.infer<typeof input>, ctx: ToolContext) {
    if (!ctx.callContext) return
    if (!ctx.recipient) throw new KernelError('refused', '无法确认本轮接收画面的模型，未发送')
    const selected = selection(ctx, args)
    pending.set(ctx, selected)
    const { cut, requests } = selected
    return {
      title: `允许小派查看「${cut.name}」的 ${requests.length} 张素材画面？`,
      details: [
        { type: 'fact' as const, label: '本轮接收模型', value: ctx.recipient },
        { type: 'text' as const, text: '仅发送下列素材帧的缩略图，供本轮对话使用。合成后的画面需另行确认。' },
        ...requests.map(({ source, frame, origin }) => ({
          type: 'fact' as const,
          label: origin.result === undefined ? source.name : `${source.name} · 第 ${origin.result + 1} 版`,
          value: typeof frame === 'number' ? `第 ${frame + 1} 帧` : { first: '首帧', middle: '中间帧', last: '尾帧' }[frame],
        })),
      ],
      accept: '小派看画面',
      decline: '不发送',
    }
  }

  registry.register({
    name: 'inspect_cut_frames',
    does: [],
    title: '查看镜头画面',
    confirm: confirmFrames,
    description: `Compare sources before composition without editing. Request only the frames needed for one comparison together (up to ${MAX_IMAGES}); thumbnails follow request order. Copy documentId, rev, episodeId and cutId from read_cut. Pass both clip and picture to preview a candidate with that clip’s timing.`,
    effect: 'read',
    input,
    source: 'builtin',
    maxImages: MAX_IMAGES,
    run: (args, ctx) => frames(args, ctx, false),
  })
  registry.register({
    name: 'extract_cut_frames',
    does: ['canvas.paste'],
    title: '提取首尾帧',
    confirm: confirmFrames,
    description: `Like inspect_cut_frames; also saves up to ${MAX_EXTRACTED} full-size stills as independent input cards. For a bridge, use the outgoing last and incoming first as create_pictures(forCut:true) inputs first and last. To extend by generation use the outgoing last as first. No generation or change to the cut.`,
    effect: 'edit',
    input: frameInput(MAX_EXTRACTED),
    source: 'builtin',
    maxImages: MAX_EXTRACTED,
    run: (args, ctx) => frames(args, ctx, true),
  })
  registry.register({
    name: 'prepare_cut_segment',
    does: ['canvas.paste'],
    title: '提取剪辑片段',
    description:
      'Prepares the selected picture interval on its own video card without touching the original. No AI call. For video-to-audio use edit_steps to add picreation.steps-video:soundtrack with keep:false, model and prompt; generate what:steps, wait_for_run, then edit_timeline place its shown video as audio, track effects at start. For native video-extend add picreation.steps-video:extend instead and place only the new tail with inFrame=frames.',
    effect: 'edit',
    input: segment,
    source: 'builtin',
    async run(args, ctx) {
      const { cut } = current(ctx, args)
      const played = playedCut(cut)
      const clip = played.clips.find((c) => c.id === args.clip) ?? played.overlays?.find((c) => c.id === args.clip)
      if (!clip) throw new KernelError('not-found', 'Choose a playing clip or overlay from read_cut.')
      const source = visual(clip.source)
      const { start, end } = args.range ?? { start: 0, end: clip.frames }
      if (start >= end || end > clip.frames) throw new KernelError('invalid', 'Choose a nonempty range within the clip.')
      const media = await cutMedia(parts, processes, ctx, (tools) => tools.segment(cut, clip, source, { start, end }))
      current(ctx, args, cut)
      const [picture] = inputs(ctx, [{ name: `${source.name} · 剪辑片段`, media }])
      ctx.cardProgress?.('画布 · 提取片段', ctx.handles.id('p', picture!, 'input'), '只处理选中的片段，不覆盖原素材')
      return { text: JSON.stringify({ picture, start: clip.start + start, frames: end - start, fps: cut.fps, duration: media.duration }) }
    },
  })
}
