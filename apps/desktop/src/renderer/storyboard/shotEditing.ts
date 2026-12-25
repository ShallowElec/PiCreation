import type { StoryShot } from './draft'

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
