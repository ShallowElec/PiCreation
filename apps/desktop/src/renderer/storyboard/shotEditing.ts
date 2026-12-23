import type { StoryShot } from './draft'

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
  const { anchor: _anchor, held: _held, ...seen } = shot
  return {
    before: { ...shot, action: before },
    after: { ...seen, id, number: '', action: after, source: '', sound: '', duration: '' },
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
