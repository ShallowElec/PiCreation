import { createHash } from 'node:crypto'
import type { Session } from '../session'
import { peerDocument, type PeerItem } from '../shared/calls/collaboration'
import { IMAGE, readImage } from '../shared/image'
import { STORY, storySchema } from '../shared/story'
import { readWords } from '../shared/text'

export const hash = (value: string) => createHash('sha256').update(value).digest('hex')

/** Construct the view field by field. In particular, no project paths, recipes or plugin state travel here. */
export function snapshot(session: Session, project: string) {
  const items: PeerItem[] = []
  const { nodes } = session.bus.document
  const story = nodes[STORY]
  if (!story || story.type === STORY) {
    const plan = story ? storySchema.parse(story.params) : { title: '', script: '', shots: [] }
    items.push({ key: STORY, kind: 'script', name: (plan.title || '剧本').slice(0, 256), value: plan.script })
    for (const [index, shot] of plan.shots.entries()) {
      items.push({ key: 'shot:' + shot.id, kind: 'shot', name: (shot.number || '镜头 ' + (index + 1)).slice(0, 256), value: shot.action })
    }
  }
  let number = 0
  for (const node of Object.values(nodes)) {
    const words = readWords(node)
    if (!words && node.type !== IMAGE) continue
    const name = (words?.name || readImage(node)?.name || '卡片 ' + ++number).slice(0, 256)
    if (words) items.push({ key: 'text:' + node.id, kind: 'text', name, value: words.text })
    items.push({ key: 'position:' + node.id, kind: 'position', name, value: node.position.x + ',' + node.position.y })
  }
  return peerDocument.parse({
    project,
    document: session.documentId,
    rev: session.bus.rev,
    name: session.project.name.slice(0, 256),
    items,
  })
}

export const editType = (kind: PeerItem['kind']) => (kind === 'position' ? 'node.move' : kind === 'shot' ? 'shot.set' : 'text.set')

function changeFor(session: Session, item: PeerItem, value: string) {
  const id = item.key.slice(item.key.indexOf(':') + 1)
  if (item.kind === 'position') {
    const pair = value.split(',')
    if (pair.length !== 2 || pair.some((v) => !v.trim() || !Number.isFinite(Number(v)) || Math.abs(Number(v)) > 1e7))
      throw new Error('坐标无效')
    return { command: 'node.move', args: { moves: [{ id, position: { x: Number(pair[0]), y: Number(pair[1]) } }] } }
  }
  if (item.kind === 'text') return { command: 'node.setParams', args: { id, params: { text: value } } }
  const story = session.bus.document.nodes[STORY]
  const plan = story ? storySchema.parse(story.params) : { title: '', script: '', shots: [] }
  if (item.kind === 'script') plan.script = value
  else {
    const shot = plan.shots.find((s) => s.id === id)
    if (!shot) throw new Error('镜头已删除')
    shot.action = value
  }
  return { command: 'story.save', args: plan }
}

/** The caller reselects the item from this revision's local projection immediately before dispatch. */
export async function writeItem(session: Session, peer: string, item: PeerItem, value: string) {
  const change = changeFor(session, item, value)
  const result = session.execute(
    { ...change, documentId: session.documentId, baseRev: session.bus.rev },
    {
      id: 'peer-' + hash(peer),
      createdAt: Date.now(),
      expiresAt: null,
      kind: 'device',
      name: '协作成员',
      scopes: ['view', 'edit'],
    },
  )
  if (!result.ok) throw new Error(result.message)
  await session.written(result.rev)
}
