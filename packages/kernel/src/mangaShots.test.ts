import { CommandBus } from '@picreation/core'
import { expect, it, vi } from 'vitest'
import { APP_NODE_TYPES } from './appManifest'
import { appCommands } from './commands'
import { NodeTypes } from './nodeTypes'
import { readFilm } from './shared/film'
import { defaultRecipe, IMAGE, NOTHING_OFFERED, type Result } from './shared/image'
import { mangaFrames, panelPixels, type MangaPage } from './shared/mangaShots'
import { linesOf } from './shared/shotLength'
import { shotShows } from './shared/shots'

const asset = (letter: string) => `${letter.repeat(64)}.png`
const image = { kind: 'image' as const, asset: asset('1'), width: 91, height: 110 }
const recipe = defaultRecipe({ model: '', tier: '', width: 91, height: 110, count: 1 }, NOTHING_OFFERED)
const page: MangaPage = {
  panels: [[0.3, 0.125, 0.75, 0.75]],
  characters: [{ box: [0.5, 0.2, 0.6, 0.4], name: '小舟' }],
  dialogue: [
    { panel: 0, box: [0.3, 0.2, 0.5, 0.4], text: '一二\n林：三', speaker: '小舟' },
    { panel: 0, box: [0.5, 0.2, 0.6, 0.4], text: '四', speaker: '小舟：姐姐' },
    { panel: 0, box: [0.4, 0.4, 0.5, 0.6], text: '' },
  ],
}
const result: Result = {
  ...image,
  asset: asset('2'),
  studioData: { pages: [page] },
  made: { recipe: { ...recipe, creation: { studio: { spec: { kind: 'manga', names: [], ocr: true }, media: [image] } } }, inputs: [] },
}
const card = {
  id: 'page',
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: '漫画', recipe: null, current: 0, results: [result], size: 320 },
}
function open() {
  const types = new NodeTypes(APP_NODE_TYPES)
  const present = new Set([image.asset, result.asset, asset('3')])
  const hasAsset = vi.fn((name: string) => present.has(name))
  const bus = new CommandBus(
    appCommands(() => null, hasAsset),
    {
      document: { nodes: { page: card }, edges: {} },
      newId: () => 'still',
      onListenerError: (error) => {
        throw error
      },
      check: (changes, doc) => types.check(changes, doc),
    },
  )
  const [panel] = mangaFrames([page], () => 'first')
  const frame = { shot: panel!.shot, asset: asset('3'), page: 0, width: 42, height: 70 }
  const args = { episode: 'episode-1', source: 'page', result: 0, preview: result.asset, frames: [frame] }
  const request = (patch: Partial<typeof args> = {}) =>
    bus.execute({ actor: 'user', command: 'shot.importManga', args: { ...args, ...patch } })
  return { bus, frame, request, hasAsset }
}

it('keeps the same pixel coverage as the overlay, and one speech line per nonempty bubble even with punctuation in a name', () => {
  const { bus, request } = open()
  expect(panelPixels(page.panels[0]!, image)).toEqual({ left: 27, top: 13, width: 42, height: 70 })
  expect(request()).toMatchObject({ ok: true })
  const shot = readFilm(bus.document.nodes).film.episodes[0]!.story.shots[0]!
  expect(shotShows(bus.document, shot.id)?.source).toMatchObject({ asset: asset('3'), width: 42, height: 70 })
  expect(linesOf(shot.sound)).toEqual([
    { speaker: '小舟', words: '一二 林：三' },
    { speaker: '对白', words: '四' },
  ])
  expect(shot.people).toBe('小舟、小舟：姐姐')
  const imported = bus.document
  expect(request()).toMatchObject({ ok: false })
  expect(bus.document).toBe(imported)
})

it('refuses an unbound or stale source, annotation, missing crop, or wrong size without leaving shots behind', () => {
  const { bus, request, frame, hasAsset } = open()
  const before = bus.document
  for (const patch of [{ preview: asset('9') }, { result: 1 }, { source: 'other' }]) expect(request(patch)).toMatchObject({ ok: false })
  for (const patch of [{ asset: result.asset }, { asset: '../else.png' }, { width: 43 }, { page: 1 }])
    expect(request({ frames: [{ ...frame, ...patch }] })).toMatchObject({ ok: false })
  expect(hasAsset).not.toHaveBeenCalled()
  expect(request({ frames: [{ ...frame, asset: asset('9') }] })).toMatchObject({ ok: false })
  expect(bus.document).toBe(before)
})
