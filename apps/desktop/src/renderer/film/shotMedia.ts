import { kindOf, readImage, shownResult, type ImageParams, type Result } from '@picreation/kernel/shared/image'
import { activeEpisode, type Entity, type EntityRevision, type Film, type Take } from '@picreation/kernel/shared/film'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import type { Cost } from '@picreation/plugin-api'
import type { StoryDraft, StoryShot } from '@picreation/kernel/shared/story'
import type { Store } from '../store'

export interface ShotCandidate {
  id: string
  node: string
  source: FilmSource
  cost?: Cost
  created: number
  current: boolean
}

export interface ShotNode {
  id: string
  image: ImageParams
  state: 'queued' | 'running' | 'failed' | 'completed' | 'idle'
}

const sourceOf = (result: Result, name: string): FilmSource => ({
  asset: result.asset,
  kind: kindOf(result),
  ...(result.duration === undefined ? {} : { duration: result.duration }),
  ...(result.poster === undefined ? {} : { poster: result.poster }),
  width: result.width,
  height: result.height,
  name,
})

/** Candidate media is read from real image nodes tagged by the stable storyboard shot id. */
export function shotCandidates(store: Store, shotId: string): ShotCandidate[] {
  return Object.entries(store.state.doc.nodes).flatMap(([node, record]) => {
    const image = readImage(record)
    if (!image || image.shotId !== shotId) return []
    return image.results.map((result) => ({
      id: `${node}:${result.asset}`,
      node,
      source: sourceOf(result, image.name),
      cost: result.made?.cost,
      created: result.made?.at ?? 0,
      current: shownResult(image)?.asset === result.asset,
    }))
  })
}

/** Linked cards are useful before they have a result: they are the only safe batch generation targets. */
export function shotNodes(store: Store, shotId: string): ShotNode[] {
  return Object.entries(store.state.doc.nodes).flatMap(([id, record]) => {
    const image = readImage(record)
    if (!image || image.shotId !== shotId) return []
    const run = store.state.runs.get(id)
    const state =
      run?.state === 'queued' || run?.state === 'running' || run?.state === 'failed'
        ? run.state
        : image.results.length
          ? 'completed'
          : 'idle'
    return [{ id, image, state }]
  })
}

export function selectedTake(film: Film, shotId: string): Take | undefined {
  const episode = activeEpisode(film)
  const selected = episode?.shots.find((shot) => shot.id === shotId)?.selected
  return selected ? episode?.takes.find((take) => take.id === selected) : undefined
}

export interface SelectedTakeImpact {
  cuts: string[]
  followingShots: string[]
}

const shotName = (shot: StoryShot) => (shot.number ? `镜头 ${shot.number}` : shot.action || '未命名镜头')

/** Lists only live canvas and edit references to the take that is about to be replaced. */
export function selectedTakeImpact(store: Store, film: Film, story: StoryDraft, shotId: string, take: Take): SelectedTakeImpact {
  const episode = activeEpisode(film)
  const sourceNodes = new Set(
    Object.entries(store.state.doc.nodes).flatMap(([id, node]) => {
      const image = readImage(node)
      return image?.results.some((result) => result.asset === take.source.asset) ? [id] : []
    }),
  )
  const currentSources = new Set(
    [...sourceNodes].filter((id) => {
      const image = readImage(store.state.doc.nodes[id])
      return image && shownResult(image)?.asset === take.source.asset
    }),
  )
  const usedBy = new Set<string>()
  for (const edge of Object.values(store.state.doc.edges)) if (currentSources.has(edge.from.node)) usedBy.add(edge.to.node)
  for (const [id, node] of Object.entries(store.state.doc.nodes)) {
    const image = readImage(node)
    if (
      image?.results.some((result) => result.made?.inputs.some((input) => input.asset === take.source.asset && sourceNodes.has(input.node)))
    )
      usedBy.add(id)
  }
  const index = story.shots.findIndex((shot) => shot.id === shotId)
  const followingShots = story.shots
    .filter((shot, shotIndex) => shotIndex > index && [...usedBy].some((id) => readImage(store.state.doc.nodes[id])?.shotId === shot.id))
    .map(shotName)
  return {
    cuts: episode.cuts.filter((cut) => cut.clips.some((clip) => clip.source?.asset === take.source.asset)).map((cut) => cut.name),
    followingShots,
  }
}

export interface ShotSetting {
  entity: Entity
  revision?: EntityRevision
  stale: boolean
  missingPicture: boolean
}

function appearsInShot(entity: Entity, shot: StoryShot): boolean {
  const text =
    entity.kind === 'character'
      ? shot.people
      : entity.kind === 'place'
        ? shot.scene
        : entity.kind === 'prop'
          ? `${shot.action}\n${shot.references}`
          : ''
  return Boolean(text && text.includes(entity.name))
}

/**
 * A visual setting is relevant only when this shot names it, or when the shot already keeps a frozen revision.
 * Voice settings deliberately do not create picture requirements.
 */
export function shotSettings(film: Film, shot: StoryShot): ShotSetting[] {
  const saved = activeEpisode(film).shots.find((item) => item.id === shot.id)
  return film.entities.flatMap((entity) => {
    const reference = saved?.references.find((item) => item.entityId === entity.id)
    if (!reference && !appearsInShot(entity, shot)) return []
    const revisionId = reference?.revisionId ?? entity.current
    const revision = entity.revisions.find((item) => item.id === revisionId)
    return [
      {
        entity,
        revision,
        stale: Boolean(reference && reference.revisionId !== entity.current),
        missingPicture: entity.kind !== 'voice' && !revision?.references.some((source) => source.kind === 'image'),
      },
    ]
  })
}

export function failedShotNodes(store: Store, shotId: string): string[] {
  return Object.entries(store.state.doc.nodes).flatMap(([id, node]) => {
    const image = readImage(node)
    const run = store.state.runs.get(id)
    return image?.recipe && image.shotId === shotId && run?.state === 'failed' && run.kind === 'generate' ? [id] : []
  })
}
