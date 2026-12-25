import { equal } from '@picreation/core'
import { changedLock, lockText } from './editCut'
import { cutSchema, type Cut, type FilmSource } from './timeline'

/** The cut a peer made of `previous`, both as they are seen. It may name only a media source that the host placed in its signed projection. */
export function peerCut(value: string, id: string, media: readonly FilmSource[], previous: Cut): Cut {
  let raw: unknown
  try {
    raw = JSON.parse(value)
  } catch {
    throw new Error('剪辑内容无效')
  }
  const { follows: _, ...cut } = cutSchema.parse(raw)
  if (cut.id !== id) throw new Error('剪辑标识不匹配')
  const shared = Map.groupBy(media, ({ asset }) => asset)
  for (const { source } of [...cut.clips, ...cut.sounds])
    if (source && !shared.get(source.asset)?.some((offered) => equal(offered, source))) throw new Error('剪辑引用了未共享素材')
  if (!equal(cut.locked, previous.locked)) throw new Error('不能修改锁定轨')
  const locked = changedLock(previous, cut)
  if (locked) throw new Error(lockText(locked))
  return { ...cut, ...(previous.follows && { follows: true }) }
}
