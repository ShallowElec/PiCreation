import type { NodeRecord } from '@picreation/core'
import { checkAsset, projectBundle, writeBundle } from '../bundle'
import { FORMAT } from '../formats'
import { cleanName } from '../shared/delivery'
import { filmId, readFilm } from '../shared/film'
import { sharedCut } from '../shared/peerFilm'
import { KernelError } from '../shared/rpc'
import { cutRecordSchema, cutSources, type Cut, type FilmClip, type FilmSource } from '../shared/timeline'
import { pathCutter } from '../withoutPaths'
import type { ResolveFilmAsset } from './render'

const label = pathCutter([])

function original({ nodeId: _card, poster: _poster, ...source }: FilmSource): FilmSource {
  source.name = label(source.name)
  return source
}

/** Keep the in-point and file seen now, not instructions to look them up on a storyboard the recipient won't have. */
function fixed({ shotId: _shot, follows: _follows, trims: _versions, from: _from, ...clip }: FilmClip) {
  clip.name = label(clip.name)
  if (clip.source) clip.source = original(clip.source)
  return clip
}

/** A fresh project containing just the live edit and its original files, including takes the editor can unmute or restore. */
export async function portableCut(
  input: Cut,
  version: string,
  resolve: ResolveFilmAsset,
  write: (chunk: Uint8Array) => Promise<void>,
): Promise<void> {
  const { id: cutId, board: _board, follows: _follows, ...cut } = sharedCut(input)
  const created = Date.now()
  const params = cutRecordSchema.parse({
    ...cut,
    name: label(cut.name),
    chapters: cut.chapters?.map((chapter) => ({ ...chapter, name: label(chapter.name) })),
    created,
    edited: true,
    clips: cut.clips.map(fixed),
    overlays: cut.overlays?.map(fixed),
    sounds: cut.sounds.map((sound) => (sound.source ? { ...sound, source: original(sound.source) } : sound)),
  })
  const episode = readFilm({}).film.episodes[0]!
  const id = filmId('cut', episode.id, cutId)
  const position = { x: 0, y: 0 }
  const nodes: Record<string, NodeRecord> = { [id]: { id, type: 'cut', position, params } }
  const assets = []
  for (const source of cutSources({ id: cutId, ...params })) {
    const material = filmId('material', source.asset)
    if (nodes[material]) continue
    const path = await resolve(source.asset)
    if (!path) throw new KernelError('refused', '找不到剪辑使用的原始素材，请重新链接后再交接')
    assets.push({ id: source.asset, path, bytes: await checkAsset(path, source.asset) })
    nodes[material] = {
      id: material,
      type: 'material',
      position,
      params: { source, tags: [], collection: '', origin: '剪辑交接', created },
    }
  }
  const name = cleanName(params.name)
  const project = Buffer.from(JSON.stringify({ version: FORMAT, app: version, name, document: { nodes, edges: {} } }))
  await writeBundle(projectBundle({ app: version, name, models: [], plugins: [] }, project, assets, null), write)
}
