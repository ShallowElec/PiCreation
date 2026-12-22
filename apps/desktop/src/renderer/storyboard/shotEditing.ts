import type { StoryShot } from './draft'
import { namesOf } from './plan'

export type SplitShot = { before: StoryShot; after: StoryShot }

/**
 * Keeps the original id on the first part so an existing canvas card still points to the same shot.
 * The new part carries visual context and references, while timing, sound and script anchoring stay on
 * the original until the editor deliberately assigns them.
 */
export function splitShot(shot: StoryShot, at: number, id: string): SplitShot | null {
  if (!Number.isSafeInteger(at) || at <= 0 || at >= shot.action.length || !id || id === shot.id) return null
  const before = shot.action.slice(0, at)
  const after = shot.action.slice(at)
  if (!before.trim() || !after.trim()) return null
  return {
    before: { ...shot, action: before },
    after: {
      ...shot,
      id,
      number: '',
      action: after,
      source: '',
      anchor: undefined,
      sound: '',
      duration: '',
    },
  }
}

export type MergeCheck = { ok: true } | { ok: false; reason: string }

/** Do not collapse two distinct generated cards or conflicting single-value shot settings. */
export function canMergeShots(first: StoryShot, next: StoryShot, firstLinked: boolean, nextLinked: boolean): MergeCheck {
  if (firstLinked && nextLinked) return { ok: false, reason: '两镜均已上画布，不能合并' }
  if (nextLinked) return { ok: false, reason: '下一镜已上画布，不能合并' }
  if (first.anchor && next.anchor && (first.anchor.start !== next.anchor.start || first.anchor.end !== next.anchor.end))
    return { ok: false, reason: '原文位置不同，不能合并' }
  for (const [label, left, right] of [
    ['景别', first.size ?? '', next.size ?? ''],
    ['运镜', first.camera ?? '', next.camera ?? ''],
    ['原文', first.source, next.source],
    ['时长', first.duration, next.duration],
  ] as const) {
    if (left.trim() && right.trim() && left !== right) return { ok: false, reason: `${label}不同，不能合并` }
  }
  return { ok: true }
}

/** One under the other, and once what is the same: a sound that goes on over both shots is one sound. */
const join = (...texts: string[]) => [...new Set(texts.map((text) => text.trim()).filter(Boolean))].join('\n')
const choose = (first: string | undefined, next: string | undefined): string => first || next || ''

/** The first shot remains stable. No canvas linkage or reference id is discarded. */
export function mergeShots(first: StoryShot, next: StoryShot): StoryShot {
  return {
    ...first,
    action: join(first.action, next.action),
    people: [...new Set([...namesOf(first.people), ...namesOf(next.people)])].join('、'),
    scene: join(first.scene, next.scene),
    sound: join(first.sound, next.sound),
    duration: choose(first.duration, next.duration),
    source: choose(first.source, next.source),
    anchor: first.anchor ?? next.anchor,
    references: join(...first.references.split('\n'), ...next.references.split('\n')),
    size: choose(first.size, next.size),
    camera: choose(first.camera, next.camera),
    imageIds: [...new Set([...first.imageIds, ...next.imageIds])],
  }
}

export function reorderShots(shots: readonly StoryShot[], from: number, to: number): StoryShot[] {
  if (
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(to) ||
    from < 0 ||
    to < 0 ||
    from >= shots.length ||
    to >= shots.length ||
    from === to
  )
    return [...shots]
  const result = [...shots]
  const [shot] = result.splice(from, 1)
  if (!shot) return [...shots]
  result.splice(to, 0, shot)
  return result
}
