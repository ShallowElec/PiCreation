import { equal } from '@picreation/core'
import { z } from 'zod'
import { showsSince } from '../filmWatch'
import { nameIn } from '../plain'
import { withoutSecrets } from '../said'
import { changeRate, copyCut, pictureClip, renameCut } from '../shared/assemble'
import { beforeClip, lengthFrom, lengthTo, transitionTo, withClipProperties, withTrack } from '../shared/clipProperties'
import type { CutMark } from '../shared/cutDesk'
import { changedLock, editCut, lockText } from '../shared/editCut'
import { FIRST_CUT, cutInEdit, filmId, filmRecords, replaceEpisode, type Episode, type FilmEdit } from '../shared/film'
import { followAgain, followCut, storedCut, takeShots, whyNotFollow } from '../shared/followCut'
import { worded } from '../shared/reason'
import { reviewPlace, withReview, withReviewStatus } from '../shared/reviews'
import { KernelError } from '../shared/rpc'
import { shotShows } from '../shared/shots'
import {
  boardEstimate,
  clipAt,
  clipSchema,
  cutSchema,
  endOf,
  framesLeft,
  laidOut,
  pictureLength,
  settled,
  tracks,
  type Cut,
  type FilmSource,
  type PlayedCaption,
} from '../shared/timeline'
import type { Act } from './acts'
import { asked } from './asked'
import { MAX_TEXT } from './dispatcher'
import { filmAt, filmFields, filmSource, saveFilm, sawFilm, shotIn, sourceField, type FilmAt, type FilmToolsOptions } from './filmContext'
import { filmInstall, renderCaller } from './filmRender'
import { applySound, itemField, mayTranscribe, mixOperation, soundOperation } from './filmSound'
import { handle, type Handles } from './handles'
import type { ToolContext, ToolRegistry, ToolResult } from './registry'

const words = {
  follow: '重新跟随分镜',
  take: '添加分镜',
  place: '添加画面',
  move: '移动',
  trim: '裁剪',
  split: '分割',
  roll: '滚动',
  slide: '滑动',
  slip: '滑移',
  speed: '变速',
  exclude: '排除或恢复',
  remove: '移除',
  replace: '替换画面',
  lockVersion: '锁定版本',
  followShot: '跟随镜头',
  cutToSource: '缩短到素材长度',
  detach: '分离音频',
  picture: '调整画面',
  transition: '转场',
  track: '调整轨道',
  settings: '剪辑设置',
  rename: '修改版本名称',
  review: '添加批注',
  status: '修改批注状态',
  mix: '混音',
}
const statuses = { open: '待修改', changed: '待复核', approved: '已通过' }
const op = <T extends keyof typeof words>(name: T) => asked('操作', z.literal(name), { words })
const offset = asked('偏移帧数', z.int().describe('Signed number of frames.'))
const index = z.int().nonnegative().describe('Zero-based final clip index, including excluded clips.')
const frame = clipSchema.shape.inFrame
const copy = asked(
  '另存版本',
  cutSchema.shape.name.optional().describe('Name of a new copy. Changes only that copy; does not switch the page.'),
)
const cutOperation = z.discriminatedUnion('op', [
  z.strictObject({ op: op('follow') }),
  z.strictObject({
    op: op('take'),
    shots: asked(
      '镜头',
      z
        .array(z.union([handle('h'), z.string().regex(/^\d+$/), z.int().nonnegative()]))
        .min(1)
        .optional(),
    ),
  }),
  z.strictObject({
    op: op('place'),
    source: sourceField,
    to: asked('位置', index.optional()),
    inFrame: asked('源入点', frame.optional()),
    frames: asked('时长（帧）', clipSchema.shape.frames.optional()),
  }),
  z.strictObject({ op: op('move'), item: itemField, to: asked('位置', index) }),
  z.strictObject({
    op: op('trim'),
    item: itemField,
    frames: asked('时长（帧）', clipSchema.shape.frames.optional().describe('New duration. Alternatively give source inFrame/outFrame.')),
    edge: asked('裁剪一端', z.enum(['start', 'end']).optional(), { words: { start: '开头', end: '结尾' } }),
    inFrame: asked('源入点', frame.optional()),
    outFrame: asked('源出点', frame.optional()),
  }),
  z.strictObject({ op: op('split'), item: itemField, at: asked('切点', frame.describe('Frames into this clip, not the cut.')) }),
  z.strictObject({ op: op('roll'), item: itemField, frames: offset }),
  z.strictObject({ op: op('slide'), item: itemField, frames: offset }),
  z.strictObject({ op: op('slip'), item: itemField, frames: offset }),
  z.strictObject({ op: op('speed'), item: itemField, speed: asked('速度', clipSchema.shape.speed) }),
  z.strictObject({ op: op('exclude'), item: itemField, excluded: asked('排除', z.boolean()) }),
  z.strictObject({ op: op('remove'), item: itemField }),
  z.strictObject({ op: op('replace'), item: itemField, source: sourceField, ripple: asked('使用素材时长', z.boolean().optional()) }),
  z.strictObject({ op: op('lockVersion'), item: itemField }),
  z.strictObject({ op: op('followShot'), item: itemField }),
  z.strictObject({ op: op('cutToSource'), item: itemField }),
  z.strictObject({ op: op('detach'), item: itemField }),
  mixOperation,
  z.strictObject({
    op: op('picture'),
    item: itemField,
    fit: asked('适配', clipSchema.shape.fit.optional(), { words: { cover: '裁切', contain: '适配' } }),
    zoom: asked('缩放', clipSchema.shape.zoom),
    panX: asked('横移', clipSchema.shape.panX),
    panY: asked('纵移', clipSchema.shape.panY),
  }),
  z.strictObject({
    op: op('transition'),
    item: itemField,
    transition: asked('转场', clipSchema.shape.transition, { words: { cut: '切', fade: '淡入淡出', dissolve: '叠化' } }),
    frames: asked('时长（帧）', frame.optional()),
  }),
  z.strictObject({
    op: op('track'),
    track: asked('轨道', z.enum(tracks), {
      words: { picture: '画面', captions: '字幕', dialogue: '对白', ambience: '环境', effects: '音效', music: '配乐' },
    }),
    locked: asked('锁定', z.boolean().optional()),
    muted: asked('静音或隐藏字幕', z.boolean().optional()),
    solo: asked('独奏', z.boolean().optional()),
    sync: asked('同步', z.boolean().optional()),
  }),
  z.strictObject({
    op: op('settings'),
    width: asked('宽度', cutSchema.shape.width.optional()),
    height: asked('高度', cutSchema.shape.height.optional()),
    fps: asked('帧率', cutSchema.shape.fps.optional()),
  }),
  z.strictObject({ op: op('rename'), name: asked('版本名称', cutSchema.shape.name), language: asked('语言', z.string().optional()) }),
  z.strictObject({
    op: op('review'),
    at: asked('批注帧', frame),
    text: asked('意见', z.string().trim().min(1)),
    assignee: asked('指派给', z.string().optional()),
  }),
  z.strictObject({
    op: op('status'),
    review: asked('批注', handle('w')),
    status: asked('状态', filmRecords.review.shape.status, { words: statuses }),
  }),
])

type CutOperation = z.infer<typeof cutOperation>
type Operation = CutOperation | z.infer<typeof soundOperation>
interface EditArgs<T> {
  episode?: string
  cut?: string
  copy?: string
  operations?: T[]
}

/** One batch changes a private value until every operation, including any media work, has succeeded. */
export interface TimelineEdit {
  at: FilmAt
  episode: Episode
  cut: Cut
  options: FilmToolsOptions
  ctx: ToolContext
  notes: string[]
  source(id: string): FilmSource
  check(): void
}

function trim(cut: Cut, edit: Extract<CutOperation, { op: 'trim' }>): Cut {
  const { item, edge, frames, inFrame, outFrame } = edit
  if (frames !== undefined && inFrame === undefined && outFrame === undefined)
    return editCut(cut, { type: edge === 'start' ? 'trimStart' : 'rippleTrim', clip: item, frames })
  if (frames !== undefined || edge || (inFrame === undefined && outFrame === undefined))
    throw new Error('请指定片段时长 frames，或用 inFrame、outFrame 指定源素材范围')
  const before = cut.clips.find((clip) => clip.id === item)!
  if (before.source?.kind !== 'video') throw new Error('静帧请用 frames 调整时长')
  if (outFrame !== undefined && outFrame <= (inFrame ?? before.inFrame)) throw new Error('源出点必须晚于源入点')
  const from = (next: Cut, start: number) => {
    const clip = next.clips.find((one) => one.id === item)!
    return editCut(next, { type: 'trimStart', clip: item, frames: lengthFrom(clip, start, cut.fps) })
  }
  const to = (next: Cut, end: number) => {
    const clip = next.clips.find((one) => one.id === item)!
    return editCut(next, { type: 'rippleTrim', clip: item, frames: lengthTo(clip, end, cut.fps) })
  }
  // Extend first when the wanted frames are entirely past the old end. Both edits carry linked sound and captions.
  if (inFrame !== undefined && outFrame !== undefined && lengthFrom(before, inFrame, cut.fps) <= 0) return from(to(cut, outFrame), inFrame)
  const next = inFrame === undefined ? cut : from(cut, inFrame)
  return outFrame === undefined ? next : to(next, outFrame)
}

function applyCut(work: TimelineEdit, edit: CutOperation): Cut | Promise<Cut> {
  const { ctx, at, cut, episode, options } = work
  if (edit.op === 'rename') return renameCut(cut, edit.name, edit.language)
  if (edit.op === 'settings') {
    const { op: _op, ...settings } = edit
    if (!Object.keys(settings).length) throw new Error('请指定分辨率或帧率')
    return { ...changeRate(cut, settings.fps ?? cut.fps), ...settings }
  }
  if (edit.op === 'track') {
    const { track } = edit
    let next = cut
    const fields = ['locked', 'muted', 'solo', 'sync'] as const
    if (fields.every((field) => edit[field] === undefined)) throw new Error('请指定 locked、muted、solo 或 sync')
    if (track === 'picture' && (edit.muted !== undefined || edit.sync !== undefined || edit.solo !== undefined))
      throw new Error('画面轨可以锁定；请用 mix 调整原声，或用 exclude 排除画面')
    if (track === 'captions' && edit.solo !== undefined) throw new Error('字幕轨请用 muted 显示或隐藏')
    for (const field of fields) if (edit[field] !== undefined) next = withTrack(next, track, field, edit[field])
    return edit.sync === undefined ? next : settled(next)
  }
  if (edit.op === 'review') {
    if (edit.at > pictureLength(cut)) throw new Error('请指定画面范围内的帧')
    work.episode = withReview(episode, {
      id: options.newId(),
      cutId: cut.id,
      created: at.now,
      ...reviewPlace(cut, edit.at),
      text: edit.text,
      author: ctx.name ?? ctx.principal?.name ?? ctx.accountName ?? '小派',
      assignee: edit.assignee ?? '',
    })
    return cut
  }
  if (edit.op === 'status') {
    if (!episode.reviews.some((review) => review.id === edit.review && review.cutId === cut.id)) throw new Error('请指定本版本的批注')
    work.episode = withReviewStatus(episode, edit.review, edit.status)
    return cut
  }
  if (edit.op === 'mix') return applySound(work, edit)
  if (edit.op === 'follow') {
    if (!episode.story.shots.length) throw new Error('请先用 edit_shots 添加镜头')
    if (cut.follows && cut === followCut(at.doc, episode, at.cut, at.offering)) return cut
    const blocked = whyNotFollow(cut)
    if (blocked) throw new Error(blocked)
    const reset = followAgain(storedCut(cut))
    const board = followCut(at.doc, episode, { ...reset, id: FIRST_CUT }, at.offering)
    if (cut.id === FIRST_CUT) return board
    work.notes.push('此版本已按当前分镜重新排列，不会自动加入后续新镜头。')
    return copyCut(board, cut.id, cut.name)
  }
  if (cut.locked.includes('picture')) throw new Error(lockText('picture'))
  if (edit.op === 'take') {
    const ids = edit.shots?.map((shot) => shotIn(episode, String(shot)).id)
    return takeShots(at.doc, episode, cut, at.offering, ids)
  }
  if (edit.op === 'place') {
    const source = work.source(edit.source)
    if (source.kind === 'audio') throw new Error('请用 edit_captions_and_sound 的 sound 添加声音')
    const to = edit.to ?? cut.clips.length
    if (to > cut.clips.length) throw new Error('请指定画面列表中的位置，或省略 to 追加到末尾')
    const clip = pictureClip(options.newId(), cut.fps, source)
    if (edit.inFrame) {
      if (source.kind !== 'video') throw new Error('静帧没有源入点，请只传 frames')
      clip.inFrame = edit.inFrame
      clip.frames = Math.min(clip.frames, framesLeft(clip, cut.fps))
    }
    if (edit.frames !== undefined) clip.frames = edit.frames
    if (clip.frames < 1 || clip.frames > framesLeft(clip, cut.fps)) throw new Error('源素材余量不足，请缩短片段')
    return { ...cut, clips: cut.clips.toSpliced(to, 0, clip) }
  }
  const clip = cut.clips.find((one) => one.id === edit.item)
  if (!clip) throw new Error('请选择本剪辑的画面片段')
  const { id } = clip
  switch (edit.op) {
    case 'trim':
      return trim(cut, edit)
    case 'split':
      return editCut(cut, { type: 'split', clip: id, at: edit.at, nextId: options.newId() })
    case 'move':
      return editCut(cut, { type: 'moveClip', clip: id, to: edit.to })
    case 'roll':
      return editCut(cut, { type: 'roll', left: id, frames: edit.frames })
    case 'slip':
    case 'slide':
      if (edit.op === 'slip' && clip.source?.kind !== 'video') throw new Error('请选视频片段滑移')
      return editCut(cut, { type: edit.op, clip: id, frames: edit.frames })
    case 'speed':
      if (clip.source?.kind !== 'video') throw new Error('请选视频片段变速，静帧请用 trim 调整时长')
      return editCut(cut, { type: 'setSpeed', clip: id, speed: edit.speed })
    case 'exclude':
      return editCut(cut, { type: 'exclude', clip: id, excluded: edit.excluded })
    case 'remove':
      return editCut(cut, { type: 'rippleDelete', clip: id })
    case 'replace':
      return editCut(cut, { type: 'replaceTake', clip: id, source: work.source(edit.source), ripple: edit.ripple })
    case 'lockVersion':
    case 'cutToSource':
      return editCut(cut, { type: edit.op, clip: id })
    case 'followShot':
      return editCut(cut, { type: 'followShot', clip: id, source: clip.shotId ? shotShows(at.doc, clip.shotId)?.source : undefined })
    case 'picture': {
      const { op: _op, item: _item, ...patch } = edit
      if (!Object.keys(patch).length) throw new Error('请设置适配、缩放或位置')
      return withClipProperties(cut, id, patch)
    }
    case 'transition': {
      const before = beforeClip(cut, id)
      const patch = transitionTo(clip, before, cut.fps, edit.transition, edit.frames)
      if (patch.transition === 'dissolve' && !before) throw new Error('第一个画面不能叠化，请选淡入淡出或切')
      if (edit.transition === 'fade' && edit.frames !== 0 && (clip.frames < 2 || (before && before.frames < 2)))
        throw new Error('淡入淡出需至少两帧画面，请先用 trim 延长画面')
      return withClipProperties(cut, id, patch)
    }
    case 'detach': {
      const next = editCut(cut, { type: 'detachAudio', clip: id, nextId: options.newId() })
      work.check()
      return Promise.resolve(options.routes.filmHasSound(clip.source!.asset, true, renderCaller(ctx))).then((sound) => {
        work.check()
        if (!sound) throw new Error('请选有原声的视频片段')
        return next
      })
    }
  }
}

const trackHelp = 'Use edit_cut with op track and locked:false to unlock the affected track first.'
const checkInput = 'Call read_film for the current cut, item handles and times, then correct the operation.'

function editFailure(error: unknown, i: number, op: string): never {
  if (!(error instanceof Error)) throw error
  const code = error instanceof KernelError ? error.code : 'invalid'
  const { message, detail } = worded(error)
  const hint = /锁定|解锁/u.test(message) || (detail && /锁定|解锁/u.test(detail)) ? trackHelp : checkInput
  throw new KernelError(code, `第 ${i + 1} 项未执行：${message}`, {
    detail: [detail, `${op}: nothing was saved. ${hint}`].filter(Boolean).join(' '),
  })
}

const changedCut = () => new KernelError('conflict', '剪辑或素材已更改，请用 read_film 重新读取。')

// A write advances the cut record's revision but its receipt shows clip IDs, not the pictures they now play.
const takeReads = new WeakMap<Handles, Map<string, number>>()

export function sawCutTakes(handles: Handles, cut: Cut, rev: number): void {
  let seen = takeReads.get(handles)
  for (const { follows, shotId, source } of cut.clips) {
    if (!follows || !shotId || !source) continue
    if (!seen) takeReads.set(handles, (seen = new Map()))
    seen.set(shotId, rev)
  }
}

/** Keep the sources selected for the batch through a component check, transcription or audio probe. */
function targetOf(ctx: ToolContext, options: FilmToolsOptions, args: EditArgs<Operation>) {
  const at = filmAt(ctx, options, args)
  const sources = new Map<string, FilmSource>()
  for (const edit of args.operations ?? []) {
    if ('source' in edit && !sources.has(edit.source)) sources.set(edit.source, filmSource(ctx, edit.source))
  }
  return { at, sources }
}

type Layout = ReturnType<typeof laidOut>
type ItemHandle = (one: { id: string }) => string

function captionCoverage(captions: Layout['captions']) {
  const lines: PlayedCaption[] = []
  for (const { played } of captions.values()) if (played && played.frames > 0 && played.text.trim()) lines.push(played)
  lines.sort((a, b) => a.start - b.start)
  // clipAt searches by end. Nested lines cover no extra frames and can put ends out of order.
  let through = 0
  return lines.filter((line) => {
    const end = endOf(line)
    if (end <= through) return false
    through = end
    return true
  })
}

function captionTrimNote(was: Layout, now: Layout, edits: Operation[], version: string, item: ItemHandle) {
  const trimmed = new Set<string>()
  for (const edit of edits) if (edit.op === 'trim') trimmed.add(edit.item)
  // A split keeps the original id on just the left half. Its caption can still span both halves.
  for (const edit of edits) if (edit.op === 'split') trimmed.delete(edit.item)
  if (!trimmed.size) return

  const byStart = new Map<number, Cut['clips'][number]>()
  for (const id of trimmed) {
    const clip = was.clips.get(id)
    if (clip && !clip.excluded) byStart.set(clip.start, clip)
  }
  const changes: string[] = []
  const operations: Operation[] = []
  let coverage: PlayedCaption[] | undefined
  for (const { played: line } of was.captions.values()) {
    if (!line || line.soundId) continue
    const original = byStart.get(line.start)
    if (original?.frames !== line.frames) continue
    const clip = now.clips.get(original.id)
    const caption = now.captions.get(line.id)?.played
    if (!clip || clip.excluded || !caption || caption.start !== clip.start || caption.frames === clip.frames) continue
    const handle = item(caption)
    // Only storyboard estimates can be trimmed without clearing their review flag.
    let caution = caption.review && !boardEstimate(caption) ? '（待复核）' : ''
    if (!caution && caption.frames < clip.frames) {
      coverage ??= captionCoverage(now.captions)
      const next = clipAt(coverage, endOf(caption))
      if (next && next.start < endOf(clip)) caution = '（延长会与其他字幕重叠）'
    }
    changes.push(`片段 ${item(clip)} ${clip.frames} 帧，字幕 ${handle} ${caption.frames} 帧${caution}`)
    if (!caution) operations.push({ op: 'trim', item: handle, frames: clip.frames })
  }
  if (!changes.length) return
  const note = `剪辑 ${version} 的原整镜字幕与画面时长不再一致：${changes.join('；')}`
  if (!operations.length) return note
  const args = JSON.stringify({ cut: version, operations })
  return `${note}。如需对齐，可用 edit_captions_and_sound ${args}`
}

function frameRange(id: string, start: number, end: number, overflow: boolean) {
  return `${id} [${start},${end})${overflow ? '（超出画面）' : ''}`
}

function captionMoveNote(was: Layout, now: Layout, frames: number, item: ItemHandle, room: number) {
  // Return null for the read_film hint before sorting if even the shortest possible intervals cannot fit.
  const maxRanges = Math.floor(room / 'i1 [0,1)'.length)
  const range = (one: Pick<PlayedCaption, 'id' | 'start' | 'frames'>) => {
    const end = endOf(one)
    return frameRange(item(one), one.start, end, end > frames)
  }
  const clips: string[] = []
  let last = -1
  let reordered = false
  // Only a reversal among surviving pictures is a reorder. A trim or exclusion can shift every later start.
  for (const clip of now.clips.values()) {
    const old = was.clips.get(clip.id)
    if (clip.excluded || !old || old.excluded) continue
    if (old.start < last) reordered = true
    last = old.start
    if (clips.length <= maxRanges && (old.start !== clip.start || old.frames !== clip.frames)) clips.push(range(clip))
  }
  if (!reordered) return

  const lines: PlayedCaption[] = []
  let hasCaptions = false
  for (const { played } of now.captions.values()) {
    if (!played || played.frames <= 0 || !played.text.trim()) continue
    hasCaptions = true
    const old = was.captions.get(played.id)?.played
    if (!old || old.start !== played.start || old.frames !== played.frames || endOf(played) > frames) lines.push(played)
    if (clips.length + lines.length > maxRanges) return null
  }
  if (!hasCaptions) return
  lines.sort((a, b) => a.start - b.start)
  const captions = lines.length ? `字幕 ${lines.map(range).join('、')}` : '当前可见字幕帧区间未变'
  return `captions 只列字幕编号，以下帧区间按播放顺序排列：片段 ${clips.join('、')}；${captions}`
}

/** These records are part of the same decision, but are not timeline items that cutChanges could compare. */
function batchMarks(operations: Operation[], copy: string | undefined, cut: Cut, episode: Episode): CutMark[] {
  const marks: CutMark[] = []
  if (copy) marks.push({ track: 'cut', item: 'copy', kind: 'add', name: '另存版本', detail: `另存为「${cut.name}」，原版不变` })
  for (const edit of operations) {
    if (edit.op === 'review') {
      const detail = `第 ${edit.at + 1} 帧：${edit.text}${edit.assignee ? `（指派给${edit.assignee}）` : ''}`
      marks.push({ track: 'cut', item: `review:${edit.at}`, kind: 'add', name: '添加批注', detail })
    }
    if (edit.op === 'status') {
      const review = episode.reviews.find((item) => item.id === edit.review)!
      const detail = `${review.text}：${statuses[review.status]} → ${statuses[edit.status]}`
      marks.push({ track: 'cut', item: edit.review, kind: 'change', name: '修改批注状态', detail })
    }
  }
  return marks
}

type Apply<T> = (work: TimelineEdit, op: T) => Cut | Promise<Cut>

async function saveBatch<T extends Operation>(
  ctx: ToolContext,
  options: FilmToolsOptions,
  { at, sources }: ReturnType<typeof targetOf>,
  args: EditArgs<T>,
  apply: Apply<T>,
): Promise<ToolResult> {
  const { copy, operations = [] } = args
  const { episode, doc, offering } = at
  const before = followCut(doc, episode, at.cut, offering)
  let checked = at.rev
  const work: TimelineEdit = {
    ctx,
    options,
    at,
    episode,
    cut: copy ? copyCut(before, options.newId(), copy) : before,
    notes: [],
    source: (id) => sources.get(id)!,
    check() {
      if (ctx.signal.aborted) throw new KernelError('refused', '已停止，剪辑未保存。请用 read_film 查看当前版本。')
      if (!ctx.stands()) throw new KernelError('refused', '审核模式已更改，请重新发起操作。')
      if (!at.stillOpen()) throw changedCut()
      if (ctx.session.bus.rev === checked) return
      // Another card may have finished while we waited. Check our inputs; the bus checks each write against the original revision.
      const now = filmAt(ctx, options, args)
      if (!equal(at.cut, now.cut) || !equal(before, followCut(now.doc, now.episode, now.cut, now.offering))) throw changedCut()
      if (operations.some(({ op }) => op === 'script') && !equal(episode.story, now.episode.story)) throw changedCut()
      for (const [id, source] of sources) if (!equal(source, filmSource(ctx, id))) throw changedCut()
      for (const edit of operations) if (edit.op === 'aligned' && at.doc.nodes[edit.card] !== now.doc.nodes[edit.card]) throw changedCut()
      checked = now.rev
    },
  }
  work.check()
  let captionNotes: Map<string, 'script' | 'write'> | undefined
  for (const [i, operation] of operations.entries()) {
    try {
      if (apply === applyCut && operation.op === 'replace') {
        // An earlier operation in this batch may already have locked the version.
        const clip = before.clips.find(({ id }) => id === operation.item)
        if (
          clip?.follows &&
          clip.shotId &&
          clip.source &&
          clip.source.asset !== work.source(operation.source).asset &&
          !showsSince(ctx.session.bus, takeReads.get(ctx.handles)?.get(clip.shotId) ?? 0, clip.shotId)
        )
          throw changedCut()
      }
      const pending = apply(work, operation)
      const next = pending instanceof Promise ? await pending : pending
      const locked = changedLock(work.cut, next)
      if (locked) throw new Error(lockText(locked))
      if (operation.op === 'script') {
        captionNotes ??= new Map()
        for (let j = work.cut.captions.length; j < next.captions.length; j++) captionNotes.set(next.captions[j]!.id, 'script')
      } else if (operation.op === 'write') {
        captionNotes ??= new Map()
        captionNotes.set(operation.item, 'write')
      }
      // Removing a sound can also delete hidden captions. Later cues can reuse their IDs.
      if (operation.op === 'remove' && captionNotes?.size) {
        if (next.sounds.length === work.cut.sounds.length) captionNotes.delete(operation.item)
        else if (next.captions.length < work.cut.captions.length) {
          const kept = new Set<string>()
          for (const { id } of next.captions) kept.add(id)
          for (const id of captionNotes.keys()) if (!kept.has(id)) captionNotes.delete(id)
        }
      }
      if (operation.op === 'import' && operation.mode === 'replace') captionNotes = undefined
      work.cut = next
    } catch (error) {
      editFailure(error, i, operation.op)
    }
  }
  work.check()
  const { cut, notes } = work
  const changed = !equal(before, cut)
  let next = work.episode
  if (changed) {
    const stored = storedCut(cut)
    const cuts = copy ? [...episode.cuts, stored] : episode.cuts.map((one) => (one.id === stored.id ? stored : one))
    next = { ...next, cuts }
  }
  if (next !== episode && !equal(next, episode)) {
    const { cutEdit } = ctx
    const review =
      cutEdit &&
      ((edit: FilmEdit, commit: () => number) => {
        const stored = cutInEdit(edit, episode.id, cut.id)
        const after = stored ? followCut(doc, next, stored, offering) : before
        return cutEdit({
          episodeId: episode.id,
          cutId: before.id,
          rev: ctx.session.bus.rev,
          title: apply === applyCut ? '编辑剪辑' : '编辑字幕与声音',
          reason: '',
          atomic: '这批操作在同一版本上依次执行，需整组采用或跳过。',
          before,
          // Compare a copy against its source, which is still the only version on the page.
          after: copy ? { ...after, id: before.id } : after,
          batch: () => batchMarks(operations, copy, cut, episode),
          current() {
            const now = filmAt(ctx, options, args)
            return followCut(now.doc, now.episode, now.cut, now.offering)
          },
          commit() {
            work.check()
            return commit()
          },
        })
      })
    const applied = await saveFilm(ctx, at, replaceEpisode(at.film, next), undefined, review)
    if (!applied) return { text: '已跳过这批修改，原版未变。' }
  } else sawFilm(ctx, at)
  const version = (id: string) => ctx.handles.of('c', filmId('cut', episode.id, id))
  const item = ({ id }: { id: string }) => ctx.handles.of('i', id)
  const receipt = {
    ...(copy && { copiedFrom: version(at.cut.id), message: '已另存版本，原版本未修改。请用返回的 cut 继续编辑副本。' }),
    cut: version(cut.id),
    name: nameIn(cut.name),
    fps: cut.fps,
    frames: pictureLength(cut),
    clips: cut.clips.map(item),
    sounds: cut.sounds.map(item),
    captions: cut.captions.map(item),
    reviews: next.reviews.flatMap((review) => (review.cutId === cut.id ? [ctx.handles.of('w', review.id)] : [])),
    notes,
  }
  const saved = (text: string): ToolResult => ({
    text,
    ...(copy && { createdCut: { episode: episode.id, source: before.id, cut: cut.id } }),
  })
  const base = JSON.stringify(receipt)
  let room = MAX_TEXT - base.length
  const addNote = (note: string) => {
    if (note.length > room) return false
    const size = JSON.stringify(note).length + (notes.length ? 1 : 0)
    if (size > room) return false
    room -= size
    notes.push(note)
    return true
  }
  if (apply === applyCut && cut.captions.length && !cut.muted.includes('captions')) {
    const trimmed =
      operations.some(({ op }) => op === 'trim') &&
      !before.muted.includes('captions') &&
      !before.locked.includes('captions') &&
      !cut.locked.includes('captions')
    const moved = operations.some(({ op }) => op === 'move')
    if (!trimmed && !moved) return saved(base)
    const was = laidOut(before)
    const now = laidOut(cut)
    const suggestion = trimmed && captionTrimNote(was, now, operations, receipt.cut, item)
    if (suggestion) addNote(suggestion)
    const timing = moved && captionMoveNote(was, now, receipt.frames, item, room)
    if (timing === null || (timing && !addNote(timing))) {
      const read = JSON.stringify({ cut: receipt.cut, parts: ['cut'] })
      addNote(`调序后请用 read_film ${read} 核对片段和字幕时间。`)
    }
    return saved(notes.length ? JSON.stringify(receipt) : base)
  }
  if (!captionNotes?.size) return saved(base)

  // Keep the script receipt intact even when the corrections do not fit.
  const { captions } = laidOut(cut)
  for (const source of ['script', 'write'] as const) {
    const script = source === 'script'
    if (!script && cut.muted.includes('captions')) continue
    const label = script ? '剧本字幕' : '已修改字幕'
    const keep = notes.length
    const available = room
    for (const [id, origin] of captionNotes) {
      if (origin !== source) continue
      const laid = captions.get(id)
      const line = script ? laid?.drawn : laid?.played
      if (!line) continue
      const end = endOf(line)
      const until = script ? end : Math.min(end, receipt.frames)
      if (until <= line.start) continue
      const range = frameRange(item(line), line.start, until, until < end)
      if (line.text.length > room || !addNote(`${label}（帧） ${range} ${JSON.stringify(withoutSecrets(line.text))}`)) {
        notes.length = keep
        room = available
        break
      }
    }
  }
  return saved(notes.length ? JSON.stringify(receipt) : base)
}

/** Bind the gate and the edit to the same version, even if another page becomes active during the FFmpeg check. */
function register<T extends Operation>(
  registry: ToolRegistry,
  options: FilmToolsOptions,
  name: string,
  title: string,
  description: string,
  operation: z.ZodType<T>,
  apply: Apply<T>,
): void {
  const selected = new WeakMap<EditArgs<T>, ReturnType<typeof targetOf>>()
  const input = z
    .strictObject({ ...filmFields, copy, operations: asked('操作', z.array(operation).optional()) })
    .refine((args) => args.copy || args.operations?.length, 'Give operations or a copy name. Call read_film for handles.')
  registry.register<EditArgs<T>>({
    name,
    title,
    effect: 'edit',
    source: 'builtin',
    does: name === 'edit_cut' ? ['film.save'] : ['film.save', 'transcribeFilmSound'],
    description: `${description} One atomic batch on the open (or named) cut. Times are frames, starting at zero. Returned captions are IDs only; use read_film for handles and playback order. Sources: asset a, material m or card p. To edit a copy, set copy to its new name and pass the returned cut in later calls.`,
    input,
    piece({ operations }) {
      for (const edit of operations ?? []) {
        if ('item' in edit && edit.item) return edit.item
        if (edit.op === 'script' && edit.clips?.length) return edit.clips[0]
      }
    },
    targets(args, ctx) {
      const target = targetOf(ctx, options, args)
      selected.set(args, target)
      const { at } = target
      const ids = new Set([filmId('cut', at.episode.id, at.cut.id)])
      for (const edit of args.operations ?? []) {
        if ('source' in edit && at.doc.nodes[edit.source]) ids.add(edit.source)
        if (edit.op === 'aligned') ids.add(edit.card)
        if (edit.op === 'status') ids.add(filmId('review', at.episode.id, edit.review))
      }
      return [...ids]
    },
    async acts({ operations = [] }, ctx) {
      const acts: Act[] = [{ does: 'film.save', readsResults: operations.some(({ op }) => op === 'aligned') }]
      if (operations.some(({ op }) => op === 'transcribe')) {
        mayTranscribe(ctx)
        acts.push({ does: 'transcribeFilmSound', known: [await filmInstall(options, ctx)] })
      } else if (operations.some(({ op }) => op === 'detach')) {
        const install = await filmInstall(options, ctx)
        if (!install.not?.includes('code')) acts[0]!.known = [{ ...install, also: ['code'] }]
      }
      return acts
    },
    run: (args, ctx) => saveBatch(ctx, options, selected.get(args) ?? targetOf(ctx, options, args), args, apply),
  })
}

export function registerFilmCut(registry: ToolRegistry, options: FilmToolsOptions): void {
  register(
    registry,
    options,
    'edit_cut',
    '编辑剪辑',
    'Edit picture clips, tracks, transitions, levels, reviews and versions. follow resets clips, sounds and captions to the storyboard (later versions take a snapshot). It refuses cuts with overlays, adjustment layers, chapters, markers or template links. take adds missing shots or the named shots without resetting. trim changes the duration at the end by default. detach separates original audio. mix fades a sound, not the picture.',
    cutOperation,
    applyCut,
  )
  register(
    registry,
    options,
    'edit_captions_and_sound',
    '编辑字幕与声音',
    'Add timed captions or script dialogue, import SRT/VTT (append by default), or transcribe a saved sound locally (own and run required). aligned uses words from an align result to insert captions, cut media by text or both. sound adds audio: track music for music, dialogue for voice. mix sets gain (1 = original), fades and track. move, trim and remove work on sounds or captions; split divides caption text.',
    soundOperation,
    applySound,
  )
}
