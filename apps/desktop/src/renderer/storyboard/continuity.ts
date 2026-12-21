import type { StoryShot } from './draft'

export interface ContinuityItem {
  label: '方向' | '视线' | '动作'
  before: string
  after: string
}

const splitPeople = (value: string) =>
  value
    .split(/[、，,／/\s]+/u)
    .map((name) => name.trim())
    .filter(Boolean)
const sharedPeople = (before: StoryShot, after: StoryShot) => {
  const people = new Set(splitPeople(before.people))
  return people.size > 0 && splitPeople(after.people).some((person) => people.has(person))
}
const direction = (action: string) => /(?:向|往|朝)\s*(左|右)(?:侧|方|边)?(?:移动|走|跑|转|靠|去|来|退)/u.exec(action)?.[1]
const gaze = (action: string) => /(?:看向|望向|凝视|注视)\s*(左|右)(?:侧|方|边)?/u.exec(action)?.[1]

/**
 * Returns only explicit details for a human side-by-side continuity check. It never judges a cut or changes a prompt.
 */
export function continuityItems(before: StoryShot, after: StoryShot): ContinuityItem[] {
  const items: ContinuityItem[] = []
  if (sharedPeople(before, after)) {
    const beforeDirection = direction(before.action)
    const afterDirection = direction(after.action)
    if (beforeDirection && afterDirection) items.push({ label: '方向', before: beforeDirection, after: afterDirection })
    const beforeGaze = gaze(before.action)
    const afterGaze = gaze(after.action)
    if (beforeGaze && afterGaze) items.push({ label: '视线', before: beforeGaze, after: afterGaze })
  }
  if (before.action.trim() && after.action.trim()) items.push({ label: '动作', before: before.action.trim(), after: after.action.trim() })
  return items
}
