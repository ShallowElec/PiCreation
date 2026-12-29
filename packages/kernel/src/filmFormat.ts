/** Format 12's film records. Experimental editors stored subsets of these under the same numbers as official formats 7–10. */
import type { z } from 'zod'
import { referencedAssets } from './assetUsage'
import { filmId, filmPlace, filmRecords, FIRST_CUT, visualRisk } from './shared/film'
import { unedited } from './shared/followCut'
import { IMAGE, recipeSchema } from './shared/image'
import { mediaKindOf } from './shared/mediaId'
import type { Caption, CutRecord, FilmSource, StoredClip } from './shared/timeline'

type Json = Record<string, unknown>
type Lose = (what: string) => void
type Kind = 'cut' | 'preference' | 'review' | 'export'
type Record12 = { [K in Kind]: { id: string; type: K; params: z.infer<(typeof filmRecords)[K]> } }[Kind]
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const isKind = (value: unknown): value is Kind => value === 'cut' || value === 'preference' || value === 'review' || value === 'export'

/** Check, but never round-trip through a schema: even trimming a title would change the original. */
function checked(id: string, node: unknown): node is Record12 {
  const type = isObject(node) && node['type']
  const place = id.includes('/') ? filmPlace(id) : null
  if (!isKind(type) && !isKind(place?.type)) return false
  if (
    !isKind(type) ||
    !isObject(node) ||
    node['id'] !== id ||
    place?.type !== type ||
    (node['version'] !== undefined && node['version'] !== 1) ||
    !filmRecords[type].safeParse(node['params']).success
  )
    throw new Error('无法确认项目中的剪辑数据，已保留原文件。请用保存它的版本检查剪辑或恢复备份')
  return true
}

const cutFields = [
  'overlays',
  'chapters',
  'cast',
  'direction',
  'memory',
  'templateLinks',
  'adjustments',
  'effectPresets',
  'captionStyle',
] as const
const itemFields = [
  'transform',
  'keyframes',
  'grade',
  'effects',
  'blend',
  'spatial',
  'template',
  'retime',
  'master',
  'protected',
  'group',
  'lane',
  'style',
  'animation',
  'timings',
  'positions',
] as const

type Controls = Partial<StoredClip & Omit<Caption, 'start'>>
const newTransition = ({ transition }: Controls) => transition && transition !== 'cut' && transition !== 'fade' && transition !== 'dissolve'
const newerItem = (item: Controls) => newTransition(item) || itemFields.some((key) => key in item)

function newerRecord(record: Record12): boolean {
  const { type, params } = record
  switch (type) {
    case 'cut':
      return (
        cutFields.some((key) => key in params) ||
        params.clips.some(newerItem) ||
        params.sounds.some(newerItem) ||
        params.captions.some(newerItem)
      )
    case 'review':
      return params.finding !== undefined
    case 'export':
      return params.range !== undefined || params.quality !== undefined || !!params.warnings?.some(({ code }) => visualRisk(code))
    case 'preference':
      return true
  }
}

function speechRecipe(value: unknown, version: unknown): boolean {
  if (!isObject(value) || value['speech'] === undefined) return false
  const recipe = recipeSchema.safeParse(value)
  if (version !== 12 || !recipe.success || recipe.data.output !== 'audio' || recipe.data.creation?.studio)
    throw new Error('项目格式与配音数据不符，已保留原文件。请检查配音卡或恢复备份')
  return true
}

/** A format number alone cannot distinguish the two writers. One unreadable record rules out converting the entire file. */
export function editingChanges(file: Json) {
  const document = file['document']
  if (!isObject(document) || !isObject(document['nodes'])) throw new Error('项目文件已损坏，无法读取')
  const records: Record12[] = []
  const beforeFilm = typeof file['version'] === 'number' && file['version'] < 6
  let speech = false
  for (const [id, node] of Object.entries(document['nodes'])) {
    if (checked(id, node) && (beforeFilm || newerRecord(node))) records.push(node)
    if (!isObject(node) || node['type'] !== IMAGE || !isObject(node['params'])) continue
    const { recipe, results } = node['params']
    if (speechRecipe(recipe, file['version'])) speech = true
    if (Array.isArray(results)) {
      for (const result of results)
        if (isObject(result) && isObject(result['made']) && speechRecipe(result['made']['recipe'], file['version'])) speech = true
    }
  }
  return { document, records, speech }
}

function itemLoss(item: Controls, lose: Lose) {
  const { group, transform, keyframes, protected: pin, grade, master, effects, blend, retime, template, spatial } = item
  if (group !== undefined) lose('个片段的编组')
  if (transform) lose('个片段的画面变换')
  if (keyframes?.length) lose('个片段的关键帧')
  if (keyframes?.some((key) => key.ease || key.curves)) lose('个片段的关键帧缓动')
  if (pin) lose('个片段的保护')
  if (grade) lose('个片段的调色')
  if (master) lose('个片段的声音处理')
  if (effects) for (const effect of effects) lose(effect.mask ? '个带遮罩的画面效果' : '个画面效果')
  if (blend && blend !== 'normal') lose('个片段的混合模式')
  if (retime?.reverse) lose('个片段的倒放')
  if (retime?.freeze) lose('个片段的定格')
  if (retime?.curve) lose('条变速曲线')
  if (retime?.phase) lose('个片段的亚帧偏移')
  if (retime?.preservePitch === false) lose('个片段的变调设置')
  if (template) lose('个片段的模板标记')
  if (spatial && (spatial.pan || spatial.distance || spatial.keys?.length)) lose('个片段的空间声像')
}

/** Titles become subtitles. Their links, text, starts and durations, like those of every sound, stay in the cut. */
function trackTo11<T extends Controls>(items: T[], lose: Lose): T[] {
  if (!items.some(newerItem)) return items
  return items.map((item) => {
    if (!newerItem(item)) return item
    itemLoss(item, lose)
    if (item.lane) lose('text' in item ? '个标题的独立轨道（文字保留为字幕）' : '段声音的独立轨道')
    if (item.style) lose('个字幕样式')
    if (item.animation) lose(item.lane ? '个标题动画' : '个字幕动画')
    if (item.timings?.length) lose('段文字的逐词时间')
    if (item.positions?.length) lose('段文字的位置关键帧')
    const kept = { ...item }
    for (const field of itemFields) delete kept[field]
    if (newTransition(item)) {
      lose(item.transition === 'push' || item.transition === 'pull' ? '个推拉转场' : '个转场（改为硬切）')
      kept.transition = 'cut'
      kept.transitionFrames = 0
    }
    return kept
  })
}

function cutTo11(id: string, cut: CutRecord, lose: Lose, sources: Map<string, FilmSource>) {
  for (const layer of cut.overlays ?? []) {
    lose('个叠加画面片段')
    if (layer.transition !== 'cut') lose('个叠加画面转场')
    itemLoss(layer, lose)
    sources.set(layer.source.asset, layer.source)
  }
  if (cut.captionStyle) lose('套默认字幕样式')
  if (cut.direction) lose('份导演意图')
  for (const _ of cut.cast ?? []) lose('个角色的配音设置')
  for (const _ of cut.memory ?? []) lose('条创作记忆')
  for (const part of cut.chapters ?? []) lose(part.kind === 'marker' ? '个标记' : '个章节')
  for (const _ of cut.templateLinks ?? []) lose('条跨集模板关联')
  for (const _ of cut.adjustments ?? []) lose('个调整图层')
  for (const _ of cut.effectPresets ?? []) lose('个效果预设')
  const kept = {
    ...cut,
    clips: trackTo11(cut.clips, lose),
    sounds: trackTo11(cut.sounds, lose),
    captions: trackTo11(cut.captions, lose),
  }
  for (const field of cutFields) delete kept[field]
  // Losing the only edit must not replace this sequence with the storyboard when it next changes.
  if (filmPlace(id)?.item === FIRST_CUT && unedited({ id: FIRST_CUT, ...kept }) && !unedited({ id: FIRST_CUT, ...cut })) kept.edited = true
  return kept
}

/** A layer or a review can be a file's last reference. Keep those originals in the older editor's media bin. */
function keepSources(nodes: Json, sources: Map<string, FilmSource>) {
  if (!sources.size) return
  const used = referencedAssets([nodes])
  for (const [asset, source] of sources) {
    if (used.has(asset)) continue
    const base = filmId('material', asset)
    let id = base
    for (let n = 2; id in nodes; n++) id = `${base}-${n}`
    nodes[id] = {
      id,
      type: 'material',
      position: { x: 0, y: 0 },
      params: { source, tags: [], collection: '', origin: '剪辑回退', created: 0 },
    }
  }
}

/** Only film fields added after 11 are removed. In particular, media frame rates are part of the official format since 8. */
export function filmTo11({ document, records }: ReturnType<typeof editingChanges>, lose: Lose): Json {
  if (!records.length) return document
  const nodes = { ...(document['nodes'] as Json) }
  const sources = new Map<string, FilmSource>()
  for (const node of records) {
    const { id, type, params } = node
    switch (type) {
      case 'preference':
        lose('条创作偏好')
        delete nodes[id]
        break
      case 'review': {
        const { finding, ...kept } = params
        for (const asset of [finding?.itemFile, finding?.referenceFile]) {
          if (!asset || sources.has(asset)) continue
          const kind = mediaKindOf(asset)
          if (kind) sources.set(asset, { asset, kind, name: '批注参考素材' })
        }
        lose('条批注的检查信息')
        nodes[id] = { ...node, params: kept }
        break
      }
      case 'export': {
        const { range, quality, ...kept } = params
        if (range || quality) lose('条导出记录的范围或画质设置')
        if (kept.warnings)
          kept.warnings = kept.warnings.filter(({ code }) => {
            if (!visualRisk(code)) return true
            lose('条导出画面检查提示')
            return false
          })
        nodes[id] = { ...node, params: kept }
        break
      }
      case 'cut':
        nodes[id] = { ...node, params: cutTo11(id, params, lose, sources) }
    }
  }
  keepSources(nodes, sources)
  return { ...document, nodes }
}
