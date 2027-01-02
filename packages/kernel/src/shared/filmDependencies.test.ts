import { expect, it } from 'vitest'
import { pictureClip } from './assemble'
import { emptyEpisode } from './film'
import { syncDialogue } from './filmDependencies'
import { storedCut } from './followCut'
import { NOTHING_OFFERED } from './image'
import { storyShot } from './shotTable'
import { applyCaptionImport, prepareCaptionImport } from './subtitleImport'
import { emptyCut } from './timeline'

it.each([
  ['keeps ambiguous quotations when a repeated phrase was appended', '旧码头\n夜：雨。雨。雨。\n汽笛。', false],
  ['moves repeated quotations after an unambiguous change of line prefix', '旧码头\n黄昏：雨。雨。\n汽笛。', true],
  ['moves the entire quoted line after new lines were inserted', '片头\n码头\n夜：雨。雨。\n汽笛。', true],
] as const)('%s and still follows the next intact line', (_, revised, follows) => {
  const original = '码头\n夜：雨。雨。\n汽笛。'
  const shot = (id: string, source: string, start: number) => ({
    ...storyShot(id, { source }),
    anchor: { start, end: start + source.length },
  })
  const first = shot('a', '雨。', original.indexOf('雨'))
  const second = shot('b', '雨。', original.lastIndexOf('雨'))
  const last = shot('c', '汽笛。', original.indexOf('汽'))
  const film = (script: string) => ({
    episodes: [{ ...emptyEpisode('episode', '码头'), story: { title: '', script, shots: [first, second, last] } }],
    entities: [],
    materials: [],
  })
  const result = syncDialogue({ nodes: {}, edges: {} }, film(original), film(revised), NOTHING_OFFERED)
  expect(result.episodes[0]!.story.shots).toEqual([
    follows ? shot('a', '雨。', revised.indexOf('雨')) : first,
    follows ? shot('b', '雨。', revised.lastIndexOf('雨')) : second,
    shot('c', '汽笛。', revised.indexOf('汽')),
  ])
})

it('updates only unchecked storyboard estimates, not matching imports or word-aligned captions on the same shot', () => {
  const shot = {
    id: 's',
    sound: '林：走吧。',
    number: '1',
    scene: '',
    action: '',
    source: '',
    people: '',
    references: '',
    duration: '',
    imageIds: [],
  }
  const cut = { ...emptyCut('import'), clips: [{ ...pictureClip('clip', 24), shotId: shot.id }] }
  const file = prepareCaptionImport(cut, '1\n00:00:00,000 --> 00:00:03,000\n走吧。')
  const estimate = { id: 'board:line', text: '走吧。', start: 0, frames: 72, review: true }
  const aligned = { ...estimate, timings: [{ from: 0, to: 1, start: 1, end: 12 }] }
  const cuts = [
    storedCut(applyCaptionImport(cut, file, 'append')),
    storedCut({ ...cut, id: 'aligned', captions: [aligned] }),
    storedCut({ ...cut, id: 'checked', captions: [{ ...estimate, review: false }] }),
    storedCut({ ...cut, id: 'draft', captions: [estimate] }),
  ]
  const film = (sound: string) => ({
    episodes: [{ ...emptyEpisode('episode', '车站'), cuts, story: { title: '', script: '', shots: [{ ...shot, sound }] } }],
    entities: [],
    materials: [],
  })
  const revised = syncDialogue({ nodes: {}, edges: {} }, film(shot.sound), film('林：等一下。'), NOTHING_OFFERED)
  expect(revised.episodes[0]!.cuts.slice(0, 3)).toEqual(cuts.slice(0, 3))
  expect(revised.episodes[0]!.cuts[3]!.captions).toEqual([{ ...estimate, start: ['clip', 0], text: '等一下。' }])
})
