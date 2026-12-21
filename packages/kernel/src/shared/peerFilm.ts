import { equal } from '@picreation/core'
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
  for (const source of [...cut.clips.flatMap((clip) => (clip.source ? [clip.source] : [])), ...cut.sounds.map((sound) => sound.source)])
    if (!allowed.has(sourceKey(source))) throw new Error('剪辑引用了未共享素材')
  if (!equal(cut.locked, previous.locked)) throw new Error('不能修改锁定轨')
  if (previous.locked.includes('picture') && !equal(cut.clips, previous.clips)) throw new Error('画面轨已锁定')
  if (previous.locked.includes('captions') && !equal(cut.captions, previous.captions)) throw new Error('字幕轨已锁定')
  for (const track of ['dialogue', 'ambience', 'effects', 'music'] as const)
    if (
      previous.locked.includes(track) &&
      !equal(
        cut.sounds.filter((sound) => sound.track === track),
        previous.sounds.filter((sound) => sound.track === track),
      )
    )
      throw new Error('声音轨已锁定')
  return cut
}
