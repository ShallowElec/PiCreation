import { kindOf, readImage, shownResult, type ImageParams, type Result } from '@picreation/kernel/shared/image'
import { type Film, type Take } from '@picreation/kernel/shared/film'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import type { Cost } from '@picreation/plugin-api'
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
  const episode = film.episodes.find((item) => item.id === film.activeEpisode)
  const selected = episode?.shots.find((shot) => shot.id === shotId)?.selected
  return selected ? episode?.takes.find((take) => take.id === selected) : undefined
}

export function failedShotNodes(store: Store, shotId?: string): string[] {
  return Object.entries(store.state.doc.nodes).flatMap(([id, node]) => {
    const image = readImage(node)
    return image && (!shotId || image.shotId === shotId) && store.state.runs.get(id)?.state === 'failed' ? [id] : []
  })
}
