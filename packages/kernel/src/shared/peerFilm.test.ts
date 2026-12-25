import { expect, it } from 'vitest'
import { peerCut } from './peerFilm'
import type { Cut, FilmSource } from './timeline'

const source: FilmSource = { asset: `${'a'.repeat(64)}.png`, kind: 'image', name: '海面' }
const cut: Cut = {
  id: 'cut',
  name: '初剪',
  fps: 24,
  width: 1920,
  height: 1080,
  clips: [
    { id: 'clip', name: '镜头', source, inFrame: 0, frames: 24, speed: 1, fit: 'cover', transition: 'cut', transitionFrames: 0, volume: 1 },
  ],
  sounds: [],
  captions: [],
  locked: [],
  muted: [],
  solo: [],
  sync: [],
}

it('accepts only the projected cut identity and its approved media', () => {
  expect(peerCut(JSON.stringify(cut), 'cut', [source], cut)).toEqual(cut)
  const unknown = { ...cut, clips: [{ ...cut.clips[0]!, source: { ...source, asset: `${'b'.repeat(64)}.png` } }] }
  expect(() => peerCut(JSON.stringify(unknown), 'cut', [source], cut)).toThrow('未共享素材')
  expect(() => peerCut(JSON.stringify({ ...cut, id: 'other' }), 'cut', [source], cut)).toThrow('标识不匹配')
})

it('preserves every locked track even when the proposed JSON is otherwise valid', () => {
  const locked: Cut = { ...cut, locked: ['picture'] }
  const changed = { ...locked, clips: [{ ...locked.clips[0]!, frames: 12 }] }
  expect(() => peerCut(JSON.stringify(changed), 'cut', [source], locked)).toThrow('画面轨已锁定')
})

it('takes no link to its sound off a locked subtitle, which would no longer follow it', () => {
  const voice: FilmSource = { asset: `${'c'.repeat(64)}.wav`, kind: 'audio', duration: 1, name: '旁白' }
  const plain = { source: voice, inFrame: 0, speed: 1, track: 'dialogue', volume: 1, fadeIn: 0, fadeOut: 0 } as const
  const line = { id: 'line', start: 6, frames: 12, text: '船来了' }
  const locked: Cut = {
    ...cut,
    sounds: [{ ...plain, id: 'voice', start: 0, frames: 24 }],
    captions: [{ ...line, soundId: 'voice' }],
    locked: ['captions'],
  }
  const propose = (value: Cut) => peerCut(JSON.stringify(value), 'cut', [source, voice], locked)
  expect(propose(locked)).toEqual(locked)
  expect(() => propose({ ...locked, captions: [line] })).toThrow('字幕轨已锁定')
})
