import { createHash } from 'node:crypto'
import type { Session } from '../session'
import { peerDocument, type PeerItem } from '../shared/calls/collaboration'
import { activeEpisode, activeCut, filmSchema, replaceEpisode } from '../shared/film'
import { FILM } from '../shared/nodeTypes'
import { peerCut } from '../shared/peerFilm'
import { IMAGE, kindOf, readImage, shownResult } from '../shared/image'
import { STORY, storySchema } from '../shared/story'
import type { FilmSource } from '../shared/timeline'
import { readWords } from '../shared/text'

export const hash = (value: string) => createHash('sha256').update(value).digest('hex')

const unique = (sources: readonly FilmSource[]) => [...new Map(sources.map((source) => [JSON.stringify(source), source])).values()]
const sourceOf = (node: ReturnType<typeof readImage>): FilmSource | undefined => {
  if (!node) return
  const shown = shownResult(node)
  if (!shown) return
  return {
    asset: shown.asset,
    kind: kindOf(shown),
    name: node.name,
    width: shown.width,
    height: shown.height,
    ...(shown.duration ? { duration: shown.duration } : {}),
    ...('poster' in shown && shown.poster ? { poster: shown.poster } : {}),
  }
}
/** Media addresses only. The transfer channel resolves and verifies the content locally. */
export function peerMedia(session: Session): FilmSource[] {
  const film = filmSchema.safeParse(session.bus.document.nodes[FILM]?.params)
  const episode = film.success ? activeEpisode(film.data) : undefined
  const fromFilm = episode
    ? [
        ...episode.takes.map((take) => take.source),
        ...episode.cuts.flatMap((cut) => [
          ...cut.clips.flatMap((clip) => (clip.source ? [clip.source] : [])),
          ...cut.sounds.map((sound) => sound.source),
        ]),
        ...episode.exports.flatMap((item) => [item.video, ...item.stills]),
      ]
    : []
  return unique([
    ...fromFilm,
    ...Object.values(session.bus.document.nodes).flatMap((node) => {
      const source = sourceOf(readImage(node))
      return source ? [source] : []
    }),
  ])
}

/** Construct the view field by field. In particular, no project paths, recipes or plugin state travel here. */
export function snapshot(session: Session, project: string) {
  const items: PeerItem[] = []
  const { nodes } = session.bus.document
  const film = filmSchema.safeParse(nodes[FILM]?.params)
  const episode = film.success ? activeEpisode(film.data) : undefined
  const story = nodes[STORY]
  if (!story || story.type === STORY) {
    const plan = story ? storySchema.parse(story.params) : { title: '', script: '', shots: [] }
    items.push({ key: STORY, kind: 'script', name: (plan.title || '剧本').slice(0, 256), value: plan.script })
    for (const [index, shot] of plan.shots.entries()) {
      items.push({ key: 'shot:' + shot.id, kind: 'shot', name: (shot.number || '镜头 ' + (index + 1)).slice(0, 256), value: shot.action })
    }
  }
  if (episode)
    items.push({
      key: 'cut:' + activeCut(episode).id,
      kind: 'cut',
      name: activeCut(episode).name.slice(0, 256),
      value: JSON.stringify(activeCut(episode)),
    })
  let number = 0
  for (const node of Object.values(nodes)) {
    const words = readWords(node)
    if (!words && node.type !== IMAGE) continue
    const name = (words?.name || readImage(node)?.name || '卡片 ' + ++number).slice(0, 256)
    if (words) items.push({ key: 'text:' + node.id, kind: 'text', name, value: words.text })
    items.push({ key: 'position:' + node.id, kind: 'position', name, value: node.position.x + ',' + node.position.y })
  }
  const layout = Object.values(nodes).flatMap((node) => {
    const image = readImage(node)
    const words = readWords(node)
    if (!image && !words) return []
    const preview = sourceOf(image)
    return [
      {
        id: node.id,
        kind: image ? ('image' as const) : ('text' as const),
        x: node.position.x,
        y: node.position.y,
        ...(preview ? { preview } : {}),
      },
    ]
  })
  const edges = Object.values(session.bus.document.edges).map((edge) => ({
    from: edge.from.node,
    to: edge.to.node,
    fromPort: edge.from.port,
    toPort: edge.to.port,
  }))
  return peerDocument.parse({
    project,
    document: session.documentId,
    rev: session.bus.rev,
    name: session.project.name.slice(0, 256),
    items,
    media: peerMedia(session),
    ...(episode ? { episode: episode.name } : {}),
    layout,
    edges,
  })
}

export const editType = (kind: PeerItem['kind']) =>
  kind === 'position' ? 'node.move' : kind === 'shot' ? 'shot.set' : kind === 'cut' ? 'cut.set' : 'text.set'

function changeFor(session: Session, item: PeerItem, value: string) {
  const id = item.key.slice(item.key.indexOf(':') + 1)
  if (item.kind === 'position') {
    const pair = value.split(',')
    if (pair.length !== 2 || pair.some((v) => !v.trim() || !Number.isFinite(Number(v)) || Math.abs(Number(v)) > 1e7))
      throw new Error('坐标无效')
    return { command: 'node.move', args: { moves: [{ id, position: { x: Number(pair[0]), y: Number(pair[1]) } }] } }
  }
  if (item.kind === 'text') return { command: 'node.setParams', args: { id, params: { text: value } } }
  if (item.kind === 'cut') {
    const film = filmSchema.parse(session.bus.document.nodes[FILM]?.params)
    const episode = activeEpisode(film)
    const current = episode.cuts.find((cut) => cut.id === id)
    if (!current) throw new Error('剪辑已删除')
    const cut = peerCut(value, id, peerMedia(session), current)
    return {
      command: 'film.save',
      args: { film: replaceEpisode(film, { ...episode, cuts: episode.cuts.map((item) => (item.id === id ? cut : item)) }) },
    }
  }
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
