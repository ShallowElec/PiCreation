import { changedLock, lockText } from './editCut'
import { protectedChange } from './finish'
import { mediaKindOf, PICTURE_ID } from './mediaId'
import { laidOut, shortBy, sourceSchema, trimsOf, type Cut, type FilmClip, type FilmSource, type SoundClip } from './timeline'

/** Replace every reference in this cut, including excluded pictures and silent tracks. A restored original needs no edit. */
export function relinkCut(cut: Cut, asset: string, source: FilmSource): Cut {
  if (
    !sourceSchema.safeParse(source).success ||
    (mediaKindOf(source.asset) !== source.kind && !(source.kind === 'audio' && source.asset.endsWith('.mp4'))) ||
    (source.poster !== undefined && !PICTURE_ID.test(source.poster))
  )
    throw new Error('替换素材格式无效')

  let found = false
  const replace = <T extends FilmClip | SoundClip>(item: T): T => {
    if (item.source?.asset !== asset) return item
    found = true
    if (item.source.kind !== source.kind) throw new Error('请使用同类型的素材重连')
    if (source.asset === asset) return item
    // A shot can already end in a held frame. Relinking must not add more or move its in-point.
    if (source.kind !== 'image' && source.duration !== undefined && item.frames > 0) {
      const previous = { ...item, inFrame: item.inFrame ?? 0 }
      const short = shortBy({ ...previous, source }, cut.fps)
      if (short && (short === item.frames || short > shortBy(previous, cut.fps)))
        throw new Error('替换素材时长不足，请选择能覆盖原剪辑范围的素材')
    }
    if ('shotId' in item && item.shotId !== undefined) {
      const trims = trimsOf(item, cut.fps)
      const next = { ...item, source, ...(trims && { trims }) }
      if ('follows' in next) delete next.follows
      return next
    }
    return { ...item, source }
  }
  const next: Cut = {
    ...cut,
    clips: cut.clips.map(replace),
    ...(cut.overlays && { overlays: cut.overlays.map(replace) }),
    sounds: cut.sounds.map(replace),
  }
  if (!found) throw new Error('当前剪辑未引用这份素材')
  if (source.asset === asset) return cut
  delete next.follows
  const locked = changedLock(cut, next)
  if (locked) {
    const name = locked === 'picture' && protectedChange(cut, next)
    throw new Error(name ? `镜头「${name}」已保护，请先解除保护` : lockText(locked))
  }
  // A detached original can extend beyond its picture (an L-cut). Its window is implicit in the edit.
  if (source.kind === 'video' && source.duration !== undefined && cut.sounds.some((sound) => !sound.source)) {
    const after = laidOut(next).sounds
    for (const { item, drawn } of laidOut(cut).sounds.values()) {
      if (!item.source && drawn.source?.asset === asset && (after.get(item.id)?.drawn.frames ?? 0) < drawn.frames)
        throw new Error('替换视频时长不足，无法保留分离的原声')
    }
  }
  return next
}
