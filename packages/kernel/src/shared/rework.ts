/** A dependency view of the saved film. Only the active cut supplies editable targets. */
import type { ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import type { VoiceCue } from './filmCreation'
import { privateText, refOf } from './creationMedia'
import { storyboardLines, voiceCues } from './creationVoice'
import type { Episode } from './film'
import { dialogueLayout, voicePicture } from './filmDependencies'
import { followCut } from './followCut'
import { cardTitle, readImage, shownResult, type Offering } from './image'
import { kindOf } from './media'
import { mediaKindOf } from './mediaId'
import { itemId, rangeSchema, type FilmRange } from './productionFields'
import { reviewFrame } from './reviews'
import { KernelError } from './rpc'
import { cardSettings } from './shotPlaces'
import { allCardsOf, shotVersions } from './shots'
import { shotWords } from './shotWords'
import type { StoryShot } from './story'
import { audible, clipAt, cutSources, detached, endOf, framesLeft, inPointIn, type Cut, type FilmSource, type PlayedClip } from './timeline'

const ref = z.string().regex(/^m-[0-9a-z]{1,50}-(?:png|jpg|webp|mp4|webm|mp3|wav)$/u, '请选择本项目的素材版本')
const root = z.union([
  z.strictObject({
    shot: itemId,
    line: z.int().nonnegative().optional().describe('Zero-based spoken line in this shot, excluding effects.'),
  }),
  z.strictObject({ item: itemId.describe('One item id in the open cut, not the same id in a different cut.') }),
  z.strictObject({ card: itemId, ref: ref.optional().describe('Only uses of this particular version of the card.') }),
  z.strictObject({ passage: rangeSchema.describe('UTF-16 offsets [start,end) in the current episode script.') }),
])
const ids = z
  .array(itemId)
  .min(1)
  .max(50)
  .refine((items) => new Set(items).size === items.length, '请勿重复选择')
const scope = { type: z.literal('rework'), root }
export const reworkSchema = z.discriminatedUnion('action', [
  z.strictObject({ ...scope, action: z.literal('inspect').describe('Read actual links, risks and local options. Does not edit.') }),
  z.strictObject({
    ...scope,
    action: z.literal('captions'),
    ids: ids.describe('Selected rework.captions ids only. Fill or re-estimate uncovered dialogue.'),
  }),
  z.strictObject({
    ...scope,
    action: z.literal('voice'),
    ids: ids.describe('Selected rework.cues ids. Prepare a list for prepare_cut_voice, never generate.'),
  }),
  z.strictObject({
    ...scope,
    action: z.literal('replace'),
    picks: z
      .array(z.strictObject({ id: itemId, ref }))
      .min(1)
      .max(50)
      .refine((items) => new Set(items.map((item) => item.id)).size === items.length, '同一片段只能选择一个版本')
      .describe('One existing rework.replacements option per selected clip. Does not switch the canvas or other edits.'),
  }),
])
export type ReworkOp = z.infer<typeof reworkSchema>
export type ReworkRoot = ReworkOp['root']
export interface ReworkTarget {
  kind: 'script' | 'shot' | 'card' | 'version' | 'clip' | 'caption' | 'voice' | 'review' | 'export'
  id: string
  label: string
  detail: string
  status: 'linked' | 'check' | 'stale' | 'locked'
  shot?: string
  cutId?: string
  frame?: number
  item?: string
  card?: string
  ref?: string
}
export interface ReworkReport {
  targets: ReworkTarget[]
  cues: VoiceCue[]
  captions: { id: string; text: string; frame: number; frames: number; reason: string; existing?: boolean }[]
  replacements: { id: string; frame: number; options: { ref: string; label: string }[] }[]
}

type Layout = ReturnType<typeof dialogueLayout>
type Item = { start: number; frames: number }
const intersects = (a: Item, b: Item) => a.start < endOf(b) && b.start < endOf(a)
const display = (value: string) => (privateText.test(value) ? '仅在项目中显示' : value.trim().replace(/\s+/gu, ' ').slice(0, 56))
const sourceKeys = (source?: FilmSource) => source && { ref: refOf(source.asset), card: source.nodeId }
const versionKey = (node: string, asset: string) => `${node}:${asset}`

/** Missing anchors may help locate a quote for review, but are never used by the automatic writer. */
function passageOf(script: string, shot: StoryShot) {
  if (shot.anchor) return shot.anchor
  const start = shot.source && script.indexOf(shot.source)
  if (typeof start === 'number' && start >= 0 && script.lastIndexOf(shot.source) === start)
    return { start, end: start + shot.source.length }
}

const wordsIn = (sound: string) => storyboardLines(sound).map((line) => line.text)

function passageWords(script: string, range: FilmRange, found: FilmRange) {
  const start = Math.max(found.start, script.lastIndexOf('\n', range.start - 1) + 1)
  const newline = script.indexOf('\n', range.end - 1)
  const end = Math.min(found.end, newline < 0 ? script.length : newline)
  return wordsIn(script.slice(start, end))
}

function focus(episode: Episode, active: Cut, layout: Layout, doc: ProjectDocument, root: ReworkRoot) {
  const { script, shots } = episode.story
  const chosen = new Map<string, StoryShot>()
  const lines = new Map<string, Set<string>>()
  let clip: PlayedClip | undefined
  let voice: string | undefined
  let caption: string | undefined
  let verified = true
  if ('shot' in root) {
    const shot = shots.find(({ id }) => id === root.shot)
    if (!shot) throw new KernelError('conflict', '分镜已变更，请重新选择')
    chosen.set(shot.id, shot)
    if (root.line !== undefined) {
      const words = wordsIn(shot.sound)
      const line = words[root.line]
      if (!line) throw new KernelError('conflict', '所选台词已变化，请重新选择')
      if (words.indexOf(line) !== words.lastIndexOf(line)) throw new KernelError('invalid', '分镜中有重复台词，请选择具体的时间线字幕')
      lines.set(shot.id, new Set([line]))
    }
  } else if ('passage' in root) {
    const { passage } = root
    if (passage.start < 0 || passage.end <= passage.start || passage.end > script.length)
      throw new KernelError('conflict', '剧本选区已变化，请重新选择')
    for (const shot of shots) {
      const span = passageOf(script, shot)
      if (!span || span.end <= passage.start || span.start >= passage.end) continue
      chosen.set(shot.id, shot)
      if (!shot.anchor || span.end > script.length || script.slice(span.start, span.end) !== shot.source) verified = false
      const spoken = passageWords(script, passage, span)
      if (spoken.length) {
        const voice = wordsIn(shot.sound)
        if (spoken.every((line) => voice.includes(line) && voice.indexOf(line) === voice.lastIndexOf(line)))
          lines.set(shot.id, new Set(spoken))
        else verified = false
      }
    }
  } else if ('item' in root) {
    const row = layout.dialogue.find(({ item }) => item.id === root.item)
    if (layout.captions.has(root.item)) caption = root.item
    voice = row?.sound?.id ?? (layout.sounds.has(root.item) ? root.item : undefined)
    clip =
      layout.clips.get(root.item) ??
      active.overlays?.find(({ id }) => id === root.item) ??
      row?.clip ??
      (voice ? voicePicture(layout, voice) : undefined)
    if (!clip && !caption && !voice) throw new KernelError('conflict', '片段已移动或移除，请重选画面、对白或字幕')
    const shot = shots.find((item) => item.id === clip?.shotId)
    if (shot) chosen.set(shot.id, shot)
  } else {
    const card = readImage(doc.nodes[root.card])
    if (!card) throw new KernelError('conflict', '素材卡已移除，请重新选择')
    const shown = shownResult(card)
    if (root.ref && !card.results.some((result) => refOf(result.asset) === root.ref) && (!shown || refOf(shown.asset) !== root.ref))
      throw new KernelError('conflict', '所选版本已不在这张素材卡中')
    for (const shot of shots) if (shot.id === card.shotId || shot.imageIds.includes(root.card)) chosen.set(shot.id, shot)
  }
  return { chosen, lines, clip, voice, caption, verified }
}

/** A result's recorded inputs, not the card's current incoming edges, identify which version a derivative used. */
function mediaBranch(doc: ProjectDocument, roots: Set<string>, ref?: string) {
  const children = new Map<string, { node: string; asset: string }[]>()
  const versions = new Map<string, Set<string>>()
  const queue: { node: string; asset: string }[] = []
  for (const node of Object.values(doc.nodes)) {
    const image = readImage(node)
    if (!image) continue
    const shown = shownResult(image)
    for (const [i, result] of image.results.entries()) {
      const files = i === image.current && shown && shown.asset !== result.asset ? [result.asset, shown.asset] : [result.asset]
      for (const asset of files) {
        if (roots.has(node.id) && (!ref || refOf(asset) === ref || refOf(result.asset) === ref)) queue.push({ node: node.id, asset })
        for (const input of result.made?.inputs ?? []) {
          const id = versionKey(input.node, input.asset)
          const list = children.get(id) ?? []
          list.push({ node: node.id, asset })
          children.set(id, list)
        }
      }
    }
  }
  for (const { node, asset } of queue) {
    const files = versions.get(node) ?? new Set<string>()
    if (files.has(asset)) continue
    files.add(asset)
    versions.set(node, files)
    for (const child of children.get(versionKey(node, asset)) ?? []) queue.push(child)
  }
  return versions
}

function cardTargets(
  doc: ProjectDocument,
  selected: ReturnType<typeof focus>,
  ids: Set<string>,
  targets: ReworkTarget[],
  branch?: Map<string, Set<string>>,
) {
  const stale = new Set<string>()
  for (const id of ids) {
    const node = doc.nodes[id]
    const card = readImage(node)
    if (!node || !card) {
      targets.push({ kind: 'card', id, label: '素材卡缺失', detail: '原引用已无法定位，保留现有剪辑素材', status: 'stale' })
      continue
    }
    const shot = card.shotId && selected.chosen.get(card.shotId)
    const label = display(cardTitle(doc, card)) || '素材卡'
    const shown = shownResult(card)
    const own = !!card.recipe?.prompt.trim()
    const target: ReworkTarget = {
      kind: 'card',
      id,
      label,
      shot: card.shotId,
      status: !shown ? 'stale' : own ? 'check' : 'linked',
      detail: !shown
        ? '暂无出片；未发起生成'
        : own
          ? '独立提示词，需确认，保留原卡'
          : shot
            ? '分镜关联卡；生成结果不会自动重做'
            : '素材引用，保留原卡',
    }
    targets.push(target)
    for (const [index, result] of card.results.entries()) {
      const current = index === card.current
      const version = current && shown ? shown : result
      const files = branch?.get(id)
      if (files && !files.has(version.asset) && !files.has(result.asset)) continue
      const asset = files && !files.has(version.asset) ? result.asset : version.asset
      const made = result.made
      const changed = !!(
        shot &&
        made?.followed !== undefined &&
        made.followed !== shotWords(shot, cardSettings(doc.nodes, node.params), made.recipe.output)
      )
      if (changed) {
        stale.add(versionKey(id, asset))
        if (current) {
          target.status = 'stale'
          target.detail = '生成时引用的分镜已变化，需确认是否重做'
        }
      }
      const ref = refOf(asset)
      targets.push({
        kind: 'version',
        id: `${id}:${index}`,
        card: id,
        ref,
        shot: card.shotId,
        label: `${label} · 第 ${index + 1} 版`,
        status: changed ? 'stale' : 'linked',
        detail: `${current ? '当前' : '历史'}${{ image: '图片', video: '视频', audio: '录音' }[kindOf(result)]}${changed ? '，生成依据已变化' : '，保留文件'}`,
      })
    }
  }
  return stale
}

function replacementOptions(doc: ProjectDocument, cut: Cut, clip: PlayedClip, next?: PlayedClip) {
  if (!clip.shotId || !clip.follows || clip.excluded || clip.group || clip.effects?.some((effect) => effect.mask?.keys?.length)) return []
  if (next?.protected && next.transition !== 'cut') return []
  const extra = next && !['cut', 'fade', 'match'].includes(next.transition) ? Math.min(next.transitionFrames, next.frames, clip.frames) : 0
  const seen = new Set([clip.source?.asset])
  const ordinals = new Map<string, number>()
  return shotVersions(doc, clip.shotId).flatMap(({ source, card }) => {
    const ordinal = (ordinals.get(card) ?? 0) + 1
    ordinals.set(card, ordinal)
    if (seen.has(source.asset) || source.kind === 'audio' || source.kind !== mediaKindOf(source.asset)) return []
    if (source.kind === 'image' && (clip.retime || clip.source?.kind === 'video')) return []
    const inFrame = inPointIn(clip, source, cut.fps)
    if (source.kind === 'video' && (!source.duration || framesLeft({ ...clip, source, inFrame }, cut.fps) < clip.frames + extra)) return []
    seen.add(source.asset)
    return [{ ref: refOf(source.asset), label: `${display(source.name) || '分镜'} · 第 ${ordinal} 版` }]
  })
}

function storyTargets(episode: Episode, root: ReworkRoot, { chosen, lines, verified }: ReturnType<typeof focus>, targets: ReworkTarget[]) {
  const { script } = episode.story
  if ('passage' in root)
    targets.push({
      kind: 'script',
      id: `${root.passage.start}:${root.passage.end}`,
      label: display(script.slice(root.passage.start, root.passage.end)),
      status: chosen.size && verified ? 'linked' : 'check',
      detail: !verified
        ? '原文和分镜无法唯一对应，请核对并选择具体分镜后重做'
        : chosen.size
          ? `选区涉及 ${chosen.size} 个分镜`
          : '选区没有可定位的分镜原文',
    })
  for (const shot of chosen.values()) {
    const span = passageOf(script, shot)
    const exact = span && span.end <= script.length && script.slice(span.start, span.end) === shot.source
    const label = `分镜 ${display(shot.number) || episode.story.shots.indexOf(shot) + 1}`
    if (!('passage' in root) && shot.source)
      targets.push({
        kind: 'script',
        id: shot.id,
        shot: shot.id,
        label: display(shot.source),
        status: !exact ? 'stale' : !shot.anchor ? 'check' : 'linked',
        detail: !exact
          ? '原文位置已失效，需重新关联'
          : !shot.anchor
            ? '仅文字相同，没有原文定位'
            : `剧本第 ${span.start + 1} 至 ${span.end} 字符`,
      })
    const dialogue = wordsIn(shot.sound)
    const differs = dialogue.length > 0 && wordsIn(shot.source).some((line) => !dialogue.includes(line))
    targets.push({
      kind: 'shot',
      id: shot.id,
      shot: shot.id,
      label,
      status: shot.source && !exact ? 'stale' : differs ? 'check' : 'linked',
      detail: differs
        ? '分镜对白与原文不同，保留独立改写'
        : display([...(lines.get(shot.id) ?? dialogue)].join(' / ') || shot.action) || '关联镜头',
    })
  }
}

function evidence(episode: Episode, cut: Cut, layout: Layout, spans: Item[], ids: Set<string>, targets: ReworkTarget[]) {
  const { id: cutId } = cut
  const name = display(cut.name)
  const fileOf = (item: string | undefined) => {
    if (!item) return
    return (layout.clips.get(item)?.source ?? layout.sounds.get(item)?.drawn.source ?? cut.overlays?.find(({ id }) => item === id)?.source)
      ?.asset
  }
  for (const review of episode.reviews) {
    if (review.cutId !== cutId) continue
    const { item, reference, itemFile, referenceFile } = review.finding ?? {}
    if ((item || reference) && !ids.has(item ?? '') && !ids.has(reference ?? '')) continue
    const frame = reviewFrame(review, cut, episode)
    if (!item && !reference && !spans.some((span) => span.start <= frame && frame < endOf(span))) continue
    const picture = clipAt(layout.playing, frame)
    const changed =
      (review.clip?.file && picture?.source?.asset !== review.clip.file) ||
      (itemFile && fileOf(item) !== itemFile) ||
      (referenceFile && fileOf(reference) !== referenceFile)
    targets.push({
      kind: 'review',
      id: review.id,
      cutId,
      frame,
      item: item ?? picture?.id,
      status: changed ? 'stale' : 'check',
      label: `${name} · ${display(review.text)}`,
      detail: changed ? '所评版本已变化，保留原审阅结论' : '关联批注，请复核；未改变处理状态',
    })
  }
  for (const record of episode.exports) {
    if (record.cutId !== cutId) continue
    const start = ((record.range?.start ?? 0) * cut.fps) / record.fps
    const end = start + (record.frames * cut.fps) / record.fps
    const span = spans.find((item) => item.start < end && endOf(item) > start)
    if (span)
      targets.push({
        kind: 'export',
        id: record.id,
        cutId,
        frame: Math.max(span.start, Math.floor(start)),
        status: 'check',
        label: display(record.name),
        detail: `「${name}」导出范围与此处重合；修改后需复核或重导，保留原文件`,
      })
  }
}

export function reworkReport(doc: ProjectDocument, episode: Episode, active: Cut, offering: Offering, root: ReworkRoot): ReworkReport {
  const at = dialogueLayout(active, episode)
  const selected = focus(episode, active, at, doc, root)
  const { chosen, lines } = selected
  const report: ReworkReport = { targets: [], cues: [], captions: [], replacements: [] }
  const { targets } = report
  storyTargets(episode, root, selected, targets)
  const cards = new Set<string>()
  if ('card' in root) cards.add(root.card)
  else if ('item' in root) {
    const source = selected.voice ? at.sounds.get(selected.voice)?.drawn.source : selected.clip?.source
    if (source?.nodeId) cards.add(source.nodeId)
  } else {
    for (const node of allCardsOf(doc.nodes, new Set(chosen.keys()))) {
      const card = lines.size && readImage(node)
      // A shot can have separate cards for each line. Include only the recordings actually linked to the selected line below.
      if (card && (card.recipe?.output === 'audio' || shownResult(card)?.kind === 'audio')) continue
      cards.add(node.id)
    }
  }
  const branch = cards.size && !('item' in root) ? mediaBranch(doc, cards, 'card' in root ? root.ref : undefined) : undefined
  if (branch) for (const id of branch.keys()) cards.add(id)
  // A shared reference is not an output of this shot. Do not pull every other scene that used it into this edit.
  if ('shot' in root || 'passage' in root) for (const shot of chosen.values()) for (const id of shot.imageIds) cards.add(id)
  const stale = cardTargets(doc, selected, cards, targets, branch)
  const uses = (source?: FilmSource) => !!(source?.nodeId && branch?.get(source.nodeId)?.has(source.asset))
  const cuts =
    'item' in root
      ? [active]
      : [active, ...episode.cuts.flatMap((stored) => (stored.id === active.id ? [] : followCut(doc, episode, stored, offering)))]
  for (const cut of cuts) {
    const here = cut === active && selected.verified
    const layout = cut === active ? at : dialogueLayout(cut, episode)
    const ids = new Set<string>()
    const spans: Item[] = []
    const pictureIds = new Set<string>()
    const cutId = cut.id
    const name = display(cut.name)
    const own = detached(cut)
    const positions = new Map(layout.playing.map((clip, i) => [clip.id, i]))
    const focused = (clip?: PlayedClip) => (clip?.shotId ? lines.get(clip.shotId) : undefined)
    const board = layout.board.filter((cue) => {
      const clip = clipAt(layout.playing, cue.start)
      const words = focused(clip)
      return !words || words.has(cue.text)
    })
    const primaryPicture = (clip: PlayedClip) =>
      'item' in root
        ? selected.clip?.id === clip.id
        : 'card' in root
          ? clip.source?.nodeId === root.card && uses(clip.source)
          : !!clip.shotId && chosen.has(clip.shotId)
    const pictures: PlayedClip[] = [...layout.clips.values(), ...(cut.overlays ?? [])]
    for (const clip of pictures) {
      const primary = primaryPicture(clip)
      if (!primary && !uses(clip.source)) continue
      const { id, shotId, source, start: frame } = clip
      if (primary) pictureIds.add(id)
      const pinned = !!(shotId && source && !clip.follows)
      const locked = !!(cut.locked.includes('picture') || clip.protected || clip.template || pinned)
      const status = locked
        ? 'locked'
        : !source || (source.nodeId && stale.has(versionKey(source.nodeId, source.asset)))
          ? 'stale'
          : clip.excluded || !primary
            ? 'check'
            : 'linked'
      const detail = locked
        ? pinned
          ? '手动固定的版本，不联动替换'
          : '画面已锁定或受保护'
        : clip.excluded
          ? '片段已排除'
          : !primary
            ? '用了关联素材的衍生版本；只核对，不联动替换'
            : !source
              ? '缺少画面'
              : status === 'stale'
                ? '该版本的生成依据已变化'
                : clip.follows
                  ? '跟随分镜版本'
                  : '独立引用此版本'
      targets.push({
        kind: 'clip',
        id,
        cutId,
        frame,
        item: id,
        shot: shotId,
        ...sourceKeys(source),
        label: `${name} · ${display(clip.name)}`,
        status,
        detail,
      })
      if (selected.voice || selected.caption) continue
      ids.add(id)
      if (clip.excluded) continue
      const index = positions.get(id)
      if (focused(clip)) {
        for (const cue of board) if (intersects(cue, clip)) spans.push(cue)
      } else {
        spans.push(clip)
        const next = index === undefined ? undefined : layout.playing[index + 1]
        if (next && !['cut', 'fade', 'match'].includes(next.transition))
          spans.push({ start: next.start, frames: Math.min(next.transitionFrames, next.frames, clip.frames) })
      }
      if (
        !here ||
        !primary ||
        locked ||
        index === undefined ||
        own.has(id) ||
        (layout.playing[index - 1]?.protected && clip.transition !== 'cut')
      )
        continue
      const options = replacementOptions(doc, cut, clip, layout.playing[index + 1])
      if (options.length) report.replacements.push({ id, frame, options })
    }
    const relevant = (clip: PlayedClip | undefined, span: Item, text?: string) => {
      if (!clip || !pictureIds.has(clip.id)) return false
      const words = focused(clip)
      if (!words || (text && words.has(text))) return true
      return (
        !wordsIn(chosen.get(clip.shotId!)!.sound).includes(text ?? '') &&
        board.some((cue) => intersects(cue, span) && intersects(clip, cue))
      )
    }
    const title = selected.caption && layout.captions.get(selected.caption)
    if (title && title.item.lane) {
      const { id, text } = title.item
      ids.add(id)
      if (title.played) spans.push(title.played)
      targets.push({
        kind: 'caption',
        id,
        cutId,
        frame: title.drawn.start,
        item: id,
        label: `${name} · ${display(text)}`,
        status: cut.locked.includes('captions') || title.item.template ? 'locked' : 'check',
        detail: '独立标题，不作为分镜对白重做',
      })
    }
    const linked = new Map<string, string[]>()
    const candidates = new Set<string>()
    for (const { item, drawn, played, clip, sound, locked, cue, generated, linked: anchored } of layout.dialogue) {
      const { id, text } = item
      const direct = selected.caption ? id === selected.caption : selected.voice ? sound?.id === selected.voice : undefined
      if (!(direct ?? ((!lines.size && uses(sound?.source)) || relevant(clip, drawn, text)))) continue
      ids.add(id)
      if (played) spans.push(played)
      if (sound) {
        const words = linked.get(sound.id) ?? []
        words.push(text)
        linked.set(sound.id, words)
      }
      const status = locked ? 'locked' : !generated ? 'check' : 'linked'
      const detail = locked
        ? '轨道锁定或镜头受保护'
        : generated
          ? '分镜对白待校对；保留样式与位置'
          : !anchored
            ? '仅时间重合，需核对关联'
            : !cue
              ? '与分镜不同，保留改写或译文'
              : '已校对或独立编辑，不自动覆盖'
      targets.push({
        kind: 'caption',
        id,
        cutId,
        frame: drawn.start,
        item: id,
        shot: clip?.shotId,
        label: `${name} · ${display(text)}`,
        status,
        detail,
      })
      if (!here || !played || locked) continue
      if (!focused(clip) || focused(clip)!.has(text)) candidates.add(id)
      if (
        generated &&
        cue &&
        !sound &&
        !item.timings &&
        !item.positions &&
        !item.lead &&
        !item.trail &&
        (cue.start !== drawn.start || cue.frames !== drawn.frames)
      )
        report.captions.push({ id, text, frame: cue.start, frames: cue.frames, existing: true, reason: '仅重估分镜字幕时间，不改文字' })
    }
    for (const { item, drawn, played } of layout.sounds.values()) {
      const { id, track, transcript } = item
      const clip = voicePicture(layout, id)
      const direct = selected.voice || selected.caption ? selected.voice === id : undefined
      if (!(
        direct ??
        ((!lines.size && uses(drawn.source)) || linked.has(id) || (track === 'dialogue' && relevant(clip, drawn, transcript)))
      ))
        continue
      ids.add(id)
      if (played) spans.push(played)
      const shot = clip?.shotId && chosen.get(clip.shotId)
      const expected = linked.get(id) ?? (shot ? wordsIn(shot.sound) : [])
      const node = drawn.source?.nodeId
      if (node && !cards.has(node)) {
        cards.add(node)
        cardTargets(doc, selected, new Set([node]), targets)
      }
      const takes =
        !transcript && node && track === 'dialogue'
          ? readImage(doc.nodes[node])?.results.filter((take) => take.asset === drawn.source?.asset && take.made?.recipe.output === 'audio')
          : undefined
      const prompt = takes?.length === 1 ? takes[0]?.made?.recipe.prompt.trim() : undefined
      const recorded = transcript?.trim() || prompt
      const mismatch = !!(recorded && expected.length && !expected.includes(recorded) && expected.join('') !== recorded)
      const locked = cut.locked.includes(track) || item.template || clip?.protected
      const uncertain =
        !recorded || !played || !expected.length || !audible(cut, track) || (typeof item.start === 'number' && !linked.has(id))
      targets.push({
        kind: 'voice',
        id,
        cutId,
        frame: drawn.start,
        item: id,
        shot: clip?.shotId,
        ...sourceKeys(drawn.source),
        label: `${name} · ${display(drawn.source?.name ?? '') || '录音'}`,
        status: locked ? 'locked' : mismatch ? 'stale' : uncertain ? 'check' : 'linked',
        detail: locked
          ? '录音锁定，未改动'
          : mismatch
            ? '原录音文字与现有对白不符；保留录音，需重新配音或校对'
            : !played || !audible(cut, track)
              ? '录音未播放，保留文件'
              : uncertain
                ? '无法由文字验证录音，请试听'
                : prompt
                  ? '生成稿与对白一致，请试听确认'
                  : '录音转写与对白一致，未修改原声',
      })
    }
    if (here && (pictureIds.size || candidates.size)) {
      const covered = new Set(layout.dialogue.map(({ cue }) => cue?.id))
      const boardIds = new Set(
        board
          .filter((cue) => {
            const clip = clipAt(layout.playing, cue.start)
            return (
              clip &&
              pictureIds.has(clip.id) &&
              !covered.has(cue.id) &&
              !selected.voice &&
              !selected.caption &&
              !clip.protected &&
              !clip.template
            )
          })
          .map(({ id }) => id),
      )
      for (const cue of voiceCues(cut, episode)) {
        const missing = boardIds.has(cue.id) && !layout.captions.has(cue.id)
        if (!missing && !candidates.has(cue.id)) continue
        if (!cut.locked.includes('dialogue') && audible(cut, 'dialogue')) report.cues.push(cue)
        if (missing && !cut.locked.includes('captions'))
          report.captions.push({
            id: cue.id,
            text: cue.text,
            frame: cue.start,
            frames: cue.frames,
            reason: '按分镜补齐缺失字幕，时间待复核',
          })
      }
    }
    evidence(episode, cut, layout, spans, ids, targets)
  }
  if (
    'card' in root &&
    !chosen.size &&
    !targets.some((item) => item.kind === 'clip' || item.kind === 'voice') &&
    !cuts.some((cut) => cutSources(cut).some(({ nodeId }) => nodeId === root.card))
  )
    throw new KernelError('invalid', '此素材卡没有关联当前剧集的内容')
  return report
}
