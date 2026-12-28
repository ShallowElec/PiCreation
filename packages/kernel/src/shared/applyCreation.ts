import { equal } from '@picreation/core'
import { changedLock, lockText } from './editCut'
import type { Episode } from './film'
import { protectedChange } from './finish'
import { storedCut } from './followCut'
import { cutSchema, type Cut } from './timeline'

/** A trailer is an extract, never a replacement. A live edit must leave the same shots protected and tracks locked. */
export function checkCreation(episode: Episode, before: Cut, next: Cut) {
  if (!cutSchema.safeParse(next).success) throw new Error('创作结果包含无效的剪辑参数')
  if (next.id !== before.id) {
    if (episode.cuts.some(({ id }) => id === next.id)) throw new Error('版本已存在，请重新生成预告片')
    return
  }
  if (!equal(before.locked, next.locked)) throw new Error('不能改变锁定轨道')
  const name = protectedChange(before, next)
  if (name) throw new Error(`不能移动或修改受保护的镜头「${name}」`)
  const track = changedLock(before, next)
  if (track) throw new Error(lockText(track))
}

/** RPC clones the whole proposal. Restore the identity of unchanged clips so a joined shot keeps the version it follows. */
export function applyCreation(episode: Episode, before: Cut, next: Cut): Episode {
  checkCreation(episode, before, next)
  if (next.id !== before.id) return { ...episode, cuts: [...episode.cuts, storedCut(next)] }
  if (equal(before, next)) return episode
  const originals = new Map(before.clips.map((clip) => [clip.id, clip]))
  const clips = next.clips.map((clip) => {
    const original = originals.get(clip.id)
    return original && equal(original, clip) ? original : clip
  })
  const stored = storedCut({ ...next, clips })
  return { ...episode, cuts: episode.cuts.map((cut) => (cut.id === before.id ? stored : cut)) }
}
