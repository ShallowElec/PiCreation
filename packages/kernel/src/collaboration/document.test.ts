import { expect, it } from 'vitest'
import type { Session } from '../session'
import { emptyEpisode, filmEdit, filmPlace, readFilm } from '../shared/film'
import { emptyCut } from '../shared/timeline'
import { peerMedia, snapshot } from './document'

const media = (n: string, name: string) => ({ asset: `${n.repeat(64)}.png`, kind: 'image' as const, name })
/** An episode whose script and cut say which it is. */
const episode = (id: string, name: string, n: string) => {
  const clip = {
    id: 'clip',
    name,
    source: media(n, name),
    inFrame: 0,
    frames: 24,
    speed: 1,
    fit: 'cover' as const,
    transitionFrames: 0,
    volume: 1,
  }
  return {
    ...emptyEpisode(id, name),
    story: { title: name, script: name, shots: [] },
    cuts: [{ ...emptyCut('cut-1', name), clips: [{ ...clip, transition: 'cut' as const }] }],
  }
}
const session = () => {
  const { film } = readFilm({})
  const episodes = [episode('episode-1', '海面', 'a'), episode('two', '灯塔', 'b')]
  const records = filmEdit(film, { ...film, episodes }, {}, 1).put
  const nodes = Object.fromEntries(
    records.map(({ id, params }) => [id, { id, type: filmPlace(id)!.type, position: { x: 0, y: 0 }, params }]),
  )
  return {
    documentId: '11111111-1111-4111-8111-111111111111',
    project: { name: '潮汐来信' },
    bus: { rev: 3, document: { nodes, edges: {} } },
  } as unknown as Session
}

it.each([
  ['the first', { cuts: {} }, 'episode-1', '海面', 'a'],
  ['the one opened there', { episode: 'two', cuts: {} }, 'two', '灯塔', 'b'],
])('shows of a series the episode open at the owner’s page, %s, and only named media', (_, opened, id, name, n) => {
  const value = snapshot(session(), '22222222-2222-4222-8222-222222222222', opened)
  expect(value).toMatchObject({ episode: name, media: [media(n, name)] })
  expect(value.items.map((item) => [item.key, item.name])).toEqual([
    [`story:${id}`, name],
    [`cut:${id}/cut-1`, name],
  ])
  expect(JSON.stringify(value)).not.toContain('recipe')
  expect(peerMedia(session(), opened)).toEqual([media(n, name)])
})
