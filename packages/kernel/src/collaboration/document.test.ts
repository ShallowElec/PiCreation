import { expect, it } from 'vitest'
import type { Session } from '../session'
import { emptyFilm } from '../shared/film'
import { FILM } from '../shared/nodeTypes'
import { peerMedia, snapshot } from './document'

const asset = `${'a'.repeat(64)}.png`
const session = () => {
  const film = emptyFilm()
  film.episodes[0]!.cuts[0]!.clips = [
    {
      id: 'clip',
      name: '海面',
      source: { asset, kind: 'image', name: '海面' },
      inFrame: 0,
      frames: 24,
      speed: 1,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    },
  ]
  return {
    documentId: '11111111-1111-4111-8111-111111111111',
    project: { name: '潮汐来信' },
    bus: { rev: 3, document: { nodes: { [FILM]: { id: FILM, type: FILM, position: { x: 0, y: 0 }, params: film } }, edges: {} } },
  } as unknown as Session
}

it('projects only named media, the active cut and the episode name without project paths', () => {
  const value = snapshot(session(), '22222222-2222-4222-8222-222222222222')
  expect(value).toMatchObject({ episode: '第 1 集', media: [{ asset, kind: 'image', name: '海面' }] })
  expect(value.items).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'cut:cut-1', kind: 'cut' })]))
  expect(JSON.stringify(value)).not.toContain('recipe')
  expect(peerMedia(session())).toEqual([{ asset, kind: 'image', name: '海面' }])
})
