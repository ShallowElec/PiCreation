import { expect, it } from 'vitest'
import { assistStory } from './assistStory'
import { emptyEpisode } from './film'
import type { StoryShot } from './story'
import { emptyCut, type Cut, type FilmClip } from './timeline'

const clip = (id: string, shotId: string): FilmClip => ({
  id,
  shotId,
  name: 'private',
  source: { asset: 'a'.repeat(64) + '.png', kind: 'image', name: 'private' },
  inFrame: 0,
  frames: 10,
  speed: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
})
const shot = (id: string, action: string): StoryShot => ({
  id,
  action,
  number: '',
  scene: '',
  people: '',
  sound: '',
  source: '',
  duration: '',
  references: '',
  imageIds: [],
})

it('includes only whole speech and storyboard evidence even when display timing hides a crossed boundary', () => {
  const episode = emptyEpisode('episode', 'private')
  episode.story.shots = [
    shot('a', 'outside start'),
    { ...shot('b', 'set sail'), source: '/home/private/notes', sound: 'password=private' },
    shot('c', 'the ending'),
  ]
  const cut: Cut = {
    ...emptyCut('cut'),
    clips: [clip('first', 'a'), clip('middle', 'b'), clip('last', 'c')],
    captions: [
      { id: 'starts-early', text: 'outside start', start: 4, frames: 5, lead: -2 },
      { id: 'selected', text: 'ready', start: 5, frames: 4 },
      { id: 'ends-late', text: 'the ending', start: 20, frames: 6, trail: -2 },
      { id: 'title', text: 'private', start: 10, frames: 10, lane: 1 },
    ],
  }
  expect(assistStory(cut, episode, { type: 'story', frames: 10, range: { start: 5, end: 30 } })).toEqual([
    { id: 'first', frames: 5, minimum: 5, words: ['ready'] },
    { id: 'middle', frames: 10, minimum: 10, words: ['set sail'] },
  ])
})

it('does not reveal a split shot through its first piece or fall back to muted captions or the whole script', () => {
  const episode = emptyEpisode('episode', 'private')
  episode.story = { title: 'private', script: 'the ending', shots: [shot('shared', 'the ending')] }
  const cut: Cut = {
    ...emptyCut('cut'),
    clips: [clip('a', 'shared'), clip('b', 'shared')],
    muted: ['captions'],
    captions: [{ id: 'muted', text: 'private', start: 1, frames: 3 }],
  }
  expect(() => assistStory(cut, episode, { type: 'story', frames: 5, spoilerFrom: 10 })).toThrow('没有可供分析')
})
