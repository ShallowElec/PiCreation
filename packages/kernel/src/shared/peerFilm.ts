import { equal } from '@picreation/core'
import { changedLock } from './editCut'
import { cutSchema, type Cut, type FilmSource } from './timeline'

const sourceKey = (source: FilmSource) => JSON.stringify(source)

/** A peer may name only a media source that the host placed in its signed projection. */
export function peerCut(value: string, id: string, media: readonly FilmSource[], previous: Cut): Cut {
  let raw: unknown
  try {
    raw = JSON.parse(value)
  } catch {
    throw new Error('剪辑内容无效')
  }
  const cut = cutSchema.parse(raw)
  if (cut.id !== id) throw new Error('剪辑标识不匹配')
  const allowed = new Set(media.map(sourceKey))
  for (const { source } of [...cut.clips, ...cut.sounds])
    if (source && !allowed.has(sourceKey(source))) throw new Error('剪辑引用了未共享素材')
  if (!equal(cut.locked, previous.locked)) throw new Error('不能修改锁定轨')
  const locked = changedLock(previous, cut)
  if (locked) throw new Error(locked === 'picture' ? '画面轨已锁定' : locked === 'captions' ? '字幕轨已锁定' : '声音轨已锁定')
  return cut
}
