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

it('checks the complete source of an overlay, even when excluded, and keeps it on the picture lock', () => {
  const overlay = { ...cut.clips[0]!, id: 'layer', source, start: 24, lane: 1, excluded: true }
  const layered = { ...cut, overlays: [overlay] }
  expect(peerCut(JSON.stringify(layered), 'cut', [source], cut)).toEqual(layered)
  const other = { ...overlay, source: { ...source, poster: `${'b'.repeat(64)}.png` } }
  expect(() => peerCut(JSON.stringify({ ...cut, overlays: [other] }), 'cut', [source], cut)).toThrow('未共享素材')
  const locked: Cut = { ...layered, locked: ['picture'] }
  const moved = { ...locked, overlays: [{ ...overlay, start: 12 }] }
  expect(() => peerCut(JSON.stringify(moved), 'cut', [source], locked)).toThrow('画面轨已锁定')
})

it('keeps protection under host control and refuses indirect moves of protected footage', () => {
  const clip = cut.clips[0]!
  const intro = { ...clip, id: 'intro' }
  const pinned = { ...clip, protected: true as const }
  const layer = { ...pinned, id: 'layer', source, start: 10, lane: 1 }
  const before = { ...cut, clips: [intro, pinned], overlays: [layer] }
  const propose = (change: Partial<Cut>) => peerCut(JSON.stringify({ ...before, ...change }), cut.id, [source], before)
  expect(propose({ name: '二剪' })).toEqual({ ...before, name: '二剪' })
  expect(() => propose({ clips: [intro, clip] })).toThrow('保护')
  expect(() => propose({ clips: [{ ...intro, protected: true }, pinned] })).toThrow('保护')
  expect(() => propose({ clips: [{ ...intro, frames: 6 }, pinned] })).toThrow('保护')
  expect(() => propose({ overlays: [{ ...layer, start: 12 }] })).toThrow('保护')
  expect(() => propose({ overlays: [] })).toThrow('保护')
})

it('refuses private instructions, casting or template bindings supplied by a peer', () => {
  const template = { id: 'link', part: 'intro', source: 'other' }
  const changes = [
    { direction: '更改意图' },
    { memory: [{ key: '人物', value: '林晚' }] },
    { cast: [{ speaker: '林晚', model: 'speech', voice: 'deep' }] },
    { templateLinks: [{ ...template, sourceCut: 'cut', items: ['clip'], stamp: 'x'.repeat(43) }] },
    { clips: [{ ...cut.clips[0]!, template }] },
    { captions: [{ id: 'note', start: 0, frames: 12, text: '标题', template }] },
  ]
  for (const change of changes)
    expect(() => peerCut(JSON.stringify({ ...cut, ...change }), cut.id, [source], cut)).toThrow(/制作设置|模板关联/)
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
