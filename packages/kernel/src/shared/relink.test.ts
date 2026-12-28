import { expect, it } from 'vitest'
import { editCut } from './editCut'
import { storedCut } from './followCut'
import { relinkCut } from './relink'
import { emptyCut, playedCut, type Cut, type FilmClip, type FilmSource } from './timeline'

const video: FilmSource = { asset: `${'a'.repeat(64)}.mp4`, kind: 'video', duration: 12, name: '码头' }
const take: FilmSource = { ...video, asset: `${'b'.repeat(64)}.webm`, name: '码头备份' }
const audio: FilmSource = { asset: `${'c'.repeat(64)}.wav`, kind: 'audio', duration: 10, name: '海浪' }
const clip: FilmClip = {
  id: 'main',
  name: '靠岸',
  source: video,
  inFrame: 12,
  frames: 24,
  speed: 2,
  fit: 'cover',
  volume: 0.7,
  transition: 'fade',
  transitionFrames: 4,
  group: 'opening',
}
const cut: Cut = {
  ...emptyCut('active'),
  clips: [{ ...clip, shotId: 'pier', follows: true }],
  overlays: [{ ...clip, source: video, id: 'layer', start: 18, lane: 1, excluded: true }],
  sounds: [
    { id: 'own', track: 'dialogue', start: ['main', 0, 'cut', 'own'], frames: 36, volume: 1, fadeIn: 0, fadeOut: 3 },
    {
      id: 'wave',
      source: audio,
      track: 'ambience',
      start: ['main', 4],
      inFrame: 36,
      frames: 48,
      speed: 0.5,
      volume: 0.4,
      fadeIn: 4,
      fadeOut: 8,
    },
  ],
  muted: ['ambience'],
  captions: [{ id: 'call', soundId: 'own', start: ['own', 10], frames: 12, text: '靠岸了' }],
}

it('pins the replacement in this cut, keeps the original trim for following again and carries its detached sound and excluded layer', () => {
  const next = relinkCut(cut, video.asset, take)
  const saved = storedCut(next)
  expect(saved.clips[0]).toMatchObject({
    source: take,
    shotId: 'pier',
    inFrame: 12,
    speed: 2,
    frames: 24,
    group: 'opening',
    transition: 'fade',
  })
  expect(saved.overlays?.[0]).toEqual({ ...cut.overlays![0], source: take })
  expect(saved.sounds[0]).toEqual(cut.sounds[0])
  expect(playedCut(next).sounds[0]).toMatchObject({ source: take, start: 0, inFrame: 12, speed: 2, frames: 36 })
  expect(playedCut(next).captions).toEqual(playedCut(cut).captions)
  const again = editCut(next, { type: 'followShot', clip: 'main', source: video })
  expect(again.clips[0]).toMatchObject({ follows: true, source: video, inFrame: 12 })
  expect(cut.clips[0]).toMatchObject({ follows: true, source: video })
})

it('keeps timing and fades even on a muted track, including an M4A stored under the MP4 suffix', () => {
  const sound = { ...audio, asset: `${'d'.repeat(64)}.mp4`, duration: 2.5 }
  const next = relinkCut(cut, audio.asset, sound)
  expect(next.sounds[1]).toEqual({ ...cut.sounds[1], source: sound })
  expect(next.clips).toEqual(cut.clips)
  expect(() => relinkCut(cut, audio.asset, { ...sound, duration: 2 })).toThrow('时长不足')
})

it('refuses shortened source windows, including a detached tail beyond the picture', () => {
  expect(() => relinkCut(cut, video.asset, { ...take, duration: 2 })).toThrow('时长不足')
  expect(() => relinkCut(cut, video.asset, { ...take, duration: 3 })).toThrow('分离的原声')
})

it('does not replace one reference when another is protected or a dependent track is locked', () => {
  const protectedCut = { ...cut, overlays: [{ ...cut.overlays![0]!, protected: true as const }] }
  expect(() => relinkCut(protectedCut, video.asset, take)).toThrow('已保护')
  expect(() => relinkCut({ ...cut, locked: ['picture'] }, video.asset, take)).toThrow('画面轨已锁定')
  expect(() => relinkCut({ ...cut, locked: ['dialogue'] }, video.asset, take)).toThrow('声音轨已锁定')
  expect(protectedCut.clips[0]?.source).toEqual(video)
  expect(relinkCut(protectedCut, video.asset, { ...video, name: '原件副本' })).toBe(protectedCut)
})

it('requires a referenced original and a real project identifier of the same media kind', () => {
  expect(() => relinkCut(cut, take.asset, video)).toThrow('未引用')
  expect(() => relinkCut(cut, video.asset, audio)).toThrow('同类型')
  expect(() => relinkCut(cut, video.asset, { ...video, asset: audio.asset })).toThrow('格式无效')
  expect(() => relinkCut(cut, video.asset, { ...video, asset: 'file:///not-in-project.mp4' })).toThrow('格式无效')
})
