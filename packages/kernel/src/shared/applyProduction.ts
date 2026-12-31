import { equal, type ProjectDocument } from '@picreation/core'
import { applyCreation, checkCreation } from './applyCreation'
import { newMaterials, replaceEpisode, type Episode, type Film } from './film'
import { addFindings } from './filmReview'
import { followCut } from './followCut'
import type { Offering } from './image'
import type { ProductionResult } from './production'
import { storySchema } from './story'
import { withKnownClips } from './takes'
import { type Cut } from './timeline'

/** One accepted plan is one film edit, even if it updates several episodes or creates several versions. */
export function applyProduction<F extends Film>(
  film: F,
  episode: Episode,
  cut: Cut,
  result: ProductionResult,
  doc: ProjectDocument,
  offering: Offering,
  newId: () => string,
  now: number,
): F {
  const stale = () => new Error('目标剪辑已更改，请重新制作')
  if (result.cut && result.cut.id !== cut.id) throw stale()
  let next = result.cut ? applyCreation(episode, cut, result.cut) : episode
  if (result.story && !equal(result.story, episode.story)) {
    const parsed = storySchema.safeParse(result.story)
    if (!parsed.success) throw new Error('制作结果包含无效的分镜')
    const { title, script, shots } = episode.story
    if (
      (title && result.story.title !== title) ||
      result.story.script !== script ||
      shots.some((shot, i) => !equal(shot, result.story!.shots[i]))
    )
      throw new Error('拆片只能追加分镜，不能替换已有剧本或镜头')
    next = { ...next, story: result.story }
    for (const before of episode.cuts) {
      if (!before.locked.length && !before.clips.some((clip) => clip.protected) && !before.overlays?.some((clip) => clip.protected))
        continue
      const after = next.cuts.find((candidate) => candidate.id === before.id)!
      checkCreation(episode, followCut(doc, episode, before, offering), followCut(doc, next, after, offering))
    }
  }
  for (const version of result.versions ?? []) {
    if (version.id === cut.id) throw new Error('新版本不能覆盖当前剪辑')
    next = applyCreation(next, cut, version)
  }
  if (result.resolved?.length) {
    const ids = new Set(result.resolved)
    next = {
      ...next,
      reviews: next.reviews.map((review) =>
        review.cutId === cut.id && review.status === 'open' && !review.finding?.ignored && ids.has(review.id)
          ? { ...review, status: 'changed' }
          : review,
      ),
    }
  }
  if (result.findings?.length) next = addFindings(next, result.seen ?? result.cut ?? cut, result.findings, newId, now)
  let edited = next === episode ? film : replaceEpisode(film, next)
  if (result.otherCuts?.length) {
    const seen = new Set([JSON.stringify([episode.id, cut.id])])
    for (const { episodeId, cut: replacement } of result.otherCuts) {
      const key = JSON.stringify([episodeId, replacement.id])
      const target = edited.episodes.find((e) => e.id === episodeId)
      const stored = target?.cuts.find((c) => c.id === replacement.id)
      if (seen.has(key) || !target || !stored) throw stale()
      seen.add(key)
      const played = followCut(doc, target, stored, offering)
      const read = result.workedOn?.others?.find((other) => other.episodeId === episodeId && other.cut.id === stored.id)
      const original = read ? withKnownClips(read.cut, played.clips) : played
      edited = replaceEpisode(edited, applyCreation(target, original, replacement))
    }
  }
  if (result.materials?.length) {
    const added = newMaterials(
      film.materials,
      result.materials.map((source) => ({ id: newId(), source, tags: [], collection: '制作', origin: '', created: now })),
    )
    if (added.length) edited = { ...edited, materials: [...edited.materials, ...added] }
  }
  return edited
}
