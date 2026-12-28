import { expect, it } from 'vitest'
import { filmTools } from '../fixtures/filmTools'
import { filmEdit, readFilm, replaceEpisode, type Material } from '../shared/film'
import { followCut } from '../shared/followCut'
import { NOTHING_OFFERED } from '../shared/image'
import { playedCut } from '../shared/timeline'
import { MAX_TEXT } from './dispatcher'

const tool = 'edit_captions_and_sound'
const voice = { op: 'sound', source: 'a1', track: 'dialogue', start: 12, inFrame: 24, frames: 48, transcript: '沿着石阶' }
const caption = { op: 'caption', start: 0, frames: 24, text: '白鹭归来' }
const cue = '1\n00:00:00,500 --> 00:00:01,000\n听风'
const music = { op: 'sound', source: 'm2', track: 'music', start: 8, volume: 0.25, fadeIn: 10, fadeOut: 16 }
const transcribe = { op: 'transcribe', item: 'i2', language: 'zh' }

async function editing(sound = '南川：（低声）站稳\n音效：木门\n洛：风停了', held?: true) {
  const tools = await filmTools()
  const { session, call } = tools
  const { nodes } = session.bus.document
  const { film } = readFilm(nodes)
  const materials = ['a', 'b'].map((file, index): Material => ({
    id: `file-${file}`,
    source: { name: index ? '风铃' : '对白', kind: 'audio', asset: `${file.repeat(64)}.wav`, duration: 4 },
    tags: [],
    origin: '',
    collection: '',
    created: index,
  }))
  const shot = {
    id: 'stairs',
    number: '01',
    duration: '6s',
    ...(held && { held }),
    action: '折起纸灯',
    sound,
    source: '',
    people: '',
    scene: '',
    references: '',
    imageIds: [],
  }
  const story = { title: '', script: '南川：站稳\n洛：风停了', shots: [shot] }
  const next = replaceEpisode({ ...film, materials }, { ...film.episodes[0]!, story })
  const saved = session.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 1) }, undefined)
  if (!saved.ok) throw new Error(saved.message)
  const read = await call('read_film')
  if (read.isError) throw new Error(read.text)
  const cut = () => {
    const { document } = session.bus
    const episode = readFilm(document.nodes).film.episodes[0]!
    return followCut(document, episode, episode.cuts[0]!, NOTHING_OFFERED)
  }
  const edit = (operations: object[]) => call(tool, { operations }, { tier: 'edit', own: false, turn: 'sound' })
  const play = () => playedCut(cut())
  return { ...tools, edit, cut, play }
}

it.each([
  {
    action: 'places a voice and music with independent gain and fades',
    operations: [voice, music],
    expected: {
      sounds: [
        { start: 12, track: 'dialogue', volume: 1, inFrame: 24, frames: 48, transcript: '沿着石阶' },
        { start: 8, track: 'music', volume: 0.25, frames: 96, fadeIn: 10, fadeOut: 16 },
      ],
    },
  },
  {
    action: 'times a written line and sets its size and position',
    operations: [caption, { op: 'style', captionSize: 6, captionHeight: 12 }],
    expected: { captionSize: 6, captionHeight: 12, captions: [{ start: 0, frames: 24, text: '白鹭归来' }] },
  },
  {
    action: 'uses the script dialogue without speakers, sound effects or stage directions',
    operations: [{ op: 'script', clips: ['i1'] }],
    expected: {
      captions: [
        { text: '站稳', start: 0, frames: 72 },
        { text: '风停了', start: 72, frames: 72 },
      ],
    },
  },
  {
    action: 'replaces draft text with a timed SRT file and appends WebVTT on the cut clock',
    operations: [caption, { op: 'import', mode: 'replace', text: cue }, { op: 'import', text: 'WEBVTT\n\n00:02.000 --> 00:04.000\n再见' }],
    expected: {
      captions: [
        { text: '听风', start: 12, frames: 12, review: true },
        { text: '再见', start: 48, frames: 48, review: true },
      ],
    },
  },
])('$action as a single edit without own or run', async ({ operations, expected }) => {
  const { edit, play, session } = await editing()
  const rev = session.bus.rev
  const before = play()
  expect(await edit(operations)).not.toHaveProperty('isError', true)
  expect(play()).toMatchObject(expected)
  expect(session.bus.rev).toBe(rev + 1)
  expect(session.bus.undoTurn('sound', { actor: 'user' })).toMatchObject({ ok: true })
  expect(play()).toEqual(before)
})

it.each([
  { checked: false, expected: '等一下。' },
  { checked: true, expected: '站稳。' },
])('follows a storyboard rewrite only for an unchecked estimate (checked=$checked)', async ({ checked, expected }) => {
  const { edit, play, call } = await editing('南川：站稳。', true)
  const result = await edit([{ op: 'script' }])
  const [item] = JSON.parse(result.text).captions
  if (checked) await edit([{ op: 'write', item, text: '站稳。' }])
  const change = await call('edit_shots', { operations: [{ op: 'change', shot: '01', sound: '南川：等一下。' }] })
  expect(change.isError).not.toBe(true)
  expect(play().captions.map(({ text }) => text)).toEqual([expected])
})

it('identifies the words and frame ranges added from the script so a revision can target just one line', async () => {
  const { edit, play } = await editing()
  await edit([caption])
  const { captions, notes } = JSON.parse((await edit([{ op: 'script' }])).text)
  const [, first, second] = captions
  expect(notes.join('\n')).toContain(`${first} [0,72) "站稳"`)
  expect(notes.join('\n')).toContain(`${second} [72,144) "风停了"`)
  expect(notes.join('\n')).not.toContain('白鹭归来')
  await edit([{ op: 'write', item: second, text: '风小了' }])
  expect(play().captions.map(({ text }) => text)).toEqual(['白鹭归来', '站稳', '风小了'])
})

it('reports only the final visible correction to a repeated line on a reordered copy', async () => {
  const { call } = await filmTools()
  await call('read_film')
  const shots = [1, 2, 3, 4].map((number) => ({ op: 'add', number, seconds: 2, action: '等船', sound: '南川：等一下' }))
  await call('edit_shots', { operations: shots })
  await call(tool, { operations: [{ op: 'script' }] })
  const copy = await call('edit_cut', {
    copy: '换序版',
    operations: [
      { op: 'move', item: 'i1', to: 1 },
      { op: 'exclude', item: 'i3', excluded: true },
    ],
  })
  const result = await call(tool, {
    cut: JSON.parse(copy.text).cut,
    operations: [
      { op: 'write', item: 'i5', text: '等一等' },
      { op: 'write', item: 'i5', text: '再等一下 https://example.test/?v=1' },
      { op: 'trim', item: 'i5', start: 72 },
      { op: 'write', item: 'i7', text: '原地等' },
    ],
  })
  const { cut, captions, notes } = JSON.parse(result.text)
  expect(cut).toBe('c2')
  expect(captions).toEqual(['i5', 'i6', 'i7', 'i8'])
  expect(notes).toEqual(['已修改字幕（帧） i5 [72,96) "再等一下 https://example.test/?…"'])
})

it.each([
  { start: 132, notes: ['已修改字幕（帧） i2 [132,144)（超出画面） "看海"'] },
  { start: 144, notes: [] },
])('reports just the visible part of a correction moved to frame $start', async ({ start, notes }) => {
  const { edit } = await editing()
  await edit([caption])
  const result = await edit([
    { op: 'write', item: 'i2', text: '看海' },
    { op: 'move', item: 'i2', start },
  ])
  expect(JSON.parse(result.text).notes).toEqual(notes)
})

it.each([
  { oversized: 'text', text: '海'.repeat(MAX_TEXT) },
  { oversized: 'escaped receipt', text: '"'.repeat(8000) },
])('keeps script notes intact when a correction has oversized $oversized', async ({ text }) => {
  const { edit } = await editing()
  await edit([caption, { ...caption, start: 24 }])
  const result = await edit([{ op: 'write', item: 'i2', text: '看海' }, { op: 'write', item: 'i3', text }, { op: 'script' }])
  expect(JSON.parse(result.text).notes).toEqual(['剧本字幕（帧） i4 [0,72) "站稳"', '剧本字幕（帧） i5 [72,144) "风停了"'])
})

it.each([
  { after: 'replacement', operations: [{ op: 'import', mode: 'replace', text: cue }] },
  {
    after: 'removal',
    operations: [
      { op: 'remove', item: 'i2' },
      { op: 'import', text: cue },
    ],
  },
])('does not report a correction when an imported line reuses its ID after $after', async ({ operations }) => {
  const { edit } = await editing()
  await edit([{ op: 'import', text: cue }])
  const result = await edit([{ op: 'write', item: 'i2', text: '看海' }, ...operations])
  expect(JSON.parse(result.text).notes).toEqual(['导入 1 条，跳过 0 条'])
})

it('forgets just the correction deleted with a sound when a new transcript reuses its ID', async () => {
  const { edit } = await editing()
  const duplicate = { op: 'duplicate', item: 'i2' }
  const fromCopy = { op: 'fromTranscript', item: 'i3' }
  await edit([voice])
  await edit([duplicate])
  await edit([fromCopy, { op: 'fromTranscript', item: 'i2' }])
  const result = await edit([
    { op: 'write', item: 'i4', text: '下石阶' },
    { op: 'write', item: 'i5', text: '走小径' },
    { op: 'trim', item: 'i4', frames: 24 },
    { op: 'trim', item: 'i3', start: 84 },
    { op: 'remove', item: 'i3' },
    duplicate,
    fromCopy,
  ])
  const { captions, notes } = JSON.parse(result.text)
  expect(captions).toEqual(['i5', 'i4'])
  expect(notes).toEqual(['已修改字幕（帧） i5 [12,60) "走小径"'])
})

it('returns the first script line when the complete receipt exactly fills the text limit', async () => {
  const script = [{ op: 'script' }]
  // Fix the shot length so adding dialogue cannot also add digits to its end frame.
  const short = await editing('南川：海', true)
  const room = MAX_TEXT - (await short.edit(script)).text.length
  const words = '海'.repeat(room + 1)
  const full = await editing(`南川：${words}`, true)
  const reply = await full.edit(script)
  expect(JSON.parse(reply.text).notes[0]).toContain(words)
  expect(reply.text).toHaveLength(MAX_TEXT)
})

it('keeps a usable receipt when the quoted lines would crowd out the caption handles', async () => {
  const text = '"潮"'.repeat(6000)
  const { edit, play } = await editing(`南川：${text}`)
  const result = await edit([{ op: 'script' }])
  expect(play().captions[0]?.text).toBe(text)
  expect(JSON.parse(result.text).captions).toEqual(['i2'])
})

it('omits script captions replaced later in the same edit', async () => {
  const { edit, play } = await editing()
  const reply = await edit([{ op: 'script' }, { op: 'import', mode: 'replace', text: cue }])
  expect(play().captions.map(({ text }) => text)).toEqual(['听风'])
  expect(reply.text).not.toContain('站稳')
})

it('keeps linked words in step with a voice and marks the words for review when its transcript changes', async () => {
  const { edit, play } = await editing()
  await edit([voice])
  await edit([{ op: 'fromTranscript', item: 'i2' }])
  await edit([{ op: 'write', item: 'i3', text: '沿着石阶。' }])
  expect(play().captions[0]!.review).toBeUndefined()
  const result = await edit([
    { op: 'move', item: 'i2', start: 36 },
    { op: 'transcript', item: 'i2', text: '沿着石桥。' },
    { op: 'mix', item: 'i2', volume: 0.3, fadeIn: 4, fadeOut: 5 },
  ])
  expect(result.isError).not.toBe(true)
  expect(play()).toMatchObject({
    sounds: [{ start: 36, transcript: '沿着石桥。', volume: 0.3, fadeIn: 4, fadeOut: 5 }],
    captions: [{ start: 36, text: '沿着石阶。', review: true }],
  })
  await edit([{ op: 'remove', item: 'i2' }])
  expect(play().sounds).toEqual([])
  expect(play().captions[0]).not.toHaveProperty('soundId')
})

it('trims and splits a corrected line, then moves one part without moving the other', async () => {
  const { edit, play } = await editing()
  await edit([caption])
  await edit([
    { op: 'trim', item: 'i2', frames: 18 },
    { op: 'write', item: 'i2', text: '灰鹭归来' },
    { op: 'split', item: 'i2', at: 2 },
  ])
  await edit([{ op: 'move', item: 'i3', start: 22 }])
  expect(play().captions).toMatchObject([
    { start: 0, frames: 9, text: '灰鹭' },
    { start: 22, frames: 9, text: '归来' },
  ])
  await edit([{ op: 'remove', item: 'i2' }])
  expect(play().captions).toMatchObject([{ start: 22, text: '归来' }])
})

it('links a trimmed copy to a picture, then frees it for a new source on a different track', async () => {
  const { edit, cut, play } = await editing()
  await edit([voice])
  await edit([{ op: 'duplicate', item: 'i2' }])
  await edit([
    { op: 'trim', item: 'i3', frames: 24 },
    { op: 'link', item: 'i3', clip: 'i1' },
  ])
  expect(cut().sounds[1]!.start).toEqual(['stairs', 60, 'picture'])
  await edit([
    { op: 'unlink', item: 'i3' },
    { op: 'mix', item: 'i3', track: 'effects' },
    { op: 'replace', item: 'i3', source: 'a2' },
    { op: 'overflow', item: 'i3', fix: 'moveEarlier' },
  ])
  expect(play().sounds).toMatchObject([
    { track: 'dialogue', start: 12, frames: 48 },
    { track: 'effects', start: 48, frames: 96, source: { name: '风铃' } },
  ])
})

it.each([
  { action: 'source-relative imports', operation: { op: 'import', item: 'i2', text: '00:01.500 --> 00:02.000\n听风' } },
  { action: 'trim-relative local transcription', operation: transcribe },
])('maps $action to the same words of a trimmed voice and skips duplicates', async ({ operation }) => {
  const { edit, play, routes, call } = await editing()
  await edit([voice])
  routes.transcribeFilmSound = ({ cut, language, soundId }, _job, { principal }) => {
    const sound = cut.sounds.find(({ id }) => id === soundId)
    if (principal?.kind !== 'agent' || language !== 'zh' || sound?.inFrame !== 24 || sound.frames !== 48) throw new Error('wrong fragment')
    return cue
  }
  const importCues = () => call(tool, { operations: [operation] })
  expect((await importCues()).isError).not.toBe(true)
  expect((await importCues()).text).toContain('已有 1 条')
  expect(play().captions).toMatchObject([{ start: 24, frames: 12, text: '听风', review: true, soundId: play().sounds[0]!.id }])
})

it.each([
  { options: { own: false }, why: 'own' },
  { options: { tier: 'edit' as const }, why: 'run' },
])('requires $why for transcription even in bypass and does not commit other edits', async ({ options, why }) => {
  const { edit, call, routes, play } = await editing()
  await edit([voice])
  let started = false
  routes.transcribeFilmSound = () => {
    started = true
    return cue
  }
  const result = await call(tool, { operations: [caption, transcribe] }, { ...options, mode: 'bypass' })
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining(why) })
  expect(result.text).toContain('import')
  expect(started).toBe(false)
  expect(play().captions).toEqual([])
})

it('asks before a transcription that needs FFmpeg, not before adding its voice', async () => {
  const { edit, call, render, routes, play, session } = await editing()
  Object.assign(render, { missing: async () => ({ name: 'FFmpeg' }) })
  expect((await edit([voice])).isError).not.toBe(true)
  let started = false
  routes.transcribeFilmSound = () => {
    started = true
    return cue
  }
  const response = await call(tool, { operations: [transcribe] })
  expect(response.text).toMatch(/q\d+/)
  expect(session.questions!.pending()[0]!.lines[0]!.facts.join(' ')).toContain('FFmpeg')
  expect(started).toBe(false)
  expect(play().captions).toEqual([])
})

it('cancels only the job of this caller on stop, and does not write an answer that came back late', async () => {
  const { edit, call, play, routes } = await editing()
  await edit([voice])
  const stop = new AbortController()
  const cancelled: string[] = []
  let started = ''
  routes.cancelFilm = (job, { principal }) => {
    cancelled.push(`${principal?.id}/${job}`)
  }
  routes.transcribeFilmSound = (_request, job, { principal }) => {
    started = `${principal?.id}/${job}`
    stop.abort()
    return cue
  }
  const result = await call(tool, { operations: [caption, transcribe] }, { signal: stop.signal })
  expect(started).toMatch(/^film\/.+/u)
  expect(cancelled).toEqual([started])
  expect(result.isError).toBe(true)
  expect(play().captions).toEqual([])
})

it('marks the actual voice and keeps its transcript when somebody moves an unrelated card', async () => {
  const { edit, call, routes, session, play, live } = await editing()
  await edit([voice])
  const sound = play().sounds[0]!
  const card = Object.values(session.bus.document.nodes).find(({ type }) => type === 'note')!
  let piece: string | undefined
  routes.transcribeFilmSound = () => {
    piece = live.list().find(({ actor }) => actor === 'external:film')?.step?.target?.piece
    const moves = [{ id: card.id, position: { x: 12, y: 24 } }]
    const result = session.execute({ command: 'node.move', args: { moves } }, undefined)
    if (!result.ok) throw new Error(result.message)
    return cue
  }
  const result = await call(tool, { operations: [transcribe] })
  expect(piece).toBe(sound.id)
  expect(result.isError).not.toBe(true)
  expect(play().captions).toMatchObject([{ text: '听风', start: 24, soundId: sound.id }])
  expect(session.bus.document.nodes[card.id]?.position).toEqual({ x: 12, y: 24 })
})

it('discards a transcript when the person has edited the saved cut while it was running', async () => {
  const { edit, call, routes, session, play } = await editing()
  await edit([voice])
  routes.transcribeFilmSound = () => {
    const { nodes } = session.bus.document
    const { film } = readFilm(nodes)
    const episode = film.episodes[0]!
    const next = replaceEpisode(film, { ...episode, cuts: episode.cuts.map((cut) => ({ ...cut, name: '第二轮' })) })
    session.execute({ command: 'film.save', args: filmEdit(film, next, nodes, 2) }, undefined)
    return cue
  }
  const result = await call(tool, { operations: [transcribe] })
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
  expect(play()).toMatchObject({ name: '第二轮', captions: [] })
})

it.each([
  { operation: { op: 'caption', text: '雾', start: 142, frames: 3 }, why: '画面范围', next: 'edit_cut' },
  { operation: { op: 'import', text: 'not a cue' }, why: '时间格式', next: 'read_film' },
  { operation: { op: 'mix', item: 'i2', fadeIn: 49 }, why: '淡入', next: 'read_film' },
  { operation: { op: 'mix', item: 'i2', track: 'music' }, why: '锁定', next: 'edit_cut', lock: 'music' },
  { operation: { op: 'move', item: 'i2', start: 5 }, why: '锁定', next: 'edit_cut', lock: 'dialogue' },
  { operation: { op: 'script' }, why: '锁定', next: 'edit_cut', lock: 'captions' },
  { operation: { op: 'split', item: 'i2', at: 1 }, why: '字幕片段', next: 'read_film' },
])('refuses $operation.op ($why) with a next step and no partial save', async ({ operation, next, why, lock }) => {
  const { edit, call, session, play } = await editing()
  await edit([voice])
  if (lock) await call('edit_cut', { operations: [{ op: 'track', track: lock, locked: true }] })
  const before = play()
  const revision = session.bus.rev
  const result = await edit([{ op: 'sound', source: 'a2', track: 'effects', start: 0 }, operation])
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining(why) })
  expect(result.text).toContain(next)
  expect(session.bus.rev).toBe(revision)
  expect(play()).toEqual(before)
})
