import { describe, expect, it } from 'vitest'
import { editCut } from './editCut'
import { neutralGrade } from './finish'
import { motionAt } from './motion'
import { cutSchema, emptyCut, filmLength, playedCut, type Cut, type FilmClip, type FilmSource, type SoundClip } from './timeline'
import { arrangeRanges, editTranscript } from './transcriptEdit'

const video: FilmSource = { asset: 'a'.repeat(64) + '.mp4', kind: 'video', name: '海边', duration: 60 }
const audio: FilmSource = { asset: 'b'.repeat(64) + '.wav', kind: 'audio', name: '录音', duration: 60 }
const newIds = () => {
  let n = 0
  return () => `part-${++n}`
}
const keyframes = [
  { frame: 0, volume: 0 },
  { frame: 60, volume: 1 },
]
const master = { gain: 1.2, enhance: false, denoise: true, duck: keyframes }
const picture: FilmClip = {
  id: 'main',
  name: '岸边',
  source: video,
  inFrame: 7,
  frames: 60,
  speed: 1.5,
  volume: 1,
  fit: 'cover',
  transition: 'fade',
  transitionFrames: 2,
  grade: { ...neutralGrade, temperature: 0.3 },
  keyframes,
  master,
  group: 'scene',
}
const voice: SoundClip = {
  id: 'voice',
  track: 'dialogue',
  start: ['main', 0, 'cut'],
  cutEnd: true,
  source: audio,
  inFrame: 4,
  speed: 1.25,
  frames: 60,
  volume: 1,
  fadeIn: 2,
  fadeOut: 3,
  transcript: '甲乙丙丁戊己',
  keyframes,
  master,
}
const scene = (): Cut => ({
  ...emptyCut('cut'),
  clips: [{ ...picture, shotId: 'shot', from: 3, trims: { [video.asset]: 7 } }],
  overlays: [{ ...picture, id: 'layer', start: 5, frames: 50, lane: 1, source: video }],
  sounds: [voice, { ...voice, id: 'music', start: 0, frames: 70, track: 'music', transcript: undefined }],
  captions: [
    ...[...'甲乙丙丁戊己'].map((text, i) => ({ id: text, text, start: i * 10, frames: 10, soundId: 'voice' })),
    { id: 'title', text: '海边', lane: 2, style: { size: 8 }, start: 0, frames: 60 },
  ],
})
const remove = (cut: Cut, ...ids: string[]) => editTranscript(cut, { type: 'transcript', action: 'delete', ids }, newIds())
const move = (cut: Cut, ids: string[], before?: string) =>
  editTranscript(cut, { type: 'transcript', action: 'move', ids, before }, newIds())
const play = (cut: Cut | undefined) => playedCut(cutSchema.parse(cut))

describe('editing timed speech', () => {
  it('removes disjoint and touching spans once on every track, including independent audio past the picture', () => {
    const original = scene()
    const result = remove(original, '戊', '丙', '乙')
    const next = play(result.cut)
    expect(next.clips.map((c) => [c.start, c.frames, c.inFrame, c.from, c.trims?.[video.asset], c.transition])).toEqual([
      [0, 10, 7, 3, 7, 'fade'],
      [10, 10, 52, 48, 52, 'cut'],
      [20, 10, 82, 78, 82, 'cut'],
    ])
    expect(next.overlays?.map((c) => [c.start, c.frames, c.inFrame, c.group])).toEqual([
      [5, 5, 7, 'scene'],
      [10, 10, 44, 'scene'],
      [20, 5, 74, 'scene'],
    ])
    const voices = next.sounds.filter((s) => s.track === 'dialogue')
    expect(voices.map((s) => [s.start, s.frames, s.inFrame, s.fadeIn, s.fadeOut, s.transcript])).toEqual([
      [0, 10, 4, 2, 0, '甲'],
      [10, 10, 41, 0, 0, '丁'],
      [20, 10, 66, 0, 3, '己'],
    ])
    expect(next.sounds.filter((s) => s.track === 'music').map((s) => [s.start, s.frames, s.inFrame])).toEqual([
      [0, 10, 4],
      [10, 10, 41],
      [20, 20, 66],
    ])
    expect(next.captions.filter((c) => !c.lane).map((c) => [c.start, c.text, c.soundId])).toEqual([
      [0, '甲', voices[0]!.id],
      [10, '丁', voices[1]!.id],
      [20, '己', voices[2]!.id],
    ])
    expect(next.captions.filter((c) => c.lane)).toEqual([{ ...original.captions.at(-1), frames: 30 }])
    expect(filmLength(next)).toBe(40)
    expect(result.cut?.sync).toEqual(original.sync)
    expect(result.points.map((p) => p.frame)).toEqual([10, 20, 40])
    expect(result.notices.join('')).toContain('音乐')
    expect(original).toEqual(scene())
  })

  it('keeps the original local grade, manual gain and duck levels on a fractional-speed slice', () => {
    const cut = scene()
    const next = play(remove(cut, '乙').cut)
    expect(next.clips[1]!.grade).toEqual(picture.grade)
    for (const item of [next.clips[1]!, next.sounds[1]!, next.overlays![1]!]) {
      const from = 'lane' in item && item.lane ? 15 : 20
      expect(motionAt(item, 3).volume).toBeCloseTo((from + 3) / 60)
      expect(motionAt({ volume: 1, keyframes: item.master?.duck }, 3).volume).toBeCloseTo((from + 3) / 60)
    }
  })

  it('moves a selection in spoken order before a stable cue ID, even when words repeat', () => {
    const cut = scene()
    cut.captions[0]!.text = '己'
    const result = move(cut, ['戊', '乙'], '丁')
    const next = play(result.cut)
    expect(next.clips.map((c) => c.inFrame)).toEqual([7, 37, 22, 67, 52, 82])
    const lines = next.captions.filter((c) => !c.lane).sort((a, b) => a.start - b.start)
    expect(lines.map((c) => c.id)).toEqual(['甲', '丙', '乙', '戊', '丁', '己'])
    expect(lines.map((c) => next.sounds.find((s) => s.id === c.soundId)?.start)).toEqual([0, 10, 20, 30, 40, 50])
    expect(next.captions.filter((c) => c.lane)).toEqual([cut.captions.at(-1)])
    expect(filmLength(next)).toBe(70)
    expect(move(cut, ['乙'], '丙').cut).toBeUndefined()
  })

  it('moves detached native audio and subtitle padding to the end without playing keyed camera audio twice', () => {
    const cut = editCut({ ...scene(), sounds: [], captions: [] }, { type: 'detachAudio', clip: 'main', nextId: 'own' })
    cut.captions = [{ id: 'cue', start: ['own', 13], lead: 3, frames: 5, trail: 2, text: '你好', soundId: 'own' }]
    const result = move(cut, ['cue'])
    const next = play(result.cut)
    expect(next.clips.map((c) => [c.inFrame, motionAt(c, 0).volume])).toEqual([
      [7, 0],
      [37, 0],
      [22, 0],
    ])
    expect(next.sounds.map((s) => [s.start, s.inFrame, s.frames]).sort(([a], [b]) => a! - b!)).toEqual([
      [0, 7, 10],
      [10, 37, 40],
      [50, 22, 10],
    ])
    const moved = next.sounds.find((s) => s.start === 50)!
    expect(result.cut?.sounds.find((s) => s.id === moved.id)?.start).toEqual([next.clips[2]!.id, 0, 'cut', 'own'])
    expect(result.cut?.captions[0]).toMatchObject({ start: [moved.id, 3], frames: 5, lead: 3, trail: 2 })
  })

  it('edits a timed transcript on standalone audio with no primary picture and sync off', () => {
    const cut: Cut = {
      ...emptyCut('sound-only'),
      sync: [],
      sounds: [{ ...voice, track: 'effects', start: 8, inFrame: 3, speed: 1.5, frames: 50, transcript: '上句下句' }],
      captions: [
        { id: 'top', text: '上句', soundId: 'voice', start: 8, frames: 12 },
        { id: 'bottom', text: '下句', soundId: 'voice', start: 20, frames: 38 },
      ],
    }
    const next = play(remove(cut, 'top').cut)
    expect(next.sounds).toMatchObject([{ start: 8, frames: 38, inFrame: 21, speed: 1.5, transcript: '下句' }])
    expect(next.captions).toEqual([{ id: 'bottom', text: '下句', soundId: 'voice', start: 8, frames: 38 }])
    expect(filmLength(next)).toBe(46)
  })

  it('keeps a J-cut before frame zero available when deleting later dialogue', () => {
    const cut: Cut = {
      ...emptyCut('j-cut'),
      clips: [
        { ...picture, frames: 10 },
        { ...picture, id: 'b', frames: 10 },
      ],
      sounds: [{ ...voice, start: ['main', -5, 'cut'], frames: 15, inFrame: 0 }],
      captions: [
        { id: 'first', text: '走', soundId: 'voice', start: ['voice', 7], lead: 2, frames: 8 },
        { id: 'last', text: '快走', start: 10, frames: 10 },
      ],
    }
    const next = remove(cut, 'last').cut!
    expect(next.sounds).toEqual(cut.sounds)
    expect(play(next).captions).toEqual([playedCut(cut).captions[0]])
    const later = play({ ...next, clips: [{ ...picture, id: 'intro', frames: 10 }, ...next.clips] })
    expect(later.sounds).toMatchObject([{ start: 5, frames: 15, inFrame: 0 }])
  })

  it('keeps the audible lead of a J-cut as a playable source when its parent picture is removed', () => {
    const cut: Cut = {
      ...emptyCut('j-cut'),
      clips: [
        { ...picture, frames: 10 },
        { ...picture, id: 'b', inFrame: 30, frames: 10 },
      ],
      sounds: [{ id: 'own', track: 'dialogue', start: ['b', -5, 'cut', 'own'], frames: 15, volume: 1, fadeIn: 0, fadeOut: 0 }],
      captions: [
        { id: 'lead', text: '走', soundId: 'own', start: 5, frames: 5 },
        { id: 'end', text: '快走', soundId: 'own', start: 10, frames: 10 },
      ],
    }
    const next = play(remove(cut, 'end').cut)
    expect(next.sounds).toMatchObject([{ source: video, start: 5, frames: 5, speed: 1.5, inFrame: 22 }])
    expect(next.captions).toEqual([cut.captions[0]])
  })

  it('does not revive or discard excluded shots, layers or their dormant dialogue', () => {
    const cut = scene()
    cut.clips.unshift({ ...picture, id: 'unused', excluded: true })
    cut.overlays!.push({ ...cut.overlays![0]!, id: 'hidden', excluded: true })
    cut.sounds.push({ ...voice, id: 'silent', start: ['unused', 0, 'cut'] })
    cut.captions.push({ id: 'hidden-words', start: ['silent', 2], soundId: 'silent', text: '隐藏', frames: 4 })
    const next = remove(cut, '甲').cut!
    expect(next.clips[0]).toEqual(cut.clips[0])
    expect(next.overlays?.at(-1)).toEqual(cut.overlays!.at(-1))
    expect(next.sounds.at(-1)).toEqual(cut.sounds.at(-1))
    expect(next.captions.at(-1)).toEqual(cut.captions.at(-1))
    expect(play(next).captions.some((c) => c.id === 'hidden-words')).toBe(false)
    expect(() => remove(cut, 'hidden-words')).toThrow('字幕')
  })

  it.each(['picture', 'captions', 'dialogue', 'music'] as const)('does not edit through the %s lock', (track) => {
    expect(() => remove({ ...scene(), locked: [track] }, '丙')).toThrow('锁定')
  })

  it('refuses direct and ripple changes to protected pictures and overlays', () => {
    const cut = scene()
    cut.clips.push({ ...picture, id: 'protected', protected: true })
    expect(() => remove(cut, '甲')).toThrow('保护')
    const layers = scene()
    layers.overlays![0]!.protected = true
    expect(() => move(layers, ['甲'], '己')).toThrow('保护')
  })

  it('rejects titles, stale IDs, moving into a selection and cutting through unselected speech', () => {
    const cut = scene()
    expect(() => remove(cut, 'title')).toThrow('字幕')
    expect(() => move(cut, ['甲'], 'missing')).toThrow('字幕')
    expect(() => move(cut, ['乙'], '乙')).toThrow('选中')
    cut.captions.push({ id: 'overlap', text: '旁白', start: 8, frames: 6 })
    expect(() => remove(cut, '甲')).toThrow('重叠')
    expect(() => move(cut, ['己'], '乙')).toThrow('重叠')
    expect(filmLength(play(remove(cut, '甲', '乙', 'overlap').cut))).toBe(50)
  })
})

it('extracts a reordered alternate without duplicating a crossing title or a partial cue, retaining independent sound links', () => {
  const cut = { ...scene(), sync: [] }
  const next = arrangeRanges(
    cut,
    [
      { start: 40, end: 48 },
      { start: 5, end: 12 },
      { start: 12, end: 20 },
    ],
    newIds(),
  )
  const played = play(next)
  expect(played.clips.map((c) => [c.inFrame, c.frames])).toEqual([
    [67, 8],
    [14, 15],
  ])
  expect(played.captions.filter((c) => c.lane)).toEqual([{ ...cut.captions.at(-1), frames: 23 }])
  expect(played.captions.find((c) => c.id === '甲')).toMatchObject({ start: 8, frames: 5, review: true })
  expect(played.captions.find((c) => c.id === '戊')).toMatchObject({ start: 0, frames: 8, review: true })
  expect(next.captions.every((c) => typeof c.start === 'number')).toBe(true)
  expect(
    played.sounds
      .filter((s) => s.track === 'music')
      .map((s) => s.inFrame)
      .sort((a, b) => a - b),
  ).toEqual([10, 54])
  expect(() =>
    arrangeRanges(
      cut,
      [
        { start: 5, end: 12 },
        { start: 6, end: 9 },
      ],
      newIds(),
    ),
  ).toThrow('重叠')
})
