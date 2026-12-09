/**
 * Where the first run's star map stands. It offers the ways to start until one of them can make a picture, then asks
 * for the gesture that makes one, naming the way that got ready first, and ends once a backend has made a picture
 * here. The ways are not exclusive: one getting ready later changes nothing, and losing every one, such as by
 * clearing the only key, goes back to choosing.
 */
import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { readImage, runnableModels } from '@picreation/kernel/shared/image'

export type Way = 'cloud' | 'local'

export type Stage = { at: 'choose' } | { at: 'gesture'; via: Way } | { at: 'done' }

/** What can make a picture now, on a platform and on this machine, and whether a backend has made one here. */
export interface Facts {
  cloud: boolean
  local: boolean
  made: boolean
}

export const CHOOSE: Stage = { at: 'choose' }

export function advance(stage: Stage, { cloud, local, made }: Facts): Stage {
  if (stage.at === 'done' || made) return { at: 'done' }
  if (stage.at === 'gesture' && (stage.via === 'cloud' ? cloud : local)) return stage
  // Both at once, the platform is the one named: it is ready on the key alone, without a download.
  if (cloud) return { at: 'gesture', via: 'cloud' }
  if (local) return { at: 'gesture', via: 'local' }
  return CHOOSE
}

/**
 * The models that can run now, on a platform or on this machine. A platform counts once its key was asked about, so
 * that the map does not count a key the platform is about to refuse; one that could not be asked counts, though the
 * map does not call it ready (`cloudVerdict`).
 */
export function runnableBy(info: BackendInfo, way: Way): BackendInfo['models'] {
  const cloud = new Set(info.backends.filter((b) => b.cloud).map((b) => b.id))
  const unasked = new Set(info.backends.filter((b) => b.cloud && !b.key).map((b) => b.id))
  return runnableModels(info).filter((m) => cloud.has(m.backend) === (way === 'cloud') && !unasked.has(m.backend))
}

/**
 * Where the platforms stand on the map: `ready` once one took its key; `unchecked` while none did and the keys asked
 * about could not be told of, as when the platform could not be reached, which lets the map go on without calling the
 * cloud ready; `none` while every key is missing, refused or not asked about yet.
 */
export function cloudVerdict(info: BackendInfo): 'ready' | 'unchecked' | 'none' {
  const models = runnableBy(info, 'cloud')
  if (models.length === 0) return 'none'
  const took = new Set(info.backends.filter((b) => b.key?.state === 'valid').map((b) => b.id))
  return models.some((m) => took.has(m.backend)) ? 'ready' : 'unchecked'
}

/** Whether a backend made a picture in `doc`: one brought in was made elsewhere, and is no first picture. */
const madeHere = (doc: ProjectDocument): boolean => Object.values(doc.nodes).some((n) => readImage(n)?.results.some((r) => r.made) ?? false)

export const factsOf = (info: BackendInfo, doc: ProjectDocument): Facts => ({
  cloud: cloudVerdict(info) !== 'none',
  local: runnableBy(info, 'local').length > 0,
  made: madeHere(doc),
})
