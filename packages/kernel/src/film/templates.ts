import { createHash } from 'node:crypto'
import { equal } from '@picreation/core'
import { checkCreation } from '../shared/applyCreation'
import { followCut } from '../shared/followCut'
import { textStyle } from '../shared/motion'
import type { ProductionResult } from '../shared/production'
import type { LinkTag, TemplateLink } from '../shared/productionFields'
import { KernelError } from '../shared/rpc'
import { unlinkTemplates, type TemplatesOp } from '../shared/templates'
import { endOf, filmLength, laidOut, pictureLength, playedCut, settled, type Cut, type PlayedCut, type SoundClip } from '../shared/timeline'
import type { ProductionInput } from './productionInput'

type Input = Pick<ProductionInput, 'cut' | 'episode' | 'film' | 'doc' | 'offering' | 'newId' | 'signal' | 'resolve'>
type Receipt = Omit<TemplateLink, 'stamp'>
type Tagged = { template?: LinkTag }
type Timed = { start: number; frames: number }
const labels = { intro: '片头', outro: '片尾', titles: '标题与字幕', sound: '声音', subtitles: '字幕样式', cast: '角色音色' }
const conflict = (message: string): never => {
  throw new KernelError('conflict', message)
}
const layers = (cut: Cut) => [cut.clips, cut.overlays ?? [], cut.sounds, cut.captions] as const
const duration = (cut: Cut, part: LinkTag['part']) =>
  cut.clips.reduce((sum, clip) => sum + (!clip.excluded && clip.template?.part === part ? clip.frames : 0), 0)
const overlaps = (a: Timed, b: Timed) => a.start < endOf(b) && b.start < endOf(a)

// A stored cut can come back with its fields in schema order instead of insertion order.
function hash(data: unknown) {
  const json = JSON.stringify(data, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  )
  return createHash('sha256').update(json).digest('base64url')
}

/** Compare only what the template owns. Growing an intro is not a local change to a subsequent title or outro. */
function stamp(cut: Cut, link: Receipt) {
  if (link.part === 'cast') {
    const speakers = new Set(link.items)
    return hash(cut.cast?.filter((role) => speakers.has(role.speaker)) ?? [])
  }
  if (link.part === 'subtitles') return hash([cut.captionStyle, cut.captionSize, cut.captionHeight])
  const origin = link.part === 'outro' ? pictureLength(cut) - duration(cut, 'outro') : (link.offset ?? 0)
  const laid = laidOut(cut)
  return hash([
    cut.fps,
    ...layers(cut).map((track) =>
      track.flatMap((item) => {
        if (item.template?.id !== link.id) return []
        const at = laid.clips.get(item.id)?.start ?? laid.sounds.get(item.id)?.start ?? laid.captions.get(item.id)?.start
        const entry = 'start' in item && typeof item.start === 'number' ? { ...item, start: item.start - origin } : item
        return [[entry, at === undefined ? null : at - origin]]
      }),
    ),
  ])
}

function cast(source: Cut, target: Cut, previous?: TemplateLink): Cut {
  if (!source.cast?.length) throw new KernelError('invalid', '请先在来源剪辑中设置角色音色')
  const managed = new Set(previous?.items)
  const next = new Map(source.cast.map((role) => [role.speaker, role]))
  const keep =
    target.cast?.filter((role) => {
      if (managed.has(role.speaker)) return false
      const replacement = next.get(role.speaker)
      if (replacement && !equal(role, replacement)) conflict('目标剪辑已有不同的同名角色音色，请先处理冲突')
      return !replacement
    }) ?? []
  if (keep.length + next.size > 256) throw new KernelError('invalid', '目标剪辑最多可设置 256 个角色音色')
  return { ...target, cast: [...keep, ...next.values()] }
}

function subtitles(source: Cut, target: Cut, items: string[], previous?: TemplateLink): Cut {
  const cue = items.length ? source.captions.find((entry) => !entry.lane && entry.id === items[0]) : undefined
  if (items.length && !cue) conflict('找不到来源字幕，请重新选择样式样本')
  const style = textStyle(source, cue ?? {})
  if (
    !previous &&
    (target.captionStyle || target.captionSize !== undefined || target.captionHeight !== undefined) &&
    !equal(textStyle(target, {}), style)
  )
    conflict('目标剪辑已有不同的字幕样式，请先处理冲突')
  return { ...target, captionStyle: style }
}

/** Only the requested edge and the layers wholly inside it travel. A long music bed is not an intro. */
function selection(source: PlayedCut, part: LinkTag['part'], ids: string[], notices: Set<string>) {
  const selected = new Set(ids)
  const edge = part === 'intro' || part === 'outro'
  const clips = edge ? source.clips.filter((item) => selected.has(item.id)) : []
  const first = part === 'outro' ? source.clips.length - clips.length : 0
  if (edge && (!clips.length || clips.some((clip, i) => clip !== source.clips[first + i])))
    throw new KernelError('invalid', '片头或片尾须选择从开头或结尾连续的主画面')
  const span = { start: clips[0]?.start ?? 0, frames: pictureLength({ clips }) }
  const include = (item: Timed & { id: string }) => {
    if (!edge) return selected.has(item.id)
    if (item.start >= span.start && endOf(item) <= endOf(span)) return true
    if (overlaps(item, span)) notices.add('跨出片头或片尾的图层、声音或文字未复制；可单独同步')
    return false
  }
  const overlays = part === 'sound' ? [] : (source.overlays ?? []).filter(include)
  const captions = part === 'sound' ? [] : source.captions.filter(include)
  const sounds = part === 'titles' ? [] : source.sounds.filter(include)
  if (!ids.length || ids.length !== (edge ? clips.length : overlays.length + captions.length + sounds.length))
    throw new KernelError('invalid', '请重新选择与模板类型相符的有效片段')
  if (clips.some((clip) => !clip.source)) throw new KernelError('invalid', '请先为模板中的空镜头指定素材')
  if (edge && source.adjustments?.some((layer) => !layer.disabled && overlaps(layer, span)))
    notices.add('模板不复制剪辑级调整图层；片段自己的效果会保留')
  for (const track of [clips, overlays, captions, sounds]) {
    if (track.some((item) => item.template)) conflict('来源包含已链接的模板片段，请回到原始剪辑或先解除链接')
  }
  return { span, clips, overlays, captions, sounds }
}
type Selection = ReturnType<typeof selection>

/** A receipt is not permission to throw away local additions anchored on a linked picture or sound. */
function withoutCopy(cut: Cut, link: TemplateLink): Cut {
  const keep = (item: Tagged) => item.template?.id !== link.id
  const gone = new Set<string>()
  const groups = new Set<string>()
  for (const track of layers(cut))
    for (const item of track) {
      if (keep(item)) continue
      gone.add(item.id)
      if (item.group) groups.add(item.group)
    }
  for (const track of layers(cut))
    for (const item of track) {
      if (!keep(item)) continue
      if (
        (item.group && groups.has(item.group)) ||
        ('soundId' in item && item.soundId && gone.has(item.soundId)) ||
        ('start' in item && typeof item.start !== 'number' && gone.has(item.start[0]))
      )
        conflict('目标剪辑的其他片段已关联到模板，请先解除关联')
    }
  const body = {
    ...cut,
    clips: cut.clips.filter(keep),
    sounds: cut.sounds.filter(keep),
    captions: cut.captions.filter(keep),
    ...(cut.overlays && { overlays: cut.overlays.filter(keep) }),
  }
  if (link.part === 'intro' || link.part === 'outro') {
    const area = { start: link.part === 'intro' ? 0 : pictureLength(body), frames: duration(cut, link.part) }
    const played = playedCut(cut)
    for (const track of [played.sounds, played.captions, cut.overlays ?? []]) {
      if (track.some((item) => keep(item) && overlaps(item, area))) conflict('模板范围内新增了本地片段，请先移开或解除模板链接')
    }
    if (cut.chapters?.some((item) => overlaps(item, area)) || cut.adjustments?.some((item) => overlaps(item, area)))
      conflict('模板范围内已有本地章节、标记或调整图层，请先移开或解除模板链接')
  }
  return body
}

function shiftBody(cut: Cut, delta: number): Cut {
  if (!delta) return cut
  const shift = <T extends { start: SoundClip['start'] }>(item: T): T =>
    typeof item.start === 'number' ? { ...item, start: item.start + delta } : item
  return {
    ...cut,
    sounds: cut.sounds.map(shift),
    captions: cut.captions.map(shift),
    ...(cut.chapters && { chapters: cut.chapters.map(shift) }),
    ...(cut.templateLinks && {
      templateLinks: cut.templateLinks.map((link) => (link.offset === undefined ? link : { ...link, offset: link.offset + delta })),
    }),
    ...(cut.overlays && { overlays: cut.overlays.map(shift) }),
    ...(cut.adjustments && { adjustments: cut.adjustments.map(shift) }),
  }
}

function insert(source: Cut, cut: Cut, picked: Selection, tag: LinkTag, previous?: TemplateLink) {
  const { part } = tag
  if (cut.fps !== source.fps) throw new KernelError('invalid', '请先统一来源与目标剪辑的帧率')
  const rest = previous ? withoutCopy(cut, previous) : cut
  const body = part === 'intro' ? shiftBody(rest, picked.span.frames - duration(cut, 'intro')) : rest
  const at = part === 'intro' ? 0 : part === 'outro' ? pictureLength(body) : (previous?.offset ?? duration(body, 'intro'))
  const delta = at - picked.span.start

  // Stable per-source IDs keep review anchors on update and avoid duplicating an item in two templates.
  const copyId = (id: string) => `template-${hash([tag.source, source.id, id])}`
  const copy = <T extends { id: string; group?: string }>(item: T) => ({
    ...item,
    id: copyId(item.id),
    template: tag,
    ...(item.group && { group: `group-${hash([tag.id, item.group])}` }),
  })
  const clips = picked.clips.map(({ start: _, shotId: _shot, follows: _follow, trims: _trims, from: _from, protected: _pin, ...item }) =>
    copy(item),
  )
  const overlays = picked.overlays.map(({ protected: _pin, ...item }) => ({ ...copy(item), start: item.start + delta }))
  const sounds = picked.sounds.map((item) => ({ ...copy(item), start: item.start + delta }))
  const voiceIds = new Set(picked.sounds.map((item) => item.id))
  const captions = picked.captions.map(({ soundId, ...item }) => ({
    ...copy(item),
    start: item.start + delta,
    style: textStyle(source, item),
    ...(soundId && voiceIds.has(soundId) && { soundId: copyId(soundId) }),
  }))
  const pictures = part === 'intro' ? [...clips, ...body.clips] : [...body.clips, ...clips]
  // Lay out the existing sync anchors after the insert, before checking their lanes against the incoming layers.
  const playing = playedCut(part === 'intro' ? { ...body, clips: pictures } : body)
  if (part === 'outro' && filmLength(playing) > at) conflict('片尾有超出主画面的声音或图层，请先整理尾段')
  const copies = new Set([...clips, ...overlays, ...sounds, ...captions].map((item) => item.id))
  for (const track of layers(body)) if (track.some((item) => copies.has(item.id))) conflict('目标剪辑已包含这个来源片段，不能重复应用')
  if (
    overlays.some((item) => playing.overlays?.some((other) => other.lane === item.lane && overlaps(item, other))) ||
    captions.some((item) => playing.captions.some((other) => other.lane === item.lane && overlaps(item, other))) ||
    sounds.some((item) => playing.sounds.some((other) => other.track === item.track && other.lane === item.lane && overlaps(item, other)))
  )
    conflict('模板与目标剪辑同一轨道的片段重叠，请先调整位置或轨道')
  return settled({
    ...body,
    clips: pictures,
    ...(overlays.length && { overlays: [...(body.overlays ?? []), ...overlays] }),
    sounds: [...body.sounds, ...sounds],
    captions: [...body.captions, ...captions],
  })
}

export async function templates(input: Input, op: TemplatesOp): Promise<ProductionResult> {
  const { episode: source, cut, film, signal } = input
  const { part, action } = op
  const notices = new Set<string>()
  const otherCuts: NonNullable<ProductionResult['otherCuts']> = []
  const targets = new Set<string>()
  const checked = new Set<string>()
  const selections = new Map<string, Selection>()
  let playing: PlayedCut | undefined
  for (const { episodeId, cutId } of op.targets) {
    signal.throwIfAborted()
    if (episodeId === source.id || targets.has(episodeId)) throw new KernelError('invalid', '请选择来源以外的剧集，每集只能指定一个剪辑')
    targets.add(episodeId)
    const episode = film.episodes.find((item) => item.id === episodeId)
    const stored = episode?.cuts.find((item) => item.id === cutId)
    if (!episode || !stored) throw new KernelError('conflict', '目标剧集或剪辑已不存在，请重新选择')
    const before = followCut(input.doc, episode, stored, input.offering)
    const links = before.templateLinks ?? []
    const existing = links.filter((link) => link.part === part)
    const previous = existing[0]
    if (
      existing.length > 1 ||
      layers(before).some((track) => track.some(({ template }) => template?.part === part && template.id !== previous?.id))
    )
      conflict('目标剪辑的模板记录不一致，请先检查目标剪辑')
    if (action === 'apply' && previous) conflict('目标剪辑已链接同类模板，请更新或先解除链接')
    if (action !== 'apply' && (!previous || previous.source !== source.id || previous.sourceCut !== cut.id))
      conflict('目标剪辑未链接这个来源，请检查剧集和剪辑版本')
    let next: Cut
    if (action === 'unlink') next = unlinkTemplates(before, previous!.id)
    else {
      if (previous && stamp(before, previous) !== previous.stamp) conflict('目标模板已被本地修改或删除，不能覆盖；可解除链接保留本地修改')
      const items = part === 'cast' ? (cut.cast ?? []).map(({ speaker }) => speaker) : (op.items ?? previous?.items ?? [])
      const link: Receipt = { id: previous?.id ?? input.newId(), source: source.id, sourceCut: cut.id, part, items }
      if (part === 'titles' || part === 'sound') link.offset = previous?.offset ?? duration(before, 'intro')
      if (part === 'cast' || part === 'subtitles') {
        if (cut.templateLinks?.some((entry) => entry.part === part)) conflict('请从原始模板剪辑同步设置，不能转发已链接的模板')
        next = part === 'cast' ? cast(cut, before, previous) : subtitles(cut, before, items, previous)
      } else {
        const key = JSON.stringify(items)
        let picked = selections.get(key)
        if (!picked) {
          picked = selection((playing ??= playedCut(cut)), part, items, notices)
          for (const track of [picked.clips, picked.overlays, picked.sounds])
            for (const { source } of track) {
              if (!source || checked.has(source.asset)) continue
              signal.throwIfAborted()
              if (!(await input.resolve(source.asset))) throw new KernelError('not-found', '来源模板缺少素材文件，请先重新链接')
              checked.add(source.asset)
            }
          selections.set(key, picked)
        }
        next = insert(cut, before, picked, { id: link.id, source: link.source, part }, previous)
      }
      const receipt = { ...link, stamp: stamp(next, link) }
      if (previous && equal(previous, receipt)) continue
      const kept = next.templateLinks ?? []
      next = { ...next, templateLinks: previous ? kept.map((item) => (item.id === previous.id ? receipt : item)) : [...kept, receipt] }
    }
    checkCreation(episode, before, next)
    otherCuts.push({ episodeId, cut: next })
  }
  signal.throwIfAborted()
  const verb = action === 'apply' ? '应用' : action === 'update' ? '更新' : '解除链接并保留'
  const summary = `${verb}${labels[part]}：${otherCuts.length} 集有变化，来源剪辑保持独立`
  return { ...(otherCuts.length && { otherCuts }), notices: [summary, ...notices], points: [] }
}
