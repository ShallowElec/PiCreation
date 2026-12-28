import { z } from 'zod'
import { requireScope } from '../auth'
import { makeSound, uncaptioned } from '../shared/assemble'
import {
  duplicateSound,
  fadeProblem,
  reviewCaption,
  selectedTimelineItem,
  splitCaption,
  transcriptCaption,
  withClipProperties,
  withoutCaption,
  withSoundProperties,
} from '../shared/clipProperties'
import { applyDialogue } from '../shared/dialogueCut'
import { editCut, lockText } from '../shared/editCut'
import { followCut } from '../shared/followCut'
import { KernelError } from '../shared/rpc'
import { wordsIn } from '../shared/shotLength'
import { applySoundCaptionImport, prepareSoundCaptionImport, prepareSoundCaptionTranscription } from '../shared/soundSubtitleImport'
import type { StoryDraft } from '../shared/story'
import { applyCaptionImport, prepareCaptionImport } from '../shared/subtitleImport'
import {
  audioTracks,
  clipSchema,
  cutSchema,
  detached,
  laidOut,
  pictureLength,
  playedCut,
  type Caption,
  type Cut,
  type DrawnSound,
  type PlayedClip,
  type Track,
} from '../shared/timeline'
import { asked } from './asked'
import { filmCaller, sourceField } from './filmContext'
import type { TimelineEdit } from './filmCut'
import { renderCaller } from './filmRender'
import { handle } from './handles'
import type { ToolContext } from './registry'
import { requireFile, resultFields, studioResult } from './studioMedia'
import { sourceStart } from '../shared/retime'
export const itemField = asked('片段', handle('i'))
const start = asked('开始帧', clipSchema.shape.inFrame)
const frames = asked('时长（帧）', clipSchema.shape.frames)
const inFrame = asked('源入点', clipSchema.shape.inFrame.optional())
const soundTrack = asked('音轨', z.enum(audioTracks).optional(), {
  words: { dialogue: '对白', ambience: '环境', music: '配乐', effects: '音效' },
})
const levels = {
  volume: asked('音量', clipSchema.shape.volume.optional()),
  fadeIn: asked('淡入（帧）', clipSchema.shape.inFrame.optional()),
  fadeOut: asked('淡出（帧）', clipSchema.shape.inFrame.optional()),
}
const words = {
  caption: '添加字幕',
  script: '按剧本生成字幕',
  aligned: '使用已对齐台词',
  style: '字幕样式',
  write: '校对字幕',
  split: '拆分字幕',
  import: '导入字幕',
  transcribe: '本机转写',
  sound: '添加声音',
  mix: '混音',
  duplicate: '复制声音',
  replace: '更换声音',
  transcript: '修改转写',
  fromTranscript: '用转写创建字幕',
  link: '关联画面',
  unlink: '取消关联',
  move: '移动',
  trim: '裁剪',
  remove: '移除',
  overflow: '处理超出画面的声音',
}
const op = <T extends keyof typeof words>(name: T) => asked('操作', z.literal(name), { words })
export const mixOperation = z.strictObject({ op: op('mix'), item: itemField, track: soundTrack, ...levels })
export const soundOperation = z.discriminatedUnion('op', [
  z.strictObject({
    op: op('caption'),
    start,
    frames,
    text: asked('字幕', z.string().min(1)),
    sound: asked('关联声音', handle('i').optional()),
  }),
  z.strictObject({
    op: op('script'),
    clips: asked('画面片段', z.array(handle('i')).min(1).optional().describe('Default: all playing shots, in timeline order.')),
  }),
  z.strictObject({
    op: op('style'),
    captionSize: asked('字幕大小', cutSchema.shape.captionSize),
    captionHeight: asked('字幕高度', cutSchema.shape.captionHeight),
  }),
  z.strictObject({
    op: op('write'),
    item: itemField,
    text: asked('字幕', z.string().min(1)),
    review: asked('待复核', z.boolean().optional()),
  }),
  z.strictObject({
    op: op('split'),
    item: itemField,
    at: asked('拆分位置', z.int().positive().describe('Caret offset in the text, as in JS.')),
  }),
  z.strictObject({
    op: op('import'),
    text: asked('字幕文件内容', z.string().min(1).describe('UTF-8 SRT or WebVTT contents, not a path.')),
    item: asked('按声音源时间导入', handle('i').optional().describe('Sound handle for source-relative cues; otherwise cut time.')),
    mode: asked('导入方式', z.enum(['append', 'replace']).optional(), { words: { append: '追加', replace: '替换' } }),
  }),
  z.strictObject({
    op: op('aligned'),
    ...resultFields,
    action: asked('插入内容', z.enum(['captions', 'cut', 'both']), { words: { captions: '字幕', cut: '按词剪辑', both: '片段和字幕' } }),
    first: asked('首词序号', z.int().positive().describe('First word number from 1 in inspect_item. Uncertain words need review.')),
    last: asked('末词序号', z.int().positive().describe('Last word number, inclusive.')),
    start: asked(
      '插入位置（帧）',
      clipSchema.shape.inFrame
        .optional()
        .describe('First caption or audio at this frame. Defaults to original time for captions, 0 for audio. Video appends; omit start.'),
    ),
  }),
  z.strictObject({ op: op('transcribe'), item: itemField, language: asked('语言', z.enum(['auto', 'zh', 'en']).optional()) }),
  z.strictObject({
    op: op('sound'),
    source: sourceField,
    track: soundTrack,
    start,
    inFrame,
    frames: asked('时长（帧）', clipSchema.shape.frames.optional()),
    transcript: asked('转写', z.string().optional()),
    ...levels,
  }),
  mixOperation,
  z.strictObject({ op: op('duplicate'), item: itemField }),
  z.strictObject({ op: op('replace'), item: itemField, source: sourceField }),
  z.strictObject({ op: op('transcript'), item: itemField, text: asked('转写', z.string()) }),
  z.strictObject({ op: op('fromTranscript'), item: itemField }),
  z.strictObject({ op: op('link'), item: itemField, clip: asked('画面片段', handle('i')) }),
  z.strictObject({ op: op('unlink'), item: itemField }),
  z.strictObject({ op: op('move'), item: itemField, start, inFrame }),
  z.strictObject({
    op: op('trim'),
    item: itemField,
    start: asked('开始帧', clipSchema.shape.inFrame.optional()),
    frames: asked('时长（帧）', clipSchema.shape.frames.optional()),
  }),
  z.strictObject({ op: op('remove'), item: itemField }),
  z.strictObject({
    op: op('overflow'),
    item: itemField,
    fix: asked('处理方式', z.enum(['moveEarlier', 'extendPicture']), { words: { moveEarlier: '前移', extendPicture: '延长画面' } }),
  }),
])

type SoundOperation = z.infer<typeof soundOperation>

export function mayTranscribe(ctx: ToolContext): void {
  const caller = filmCaller(ctx)
  try {
    requireScope(caller.principal, 'own')
    requireScope(caller.principal, 'run')
  } catch (error) {
    if (!(error instanceof KernelError)) throw error
    throw new KernelError('forbidden', '本机转写需要 own 和 run 权限；可用 edit_captions_and_sound 的 import 导入已有字幕。')
  }
  if (caller.remote) throw new KernelError('refused', '请在本机转写，或用 edit_captions_and_sound 的 import 导入已有字幕。')
}

function unlocked(cut: Cut, track: Track): void {
  if (cut.locked.includes(track)) throw new Error(lockText(track))
}

/** A split shot says its lines once, over the pieces that still meet. */
function* shotDialogue(story: StoryDraft, pictures: PlayedClip[]) {
  const shots = new Map(story.shots.map((shot) => [shot.id, shot]))
  for (let i = 0; i < pictures.length; i++) {
    const first = pictures[i]!
    const shot = first.shotId && shots.get(first.shotId)
    if (!shot) continue
    let sound = shot.sound
    let count = wordsIn(sound).length
    if (!count) {
      sound = shot.anchor ? story.script.slice(shot.anchor.start, shot.anchor.end) : shot.source
      count = wordsIn(sound).length
    }
    if (!count) continue
    let end = first.start + first.frames
    while (pictures[i + 1]?.shotId === shot.id && pictures[i + 1]!.start === end) end += pictures[++i]!.frames
    yield { sound, count, start: first.start, end }
  }
}

/** On a cut with no captions the entire script operation must fit, without falling back to prose. */
export function canCaptionShots(story: StoryDraft, pictures: PlayedClip[]): boolean {
  let spoken = false
  for (const { count, start, end } of shotDialogue(story, pictures)) {
    const duration = end - start
    if (count > duration) return false
    // Rounding the boundaries gives the longest line the ceiling of its share of the joined clips.
    if (!cutSchema.shape.captions.element.shape.frames.safeParse(Math.ceil(duration / count)).success) return false
    spoken = true
  }
  return spoken
}

function fromScript({ cut, episode, options }: TimelineEdit, clips: string[] | undefined): Cut {
  unlocked(cut, 'captions')
  const played = playedCut(cut)
  const selected = clips && new Set(clips)
  const pictures = selected ? played.clips.filter(({ id }) => selected.has(id)) : played.clips
  if (!pictures.length || (selected && pictures.length !== selected.size)) throw new Error('请先用 edit_cut 添加或恢复选中的画面')
  const captions: Caption[] = []
  const put = (lines: string[], start: number, end: number, storyboard = false) => {
    if (end - start < lines.length) throw new Error('对白多于画面帧数，请先用 edit_cut 延长画面')
    const at = (i: number) => start + Math.round(((end - start) * i) / lines.length)
    lines.forEach((text, i) => {
      const id = options.newId()
      const origin = storyboard ? { id: `board:${id}`, review: true } : { id }
      captions.push({ ...origin, text, start: at(i), frames: at(i + 1) - at(i) })
    })
  }
  let spoken = false
  for (const { sound, start, end } of shotDialogue(episode.story, pictures)) {
    spoken = true
    put(uncaptioned(sound, played.captions, start, end), start, end, true)
  }
  if (!spoken && !selected) {
    const script = episode.story.script.trim()
    const end = pictureLength(cut)
    if (wordsIn(script).length) put(uncaptioned(script, played.captions, 0, end), 0, end)
    else {
      const present = new Set(played.captions.map(({ text }) => text.trim()))
      const lines = script
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line && !present.has(line))
      put(lines, 0, end)
    }
  }
  if (!captions.length) throw new Error('没有尚未配字幕的台词，请用 write_script 或 edit_shots 填写剧本或镜头对白')
  return { ...cut, captions: [...cut.captions, ...captions] }
}

/** The route transcribes the saved fragment. A preceding edit in this batch may move it, but not change what it plays. */
async function transcribe(work: TimelineEdit, sound: DrawnSound, language: 'auto' | 'zh' | 'en'): Promise<Cut> {
  const { ctx, at, cut, options } = work
  const saved = followCut(at.doc, at.episode, at.cut, at.offering)
  const before = laidOut(saved).sounds.get(sound.id)?.drawn
  if (
    !before?.source ||
    before.source.asset !== sound.source?.asset ||
    sourceStart(before) !== sourceStart(sound) ||
    before.speed !== sound.speed ||
    before.frames !== sound.frames
  )
    throw new Error('请先单独保存对声音素材和时长的修改，再用 edit_captions_and_sound 转写')
  const job = options.newId()
  const caller = renderCaller(ctx)
  const request = { documentId: ctx.session.documentId, episodeId: at.episode.id, cut: at.cut, soundId: sound.id, language }
  let stopping: Promise<unknown> | undefined
  const stop = () => {
    stopping = Promise.resolve(options.routes.cancelFilm(job, caller)).catch(() => ctx.progress('转写未能取消，请查看任务状态'))
  }
  work.check()
  ctx.signal.addEventListener('abort', stop, { once: true })
  try {
    const text = await options.routes.transcribeFilmSound(request, job, caller)
    work.check()
    return withCues(work, sound, prepareSoundCaptionTranscription(cut, sound, text))
  } finally {
    ctx.signal.removeEventListener('abort', stop)
    if (stopping) await stopping
  }
}

function withCues(work: TimelineEdit, sound: DrawnSound, cues: ReturnType<typeof prepareSoundCaptionImport>): Cut {
  if (!cues.captions.length && !cues.duplicates) throw new Error('这段声音范围内没有可导入的字幕，请检查源时间和裁剪范围')
  work.notes.push(`导入 ${cues.captions.length} 条，跳过 ${cues.skipped + cues.outside} 条，已有 ${cues.duplicates} 条`)
  return applySoundCaptionImport(work.cut, sound, cues)
}

function mix(cut: Cut, edit: z.infer<typeof mixOperation>): Cut {
  const { op: _op, item, ...patch } = edit
  if (!Object.keys(patch).length) throw new Error('请指定音量、淡入淡出或音轨')
  const selected = selectedTimelineItem(cut, item)
  if (selected?.kind === 'clip') {
    unlocked(cut, 'picture')
    if (detached(cut).has(item)) throw new Error('原声已分离，请用 read_film 查找声音片段再混音')
    if (patch.track || patch.fadeIn !== undefined || patch.fadeOut !== undefined)
      throw new Error('请用 edit_cut 的 detach 分离原声，再用声音片段的编号混音')
    return withClipProperties(cut, item, { volume: patch.volume! })
  }
  if (selected?.kind !== 'sound') throw new Error('请选择画面或声音片段')
  unlocked(cut, selected.item.track)
  if (patch.track) unlocked(cut, patch.track)
  const problem = fadeProblem(selected.item.frames, patch)
  if (problem) throw new Error(problem)
  return withSoundProperties(cut, item, patch)
}

export function applySound(work: TimelineEdit, edit: SoundOperation): Cut | Promise<Cut> {
  const { cut, options } = work
  if ('item' in edit && edit.op !== 'mix' && edit.op !== 'import') return changeItem(work, edit)
  switch (edit.op) {
    case 'script':
      return fromScript(work, edit.clips)
    case 'aligned': {
      const { file } = studioResult(work.ctx, edit)
      const studio = file.made?.recipe.creation?.studio
      if (studio?.spec.kind !== 'align' || !file.studioData?.words)
        throw new KernelError('invalid', '请选择台词对齐结果，用 inspect_item 核对词序。')
      if (edit.action !== 'captions') {
        const original = studio.media[0]!
        requireFile(work.ctx, original.kind === 'video' ? original.asset : file.asset)
      }
      return applyDialogue(cut, file, edit.action, edit.first - 1, edit.last - 1, edit.start)
    }
    case 'style': {
      unlocked(cut, 'captions')
      const { op: _op, ...style } = edit
      if (!Object.keys(style).length) throw new Error('请设置字幕大小或高度')
      return { ...cut, ...style }
    }
    case 'caption': {
      unlocked(cut, 'captions')
      const { start, frames, text, sound } = edit
      if (start + frames > pictureLength(cut)) throw new Error('请在画面范围内添加字幕，或先用 edit_cut 延长画面')
      if (sound && !laidOut(cut).sounds.has(sound)) throw new Error('找不到关联声音，请指定本版本的声音片段')
      return editCut(cut, { type: 'addCaption', caption: { id: options.newId(), start, frames, text, ...(sound && { soundId: sound }) } })
    }
    case 'sound': {
      const { op: _op, source, start, inFrame, frames, track, ...patch } = edit
      const sound = makeSound(cut, options.newId(), work.source(source), start, { track, inFrame, frames })
      unlocked(cut, sound.track)
      const problem = fadeProblem(sound.frames, patch)
      if (problem) throw new Error(problem)
      return editCut(cut, { type: 'addSound', sound: { ...sound, ...patch } })
    }
    case 'mix':
      return mix(cut, edit)
    case 'import': {
      unlocked(cut, 'captions')
      if (edit.item) {
        if (edit.mode === 'replace') throw new Error('声音源时间字幕只能追加；替换整轨请不传 item')
        const sound = laidOut(cut).sounds.get(edit.item)?.drawn
        if (!sound) throw new Error('请选择声音片段，或不传 item 按剪辑时间导入')
        unlocked(cut, sound.track)
        return withCues(work, sound, prepareSoundCaptionImport(cut, sound, edit.text))
      }
      const cues = prepareCaptionImport(cut, edit.text)
      work.notes.push(`导入 ${cues.captions.length} 条，跳过 ${cues.skipped} 条`)
      return applyCaptionImport(cut, cues, edit.mode ?? 'append')
    }
  }
}

type ItemEdit = Exclude<Extract<SoundOperation, { item: string }>, { op: 'mix' }>

function changeItem(work: TimelineEdit, edit: ItemEdit): Cut | Promise<Cut> {
  const { cut } = work
  const { item } = edit
  const selected = selectedTimelineItem(cut, item)
  if (edit.op === 'trim' && edit.start === undefined && edit.frames === undefined) throw new Error('请指定开始帧或时长')
  if (selected?.kind === 'caption') {
    unlocked(cut, 'captions')
    if (edit.op === 'move') {
      if (edit.inFrame !== undefined) throw new Error('字幕没有源入点，请只传 start')
      return editCut(cut, { type: 'moveCaption', caption: item, start: edit.start })
    }
    if (edit.op === 'trim') return editCut(cut, { type: 'trimCaption', caption: item, start: edit.start, frames: edit.frames })
    if (edit.op === 'remove') return withoutCaption(cut, item)
    if (edit.op === 'write') {
      if (!edit.text.trim()) throw new Error('字幕不能为空，请用 remove 移除字幕')
      const next = editCut(cut, { type: 'writeCaption', caption: item, text: edit.text })
      return edit.review ? reviewCaption(next, item) : next
    }
    if (edit.op === 'split') {
      const next = splitCaption(cut, item, edit.at)
      if (!next) throw new Error('请在字幕文字中间拆分，两边都要有文字且至少一帧')
      return next
    }
    throw new Error('请指定声音片段，不是字幕')
  }
  if (selected?.kind !== 'sound') throw new Error('请选择本剪辑的声音或字幕片段')
  const sound = selected.item
  unlocked(cut, sound.track)
  if ((edit.op === 'replace' || edit.op === 'transcript') && cut.captions.some((caption) => caption.soundId === item))
    unlocked(cut, 'captions')
  switch (edit.op) {
    case 'transcribe':
      unlocked(cut, 'captions')
      return transcribe(work, sound, edit.language ?? 'auto')
    case 'duplicate': {
      const action = duplicateSound(cut, sound)
      if (!action) throw new Error('声音缺少素材，请先用 replace 更换')
      return editCut(cut, action)
    }
    case 'replace':
      return editCut(cut, { type: 'replaceSound', sound: item, source: work.source(edit.source) })
    case 'transcript':
      return withSoundProperties(cut, item, { transcript: edit.text })
    case 'fromTranscript': {
      unlocked(cut, 'captions')
      const action = transcriptCaption(cut, sound)
      if (!action) throw new Error('先用 transcript 填写转写')
      return editCut(cut, action)
    }
    case 'link':
      return editCut(cut, { type: 'linkSound', sound: item, clip: edit.clip })
    case 'unlink':
      return editCut(cut, { type: 'unlinkSound', sound: item })
    case 'move':
      return editCut(cut, { type: 'moveSound', sound: item, start: edit.start, inFrame: edit.inFrame })
    case 'trim':
      return editCut(cut, { type: 'trimSound', sound: item, start: edit.start, frames: edit.frames })
    case 'remove':
      return editCut(cut, { type: 'deleteSound', sound: item })
    case 'overflow':
      return editCut(cut, { type: 'fixOverflow', sound: item, fix: edit.fix })
    case 'split':
    case 'write':
      throw new Error('请指定字幕片段，不是声音')
  }
}
