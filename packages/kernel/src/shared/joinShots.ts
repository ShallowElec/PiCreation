/** A shot of a storyboard joined to the one before it. */
import { namesOf } from './shotWords'
import type { StoryShot } from './story'

export type MergeCheck = { ok: true } | { ok: false; reason: string }

/** Whether two shots, one after the other, can be one: where each says something else about what a shot has once, they cannot. */
export function canMergeShots(first: StoryShot, next: StoryShot): MergeCheck {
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

/** `first` with what `next` says as well. No picture that either refers to is lost. */
export function mergeShots(first: StoryShot, next: StoryShot): StoryShot {
  const { held: _held, ...kept } = first
  const anchor = first.anchor ?? next.anchor
  const { held } = first.duration ? first : next
  return {
    ...kept,
    action: join(first.action, next.action),
    people: [...new Set([...namesOf(first.people), ...namesOf(next.people)])].join('、'),
    scene: join(first.scene, next.scene),
    sound: join(first.sound, next.sound),
    duration: choose(first.duration, next.duration),
    source: choose(first.source, next.source),
    references: join(...first.references.split('\n'), ...next.references.split('\n')),
    size: choose(first.size, next.size),
    camera: choose(first.camera, next.camera),
    imageIds: [...new Set([...first.imageIds, ...next.imageIds])],
    ...(anchor && { anchor }),
    ...(held && { held }),
  }
}
