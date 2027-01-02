import { createHash } from 'node:crypto'
import { equal, type ProjectDocument } from '@picreation/core'
import type { Session } from '../session'
import { peerDocument, peerItem, type PeerItem } from '../shared/calls/collaboration'
import {
  activeCut,
  activeEpisode,
  filmId,
  filmName,
  filmPlace,
  openFilm,
  readFilm,
  replaceEpisode,
  type Episode,
  type Opened,
} from '../shared/film'
import { followCut, storedCut } from '../shared/followCut'
import { peerCut, sharedCut } from '../shared/peerFilm'
import { cardTitle, IMAGE, NOTHING_OFFERED, readImage, shownResult, titleAt } from '../shared/image'
import { filmChange } from '../shared/reviews'
import { mediaOf } from '../shared/media'
import { cutSources, type Cut, type FilmSource, type StoredCut } from '../shared/timeline'
import { readWords } from '../shared/text'

export const hash = (value: string) => createHash('sha256').update(value).digest('hex')

const unique = (sources: readonly FilmSource[]) =>
  [...Map.groupBy(sources, ({ asset }) => asset).values()].flatMap((same) =>
    same.filter((source, i) => same.findIndex((other) => equal(other, source)) === i),
  )
const sourceOf = (doc: Pick<ProjectDocument, 'nodes'>, image: ReturnType<typeof readImage>): FilmSource | undefined => {
  const shown = image && shownResult(image)
  return shown ? mediaOf(cardTitle(doc, image), shown) : undefined
}
/** `cut` as a peer sees it. An edit is taken while this says what it was made of, so it follows from the document alone. */
const seen = (session: Session, episode: Episode, cut: StoredCut): Cut => followCut(session.bus.document, episode, cut, NOTHING_OFFERED)

/** Only a readable, projected timeline offers its sources. Episode exports and shown cards are separate offers. */
function projection(session: Session, opened: Opened) {
  const { nodes } = session.bus.document
  const { film, unreadable } = readFilm(nodes)
  const episode = activeEpisode(openFilm(film, opened))
  const cut = sharedCut(seen(session, episode, activeCut(episode)))
  // Tracking keys can put a single cut over the wire limit. Never offer a partial cut for editing.
  const value = JSON.stringify(cut)
  const visible = !unreadable.includes(filmId('cut', episode.id, cut.id)) && peerItem.shape.value.safeParse(value).success
  const media = unique([
    ...(visible ? cutSources(cut) : []),
    ...episode.exports.flatMap((item) => [item.video, ...item.stills]),
    ...Object.values(nodes).flatMap((node) => {
      const source = sourceOf(session.bus.document, readImage(node))
      return source ? [source] : []
    }),
  ])
  return { episode, unreadable, cut, value: visible ? value : '', media }
}

function tooLarge(name: string) {
  const notice = '（内容过大，协作只读）'
  return { name: name.slice(0, 256 - notice.length) + notice, value: '', closed: true }
}

const sharedText = (name: string, value: string) => (peerItem.shape.value.safeParse(value).success ? { name, value } : tooLarge(name))

/** Media addresses only. The transfer channel resolves and verifies the content locally. */
export function peerMedia(session: Session, opened: Opened): FilmSource[] {
  return projection(session, opened).media
}

/**
 * Construct the view field by field. In particular, no project paths, recipes or plugin state travel here. Of a series the
 * peer sees the episode and cut that are open here; the keys name the episode, so an edit never lands in another.
 */
export function snapshot(session: Session, project: string, opened: Opened) {
  const items: PeerItem[] = []
  const { nodes } = session.bus.document
  const { episode, unreadable, cut, value, media } = projection(session, opened)
  // Shown empty, what cannot be read would look as if it were there to be filled in.
  const closed = (id: string) => (unreadable.includes(id) ? { name: filmName(nodes, id).slice(0, 256), value: '', closed: true } : {})
  const { story } = episode
  items.push({
    key: 'story:' + episode.id,
    kind: 'script',
    ...sharedText((story.title || '剧本').slice(0, 256), story.script),
    ...closed(filmId('story', episode.id)),
  })
  for (const [index, shot] of story.shots.entries()) {
    const name = (shot.number || '镜头 ' + (index + 1)).slice(0, 256)
    items.push({ key: 'shot:' + episode.id + '/' + shot.id, kind: 'shot', ...sharedText(name, shot.action) })
  }
  // The first episode and cut of a film nobody has started are only there to be filled, and not worth a mention.
  const started = Object.keys(nodes).some((id) => {
    const type = filmPlace(id)?.type
    return type && type !== 'story' && type !== 'preference'
  })
  if (started || cut.clips.length || cut.overlays?.length || cut.sounds.length || cut.captions.length) {
    const name = cut.name.slice(0, 128)
    items.push({
      key: 'cut:' + episode.id + '/' + cut.id,
      kind: 'cut',
      ...(value ? { name, value } : tooLarge(`剪辑「${name}」`)),
      ...closed(filmId('cut', episode.id, cut.id)),
    })
  }
  let number = 0
  for (const node of Object.values(nodes)) {
    const words = readWords(node)
    if (!words && node.type !== IMAGE) continue
    const name = (words?.name || titleAt(session.bus.document, node.id) || '卡片 ' + ++number).slice(0, 256)
    if (words) items.push({ key: 'text:' + node.id, kind: 'text', ...sharedText(name, words.text) })
    items.push({ key: 'position:' + node.id, kind: 'position', name, value: node.position.x + ',' + node.position.y })
  }
  const layout = Object.values(nodes).flatMap((node) => {
    const image = readImage(node)
    const words = readWords(node)
    if (!image && !words) return []
    const preview = sourceOf(session.bus.document, image)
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
    media,
    ...(started ? { episode: episode.name } : {}),
    layout,
    edges,
  })
}

export const editType = (kind: PeerItem['kind']) =>
  kind === 'position' ? 'node.move' : kind === 'shot' ? 'shot.set' : kind === 'cut' ? 'cut.set' : 'text.set'

function changeFor(session: Session, item: PeerItem, value: string, opened: Opened) {
  const id = item.key.slice(item.key.indexOf(':') + 1)
  if (item.kind === 'position') {
    const pair = value.split(',')
    if (pair.length !== 2 || pair.some((v) => !v.trim() || !Number.isFinite(Number(v)) || Math.abs(Number(v)) > 1e7))
      throw new Error('坐标无效')
    return { command: 'node.move', args: { moves: [{ id, position: { x: Number(pair[0]), y: Number(pair[1]) } }] } }
  }
  if (item.kind === 'text') return { command: 'node.setParams', args: { id, params: { text: value } } }
  const { nodes } = session.bus.document
  const { film } = readFilm(nodes)
  const episode = film.episodes.find((candidate) => candidate.id === id.split('/')[0])
  if (!episode) throw new Error('剧集已删除')
  const edited = episodeWith(session, episode, item.kind, id.slice(episode.id.length + 1), value, opened)
  return { command: 'film.save', args: filmChange(session.bus.document, film, replaceEpisode(film, edited), NOTHING_OFFERED, Date.now()) }
}

function episodeWith(session: Session, episode: Episode, kind: PeerItem['kind'], id: string, value: string, opened: Opened): Episode {
  const { story, cuts } = episode
  if (kind === 'script') return { ...episode, story: { ...story, script: value } }
  if (kind === 'shot') {
    if (!story.shots.some((shot) => shot.id === id)) throw new Error('镜头已删除')
    return { ...episode, story: { ...story, shots: story.shots.map((shot) => (shot.id === id ? { ...shot, action: value } : shot)) } }
  }
  const current = cuts.find((cut) => cut.id === id)
  if (!current) throw new Error('剪辑已删除')
  const next = storedCut(peerCut(value, id, peerMedia(session, opened), seen(session, episode, current)))
  return { ...episode, cuts: cuts.map((cut) => (cut === current ? next : cut)) }
}

/** The caller reselects the item from this revision's local projection immediately before dispatch. */
export async function writeItem(session: Session, peer: string, item: PeerItem, value: string, opened: Opened) {
  if (item.closed) throw new Error(`无法读取${item.name}`)
  const change = changeFor(session, item, value, opened)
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
