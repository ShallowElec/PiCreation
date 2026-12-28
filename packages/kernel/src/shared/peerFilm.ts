import { equal } from '@picreation/core'
import { changedLock, lockText } from './editCut'
import { protectedChange } from './finish'
import type { LinkTag } from './productionFields'
import { unlinkTemplates } from './templates'
import { cutSchema, cutSources, type Cut, type FilmSource } from './timeline'

/** Neither a collaborator nor a standalone edit needs private instructions, voice selections or links to other episodes. */
export function sharedCut({ direction: _direction, memory: _memory, cast: _cast, ...cut }: Cut): Cut {
  return unlinkTemplates(cut)
}

function protectedIds(cut: Cut) {
  const ids: string[] = []
  for (const items of [cut.clips, cut.overlays]) {
    if (items) for (const clip of items) if (clip.protected) ids.push(clip.id)
  }
  return ids.sort()
}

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
  if (cut.direction !== undefined || cut.cast || cut.memory || cut.templateLinks) throw new Error('不能修改未共享的制作设置')
  // Reattach only the host's tags, on the same track and item. A deleted item leaves its receipt for the next sync.
  for (const track of ['clips', 'overlays', 'sounds', 'captions'] as const) {
    let tags: Map<string, LinkTag> | undefined
    for (const item of previous[track] ?? []) if (item.template) (tags ??= new Map()).set(item.id, item.template)
    for (const item of cut[track] ?? []) {
      if (item.template) throw new Error('不能添加跨集模板关联')
      const tag = tags?.get(item.id)
      if (tag) item.template = tag
    }
  }
  const shared = Map.groupBy(media, ({ asset }) => asset)
  for (const source of cutSources(cut))
    if (!shared.get(source.asset)?.some((offered) => equal(offered, source))) throw new Error('剪辑引用了未共享素材')
  if (!equal(cut.locked, previous.locked)) throw new Error('不能修改锁定轨')
  if (!equal(protectedIds(previous), protectedIds(cut)) || protectedChange(previous, cut)) throw new Error('不能修改受保护的片段')
  const locked = changedLock(previous, cut)
  if (locked) throw new Error(lockText(locked))
  if (previous.direction !== undefined) cut.direction = previous.direction
  if (previous.cast) cut.cast = previous.cast
  if (previous.memory) cut.memory = previous.memory
  if (previous.templateLinks) cut.templateLinks = previous.templateLinks
  return { ...cut, ...(previous.follows && { follows: true }) }
}
