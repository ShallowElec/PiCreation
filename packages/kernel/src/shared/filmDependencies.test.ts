import { expect, it } from 'vitest'
import { pictureClip } from './assemble'
import { emptyEpisode } from './film'
import { syncDialogue } from './filmDependencies'
import { storedCut } from './followCut'
import { NOTHING_OFFERED } from './image'
import { applyCaptionImport, prepareCaptionImport } from './subtitleImport'
import { emptyCut } from './timeline'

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
