import type { ProjectDocument } from '@picreation/core'
import { thumbUrl } from '@picreation/kernel/shared/api'
import type { Entity, OpenFilm } from '@picreation/kernel/shared/film'
import { cardTitle, readImage, shownResult } from '@picreation/kernel/shared/image'
import { kindOf, stillOf } from '@picreation/kernel/shared/media'
import { shotShows } from '@picreation/kernel/shared/shots'
import { describe } from '@picreation/kernel/shared/shotWords'
import type { ThumbWidth } from '@picreation/kernel/shared/thumbs'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { useState } from 'react'
import { shotSettings } from '../film/shotSettings'
import type { StoryShot } from './draft'
import type { startCast } from './shotMakes'

const THUMB_WIDTH: ThumbWidth = 512

interface ShotMedia {
  kind: 'linked' | 'linked-pending' | 'ref' | 'none'
  url: string | null
  nodeId?: string
  name?: string
}

export interface ShotRefStatus {
  validCount: number
  staleIds: string[]
  /** The settings whose pictures go along. */
  withNames: string[]
  /** Those of its settings that have no picture. */
  missing: Entity[]
  /** Those it has an older version of. */
  older: Entity[]
  needsAttention: boolean
  label: string
  /** Short enough for the wall and the shot's tags. The full request is available without starting a run. */
  warning: string
  detail?: string
  /** A source-only model can use a hand-picked picture without omitting any of this shot's settings. */
  omits: boolean
  /** Pictured settings whose notes can be revised on this shot. */
  editable: Entity[]
}

type Plan = ReturnType<typeof startCast>

/** Automatic setting pictures can fall back to words. A reference chosen by hand remains a required input. */
function notice(plan: Plan | undefined, film: OpenFilm | undefined) {
  if (!plan || !plan.known || plan.recipe.output !== 'image') return
  const { cast, accepts, runs, noRefs, shared, vary, conflict } = plan
  if (conflict) return { short: conflict, detail: `${conflict}。请换模型或移除手选参考图。`, edit: [] }
  const skipped = cast.filter((one) => one.lacks || (noRefs && (one.kind === 'character' || one.kind === 'style')))
  if (!skipped.length) return
  const reason = plan.source?.label ?? (noRefs ? '不支持参考图' : '参考图已满')
  const names = skipped
    .map(({ name, sent, pictures }) => (sent.length ? `${name}（${pictures.length - sent.length} 张）` : name))
    .join('、')
  const partial = skipped.flatMap(({ entityId, revisionId, sent, name }) => {
    if (!sent.length) return []
    const entity = film?.entities.find(({ id }) => id === entityId)
    const revision = entity?.revisions.find(({ id }) => id === revisionId)
    return revision?.references.flatMap((r) => (r.kind === 'image' && !sent.includes(r.asset) ? [`${name}：${r.name}`] : [])) ?? []
  })
  const blank = skipped.filter((one) => !describe(one)).map(({ name }) => name)
  const style = cast.filter((one) => one.kind === 'style' && describe(one)).map(({ name }) => name)
  const short = !accepts.prompt
    ? '不接收文字'
    : blank.length
      ? `请补写${blank.join('、')}的说明`
      : partial.length
        ? `${names}不上传`
        : `${names}改用文字`
  const seed = shared ? `沿用「${shared}」的种子：${runs.seed}。` : vary ? '再来一张会换用随机种子。' : `本镜种子：${runs.seed ?? '随机'}。`
  const detail = [
    `${reason}，${names}的${partial.length ? '其余' : ''}设定图不会上传。`,
    ...partial,
    !accepts.prompt
      ? '这个模型也不接收提示词，请换模型。'
      : [
          blank.length && `${blank.join('、')}还没有说明，可补写外观。`,
          style.length ? `沿用画风「${style.join('、')}」的说明。` : '要统一画风，可在「设定」里为各镜选同一风格并填写说明。',
          accepts.seed && seed,
          '只靠文字不能保证外观一致。',
          `提示词：${runs.prompt || '（空）'}`,
          accepts.negative && runs.negative && `反向提示词：${runs.negative}`,
        ]
          .filter(Boolean)
          .join('\n'),
  ].join('\n')
  return { short: `${reason}，${short}`, detail, edit: plan.own || !accepts.prompt ? [] : skipped }
}

/** Catch stale pictures and report what the selected model can actually take, not just what the shot is bound to. */
export function shotRefStatus(shot: StoryShot, validIds: ReadonlySet<string>, film?: OpenFilm, plan?: Plan): ShotRefStatus {
  const cast = plan?.cast
  const staleIds = shot.imageIds.filter((id) => !validIds.has(id))
  const validCount = shot.imageIds.length - staleIds.length
  const settings = film ? shotSettings(film, shot) : []
  const visualSettings = settings.filter((setting) => setting.entity.kind !== 'voice')
  const names = cast
    ? cast.filter((one) => one.sent.length)
    : visualSettings.flatMap(({ entity, missingPicture }) => (missingPicture || entity.kind === 'world' ? [] : [entity]))
  const withNames = names.map(({ name }) => name)
  const advice = notice(plan, film)
  const detail = advice?.detail ?? plan?.source?.label
  const missing = visualSettings.filter((setting) => setting.missingPicture).map((setting) => setting.entity)
  const older = visualSettings.filter((setting) => setting.stale).map((setting) => setting.entity)
  const wantsRef = Boolean(shot.references.trim() || shot.people.trim() || shot.scene.trim())
  const labels = [
    ...(staleIds.length > 0 ? ['参考图已失效'] : []),
    ...(missing.length > 0 ? [`${missing.map(({ name }) => name).join('、')}缺图`] : []),
    ...(older.length > 0 ? [`${older.map(({ name }) => name).join('、')}旧版`] : []),
    ...(visualSettings.length === 0 && validCount === 0 && !staleIds.length && wantsRef ? ['缺参考图'] : []),
  ]
  return {
    validCount,
    staleIds,
    withNames,
    missing,
    older,
    needsAttention: labels.length > 0,
    label: labels.join('，'),
    warning: [advice?.short ?? plan?.source?.label, ...labels].filter(Boolean).join('，'),
    omits: !!advice,
    ...(detail && { detail }),
    editable: visualSettings.flatMap(({ entity, stale, missingPicture }) =>
      !stale && !missingPicture && advice?.edit.some(({ entityId }) => entityId === entity.id) ? [entity] : [],
    ),
  }
}

/** What stands for `source` when small; null for a video without a poster. */
export function stillUrl({ kind, asset, poster }: FilmSource): string | null {
  const still = kind === 'image' ? asset : poster
  return still === undefined ? null : thumbUrl(still, THUMB_WIDTH)
}

/**
 * Resolves the real thumbnail and canvas link state for a shot without making up media it does not have.
 * Priority: what the shot shows > valid reference picture preview > ungenerated linked card > empty.
 */
export function resolveShotMedia(doc: ProjectDocument, shot: StoryShot, linkedNodeId: string | undefined): ShotMedia {
  const shows = shotShows(doc, shot.id)
  const url = shows && stillUrl(shows.source)
  if (url) return { kind: 'linked', url, nodeId: shows.card, name: shows.source.name }
  for (const id of shot.imageIds) {
    const picture = readImage(doc.nodes[id])
    const shown = picture && shownResult(picture)
    const still = shown && kindOf(shown) === 'image' ? stillOf(shown) : null
    if (picture && still) {
      return { kind: 'ref', url: thumbUrl(still, THUMB_WIDTH), nodeId: linkedNodeId ?? id, name: cardTitle(doc, picture) }
    }
  }
  const linkedPicture = linkedNodeId ? readImage(doc.nodes[linkedNodeId]) : null
  if (linkedNodeId && linkedPicture) {
    return { kind: 'linked-pending', url: null, nodeId: linkedNodeId, name: cardTitle(doc, linkedPicture) }
  }
  return { kind: 'none', url: null }
}

/**
 * Finds the exact character range of `shot.source` inside `script`.
 * Prefers `shot.anchor` only when that exact slice still matches `shot.source`; otherwise searches for the whole
 * `shot.source` text (closest to the original anchor). Returns null whenever the source was edited or removed.
 */
export function findSourceRange(script: string, shot: Pick<StoryShot, 'source' | 'anchor'>): { start: number; end: number } | null {
  const source = shot.source
  if (!source) return null
  if (shot.anchor && shot.anchor.start >= 0 && shot.anchor.end > shot.anchor.start && shot.anchor.end <= script.length) {
    if (script.slice(shot.anchor.start, shot.anchor.end) === source) return shot.anchor
  }
  let best = -1
  let bestDist = Infinity
  const prefer = shot.anchor?.start ?? 0
  let from = 0
  while (from <= script.length) {
    const idx = script.indexOf(source, from)
    if (idx === -1) break
    const dist = Math.abs(idx - prefer)
    if (dist < bestDist) {
      best = idx
      bestDist = dist
    }
    from = idx + 1
  }
  return best >= 0 ? { start: best, end: best + source.length } : null
}

/** Whether a shot's source quote was modified or deleted from the current script (including empty script). */
export const isSourceChanged = (script: string, shot: Pick<StoryShot, 'source' | 'anchor'>): boolean =>
  Boolean(shot.source) && findSourceRange(script, shot) === null

/** Keyed thumbnail image that falls back cleanly to a quiet empty label when a thumbnail fails to load. */
export function ShotThumbImage({ src, alt, fallback }: { src: string; alt: string; fallback: string }) {
  const [broken, setBroken] = useState(false)
  if (broken) return <span className="story-thumb-empty">{fallback}</span>
  return (
    <img
      className="story-thumb-img"
      src={src}
      alt={alt}
      draggable={false}
      loading="lazy"
      decoding="async"
      onError={() => setBroken(true)}
    />
  )
}
