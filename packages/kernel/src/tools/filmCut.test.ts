import { expect, it } from 'vitest'
import { card, file } from '../fakeFilm'
import { replying } from '../fixtures/decided'
import { filmTools } from '../fixtures/filmTools'
import { pictureClip } from '../shared/assemble'
import { filmEdit, readFilm, type Material } from '../shared/film'
import { followCut } from '../shared/followCut'
import { IMAGE, NOTHING_OFFERED } from '../shared/image'
import type { StoryShot } from '../shared/story'
import { playedCut, type FilmSource, type StoredCut } from '../shared/timeline'

const video: FilmSource = { asset: `${'a'.repeat(64)}.mp4`, name: '石阶', kind: 'video', duration: 6 }
const still: FilmSource = { asset: `${'b'.repeat(64)}.png`, name: '纸灯', kind: 'image' }
const material = (source: FilmSource, index: number): Material => ({
  id: `file-${index}`,
  source,
  tags: [],
  origin: '',
  collection: '',
  created: index,
})
const shot = (id: string, number: string, duration: string): StoryShot => ({
  id,
  number,
  duration,
  action: '镜头越过长廊',
  source: '',
  people: '',
  scene: '',
  sound: '',
  references: '',
  imageIds: [],
})

async function cutting(firstId = 'steps', layers?: Partial<StoredCut>) {
  const tools = await filmTools()
  const { session, call } = tools
  const { nodes } = session.bus.document
  const { film } = readFilm(nodes)
  const shots = [shot(firstId, '01', '2s'), shot('door', '02', '3s')]
  const episode = { ...film.episodes[0]!, story: { title: '', script: '', shots } }
  if (layers) episode.cuts = [{ ...episode.cuts[0]!, ...layers }]
  const args = filmEdit(film, { ...film, episodes: [episode], materials: [video, still].map(material) }, nodes, 1)
  const saved = session.execute({ command: 'film.save', args }, undefined)
  if (!saved.ok) throw new Error(saved.message)
  const read = await call('read_film')
  if (read.isError) throw new Error(read.text)
  const current = () => readFilm(session.bus.document.nodes).film.episodes[0]!
  const cut = (index = 0) => {
    const first = current()
    return followCut(session.bus.document, first, first.cuts[index]!, NOTHING_OFFERED)
  }
  const edit = (operations: object[]) => call('edit_cut', { operations }, { tier: 'edit', own: false, turn: 'edit' })
  return { ...tools, current, cut, edit }
}

it.each([
  {
    action: 'trims, splits and reorders without changing the shots',
    operations: [
      { op: 'trim', item: 'i1', frames: 24 },
      { op: 'split', item: 'i2', at: 12 },
      { op: 'move', item: 'i1', to: 2 },
    ],
    expected: {
      clips: [
        { shotId: 'door', frames: 12 },
        { shotId: 'door', frames: 60 },
        { shotId: 'steps', frames: 24 },
      ],
    },
  },
  {
    action: 'rolls a cut and slides the middle clip without lengthening the whole',
    operations: [
      { op: 'place', source: 'a2', to: 1, frames: 24 },
      { op: 'move', item: 'i2', to: 1 },
      { op: 'roll', item: 'i1', frames: 4 },
      { op: 'slide', item: 'i2', frames: 3 },
    ],
    expected: { clips: [{ shotId: 'steps', frames: 55 }, { shotId: 'door', frames: 68 }, { frames: 21 }] },
  },
  {
    action: 'releases a fixed version so its shot will provide the next take',
    operations: [
      { op: 'replace', item: 'i2', source: 'a1' },
      { op: 'followShot', item: 'i2' },
      { op: 'trim', item: 'i1', frames: 30 },
    ],
    expected: { clips: [{ frames: 30 }, { shotId: 'door', follows: true }] },
  },
  {
    action: 'keeps the requested source window when retiming a replacement take',
    operations: [
      { op: 'replace', item: 'i1', source: 'a1' },
      { op: 'trim', item: 'i1', inFrame: 12, outFrame: 36 },
      { op: 'speed', item: 'i1', speed: 2 },
      { op: 'slip', item: 'i1', frames: 1 },
      { op: 'mix', item: 'i1', volume: 0.4 },
    ],
    expected: { clips: [{ source: video, inFrame: 13, frames: 12, speed: 2, volume: 0.4 }, { shotId: 'door' }] },
  },
  {
    action: 'inserts a still, sets the crop and dissolves into the following shot',
    operations: [
      { op: 'place', source: 'm2', to: 1, frames: 22 },
      { op: 'picture', item: 'i1', zoom: 1.4, panX: -0.2, panY: 0.8 },
      { op: 'transition', item: 'i2', transition: 'dissolve' },
    ],
    expected: {
      clips: [
        { zoom: 1.4, panX: -0.2, panY: 0.8 },
        { source: still, frames: 22 },
        { transition: 'dissolve', transitionFrames: 12 },
      ],
    },
  },
  {
    action: 'changes rate before applying a fade and setting track controls',
    operations: [
      { op: 'settings', width: 320, height: 180, fps: 8 },
      { op: 'transition', item: 'i2', transition: 'fade' },
      { op: 'track', track: 'music', locked: true, solo: true, muted: true, sync: true },
    ],
    expected: {
      width: 320,
      height: 180,
      fps: 8,
      clips: [{ frames: 16 }, { frames: 24, transition: 'fade', transitionFrames: 4 }],
      locked: ['music'],
      solo: ['music'],
      muted: ['music'],
      sync: expect.arrayContaining(['music']),
    },
  },
  {
    action: 'removes a shot and explicitly takes it again without bringing back the excluded one',
    operations: [
      { op: 'exclude', item: 'i1', excluded: true },
      { op: 'remove', item: 'i2' },
      { op: 'take', shots: ['h2'] },
    ],
    expected: {
      clips: [
        { shotId: 'steps', excluded: true },
        { shotId: 'door', frames: 72 },
      ],
    },
  },
])('edit_cut $action as one undoable edit with edit scope', async ({ operations, expected }) => {
  const { edit, cut, session, current } = await cutting()
  const before = current()
  const rev = session.bus.rev
  expect(await edit(operations)).not.toHaveProperty('isError', true)
  expect(cut()).toMatchObject(expected)
  expect(session.bus.rev).toBe(rev + 1)
  expect(session.bus.undoTurn('edit', { actor: 'user' })).toMatchObject({ ok: true })
  expect(current()).toEqual(before)
})

it('refuses a real shot UUID rather than treating it as a number or resolved handle', async () => {
  const id = 'bdf047a5-47c2-4865-85b1-a7e59e5f4bec'
  const { edit, cut, session } = await cutting(id)
  const rev = session.bus.rev
  const take = (shot: string) => edit([{ op: 'take', shots: [shot] }])
  const refused = await take(id)
  expect(refused).toMatchObject({ isError: true, text: expect.stringMatching(/handle|read_film/i) })
  expect(session.bus.rev).toBe(rev)
  expect((await take('01')).isError).not.toBe(true)
  expect(cut().clips.map(({ shotId }) => shotId)).toEqual([id, id, 'door'])
})

it('copies the chosen version without moving the page, and binds an opinion to the copied picture', async () => {
  const { session, call, current, cut } = await cutting()
  const original = cut()
  const copy = await call('edit_cut', {
    copy: '长廊副本',
    operations: [{ op: 'review', at: 55, text: '保留脚步声', assignee: '录音' }],
  })
  expect(JSON.parse(copy.text)).toMatchObject({ cut: 'c2', copiedFrom: 'c1', reviews: ['w1'] })
  const revision = session.bus.rev
  const result = await call('edit_cut', {
    cut: 'c2',
    operations: [
      { op: 'rename', name: '  夜间  ', language: 'zh' },
      { op: 'move', item: 'i2', to: 0 },
      { op: 'status', review: 'w1', status: 'approved' },
    ],
  })
  expect(result.isError).not.toBe(true)
  expect(session.bus.rev).toBe(revision + 1)
  expect(cut()).toEqual(original)
  expect(cut(1)).toMatchObject({ name: '夜间', language: 'zh', clips: [{ shotId: 'door' }, { shotId: 'steps' }] })
  expect(current().reviews).toMatchObject([{ text: '保留脚步声', assignee: '录音', status: 'approved', clip: { shot: 'door' } }])
  expect(JSON.parse((await call('read_film')).text)).toMatchObject({ cut: 'c1', timeline: { reviews: [] } })
  const copied = JSON.parse((await call('read_film', { cut: 'c2' })).text)
  expect(copied.timeline.reviews).toMatchObject([{ frame: 7, status: 'approved' }])
})

it('reports changed picture and caption intervals in playback order without reordering the caption handles on a copy', async () => {
  const { call } = await filmTools()
  await call('read_film')
  const shots = [1, 2, 3, 4].map((seconds) => ({
    op: 'add',
    number: seconds,
    seconds,
    action: '放风筝',
    sound: `孩子：第${seconds}棵树`,
  }))
  await call('edit_shots', { operations: shots })
  await call('edit_captions_and_sound', { operations: [{ op: 'script' }] })
  const result = await call('edit_cut', { copy: '换序版', operations: [{ op: 'move', item: 'i3', to: 1 }] })
  const { clips, captions, notes } = JSON.parse(result.text)
  expect(clips).toEqual(['i1', 'i3', 'i2', 'i4'])
  expect(captions).toEqual(['i5', 'i6', 'i7', 'i8'])
  const note = notes.join('\n')
  expect(note).toMatch(/captions.*播放顺序/u)
  expect(note).toMatch(/片段 i3 \[24,96\).*i2 \[96,144\)/u)
  expect(note).toMatch(/字幕 i7 \[24,96\).*i6 \[96,144\)/u)
  expect(note).not.toMatch(/i[1458]\b|棵树/u)
})

it.each([
  { sync: true, timing: /字幕 i4 \[0,72\).*i3 \[96,108\)/u },
  { sync: false, timing: /字幕帧区间未变/u },
])('reports hand-timed cues and keeps applicable trim advice after a reorder (caption sync: $sync)', async ({ sync, timing }) => {
  const { call, edit } = await cutting()
  await call('edit_captions_and_sound', {
    operations: [
      { op: 'caption', start: 12, frames: 12, text: '听风' },
      { op: 'caption', start: 48, frames: 72, text: '回家' },
    ],
  })
  const result = await edit([
    { op: 'track', track: 'captions', sync },
    { op: 'move', item: 'i2', to: 0 },
    { op: 'trim', item: 'i2', frames: 84 },
  ])
  const note = JSON.parse(result.text).notes.join('\n')
  expect(note).toMatch(/片段 i2 \[0,84\).*i1 \[84,132\)/u)
  expect(note).toMatch(timing)
  expect(note.includes('edit_captions_and_sound')).toBe(sync)
})

it('flags the actual intervals of captions partly or wholly beyond the picture after a reorder and trim', async () => {
  const { call, edit } = await cutting()
  await edit([
    { op: 'trim', item: 'i1', frames: 24 },
    { op: 'trim', item: 'i2', frames: 24 },
    { op: 'place', source: 'a2', frames: 24 },
  ])
  await call('edit_captions_and_sound', {
    operations: [
      { op: 'caption', start: 0, frames: 12, text: '听风' },
      { op: 'caption', start: 40, frames: 8, text: '回家' },
      { op: 'caption', start: 32, frames: 8, text: '快走' },
    ],
  })
  const result = await edit([
    { op: 'move', item: 'i2', to: 2 },
    { op: 'trim', item: 'i2', frames: 12 },
  ])
  const { frames, notes } = JSON.parse(result.text)
  expect(frames).toBe(60)
  const note = notes.join('\n')
  expect(note).toContain('i6 [56,64)（超出画面）')
  expect(note).toContain('i5 [64,72)（超出画面）')
  expect(note).not.toMatch(/未变|edit_captions_and_sound/u)
})

it('offers an optional trim of just the full-clip captions that lost alignment on a copy', async () => {
  const { call, session } = await filmTools()
  await call('read_film')
  const shots = Array.from({ length: 6 }, (_, i) => ({
    op: 'add',
    number: i + 1,
    seconds: 6,
    action: '放风筝',
    sound: `孩子：风筝飞到第${i + 1}棵树了`,
  }))
  await call('edit_shots', { operations: shots })
  await call('edit_cut', { operations: [{ op: 'settings', fps: 8 }] })
  await call('edit_captions_and_sound', { operations: [{ op: 'script' }] })
  const cuts = () => readFilm(session.bus.document.nodes).film.episodes[0]!.cuts
  const original = cuts()[0]!
  const copy = await call('edit_cut', {
    cut: 'c1',
    copy: '节奏版',
    operations: [
      { op: 'trim', item: 'i4', frames: 32 },
      { op: 'trim', item: 'i3', frames: 64 },
    ],
  })
  const { cut, notes } = JSON.parse(copy.text)
  expect(cut).toBe('c2')
  expect(cuts()[1]!.captions).toEqual(original.captions)
  const note = notes.join('\n')
  expect(note).toMatch(/i3 64 帧.*i9 48 帧/u)
  expect(note).toMatch(/i4 32 帧.*i10 48 帧/u)
  expect(note).not.toContain('风筝')
  const fix = JSON.parse(note.match(/edit_captions_and_sound (\{.*\})/u)[1])
  expect(fix.cut).toBe(cut)
  expect(fix.operations).toHaveLength(2)
  expect((await call('edit_captions_and_sound', fix)).isError).not.toBe(true)
  expect(cuts()[0]).toEqual(original)
  expect(cuts()[1]!.captions).toEqual(original.captions.map((line, i) => ({ ...line, frames: [48, 48, 64, 32, 48, 48][i] })))
})

it.each([
  { why: 'the trim was undone', last: { op: 'trim', item: 'i1', frames: 48 } },
  { why: 'the caption no longer starts with the clip', last: { op: 'trim', item: 'i1', edge: 'start', frames: 36 } },
  { why: 'the clip was split', last: { op: 'split', item: 'i1', at: 12 } },
  { why: 'the clip was excluded', last: { op: 'exclude', item: 'i1', excluded: true } },
  { why: 'the clip was removed', last: { op: 'remove', item: 'i1' } },
  { why: 'captions are hidden', last: { op: 'track', track: 'captions', muted: true } },
  { why: 'captions are locked', last: { op: 'track', track: 'captions', locked: true } },
])('does not offer to trim a caption when $why at the end of the batch', async ({ last }) => {
  const { call, edit } = await cutting()
  await call('edit_captions_and_sound', { operations: [{ op: 'caption', start: 0, frames: 48, text: '听风' }] })
  const result = await edit([{ op: 'trim', item: 'i1', frames: 24 }, last])
  expect(JSON.parse(result.text).notes).toEqual([])
})

it('leaves hand-timed lines and captions tied to sound out of picture trim suggestions', async () => {
  const { call, edit, routes } = await cutting()
  routes.filmHasSound = () => true
  const detached = await edit([
    { op: 'replace', item: 'i1', source: 'a1' },
    { op: 'detach', item: 'i1' },
  ])
  const [sound] = JSON.parse(detached.text).sounds
  const added = await call('edit_captions_and_sound', {
    operations: [
      { op: 'caption', start: 0, frames: 48, text: '说话', sound },
      { op: 'caption', start: 0, frames: 36, text: '短句' },
      { op: 'caption', start: 12, frames: 48, text: '晚一点' },
    ],
  })
  expect(added.isError).not.toBe(true)
  expect(JSON.parse((await edit([{ op: 'trim', item: 'i1', frames: 72 }])).text).notes).toEqual([])
})

it.each([
  { others: [[48, 72]], safe: false },
  { others: [[71, 1]], safe: false },
  { others: [[72, 48]], safe: true },
  { others: [[12, 36]], safe: true },
  {
    others: [
      [72, 48],
      [30, 12],
      [16, 40],
    ],
    safe: false,
  },
])('only suggests extending a caption into free frames with other cues at $others', async ({ others, safe }) => {
  const { call, edit } = await cutting()
  await call('edit_captions_and_sound', {
    operations: [
      { op: 'caption', start: 0, frames: 48, text: '听风' },
      ...others.map(([start, frames]) => ({ op: 'caption', start, frames, text: '回家' })),
    ],
  })
  const result = await edit([
    { op: 'track', track: 'captions', sync: false },
    { op: 'trim', item: 'i1', frames: 72 },
  ])
  const note = JSON.parse(result.text).notes.join('\n')
  expect(note).toMatch(/i1 72 帧.*i3 48 帧/u)
  expect(note.includes('edit_captions_and_sound')).toBe(safe)
})

it('keeps imported lines pending review when applying the suggested trims to other captions', async () => {
  const { call, edit, cut } = await cutting()
  await call('edit_captions_and_sound', {
    operations: [
      { op: 'import', text: '00:00:00,000 --> 00:00:02,000\n听风' },
      { op: 'caption', start: 48, frames: 72, text: '回家' },
    ],
  })
  const result = await edit([
    { op: 'trim', item: 'i1', frames: 24 },
    { op: 'trim', item: 'i2', frames: 36 },
  ])
  const note = JSON.parse(result.text).notes.join('\n')
  await call('edit_captions_and_sound', JSON.parse(note.match(/edit_captions_and_sound (\{.*\})/u)[1]))
  expect(cut().captions).toMatchObject([{ frames: 48, review: true }, { frames: 36 }])
})

it('keeps all caption handles in a readable receipt when trim suggestions would exceed the text limit', async () => {
  const { call, edit } = await cutting()
  const text = '00:00,000 --> 00:02,000\n风\n\n'.repeat(1100)
  await call('edit_captions_and_sound', { operations: [{ op: 'import', text }] })
  const result = await edit([{ op: 'trim', item: 'i1', frames: 24 }])
  expect(JSON.parse(result.text).captions).toHaveLength(1100)
})

it('keeps the trim advice and points to the copy when thousands of moved cues cannot fit in the receipt', async () => {
  const { call } = await cutting()
  const text = '00:00,250 --> 00:00,500\n风\n\n'.repeat(3000)
  await call('edit_captions_and_sound', {
    operations: [
      { op: 'caption', start: 48, frames: 72, text: '回家' },
      { op: 'import', text },
    ],
  })
  const result = await call('edit_cut', {
    copy: '换序版',
    operations: [
      { op: 'move', item: 'i2', to: 0 },
      { op: 'trim', item: 'i2', frames: 48 },
    ],
  })
  const { captions, notes } = JSON.parse(result.text)
  expect(captions).toHaveLength(3001)
  const note = notes.join('\n')
  expect(note).toMatch(/edit_captions_and_sound .*"item":"i3","frames":48/u)
  expect(note).toContain('read_film {"cut":"c2","parts":["cut"]}')
})

it('returns to the storyboard only in the selected cut and restores the previous edit on undo', async () => {
  const { edit, call, cut, session } = await cutting()
  await edit([
    { op: 'remove', item: 'i1' },
    { op: 'place', source: 'a2' },
  ])
  const before = cut()
  expect(before.clips[0]!.shotId).toBe('door')
  const result = await call('edit_cut', { operations: [{ op: 'follow' }] }, { turn: 'follow' })
  expect(result.isError).not.toBe(true)
  expect(cut()).toMatchObject({ follows: true, clips: [{ shotId: 'steps' }, { shotId: 'door' }] })
  expect(session.bus.undoTurn('follow', { actor: 'user' })).toMatchObject({ ok: true })
  expect(cut()).toEqual(before)
})

it.each([false, true])('requires this agent to reread a new take before replacing it (lock first: %s)', async (lock) => {
  const { call, cut, edit, session } = await cutting()
  const { type, position, params } = card('stairs', [file('c'), file('d')], 'steps')
  expect(session.execute({ command: 'node.create', args: { type, position, params } }, undefined)).toMatchObject({ ok: true })
  const read = () => call('read_film', { parts: ['cut'] })
  expect((await read()).isError).not.toBe(true)
  const args = { id: cut().clips[0]!.source!.nodeId, index: 0 }
  expect(session.execute({ command: 'image.setCurrent', args }, undefined)).toMatchObject({ ok: true })

  // A trim, another agent's read and a read of the script show this agent no new picture.
  expect((await edit([{ op: 'trim', item: 'i1', frames: 36 }])).isError).not.toBe(true)
  expect((await call('read_film', {}, { actor: 'agent:builtin' })).isError).not.toBe(true)
  expect((await call('read_film', { parts: ['script'] })).isError).not.toBe(true)
  const before = cut()
  expect(before.clips[0]).toMatchObject({ frames: 36, source: { asset: file('c') } })
  const replace = () =>
    edit([
      { op: 'rename', name: '夜景' },
      ...(lock ? [{ op: 'lockVersion', item: 'i1' }] : []),
      { op: 'replace', item: 'i1', source: 'm2' },
    ])
  expect(await replace()).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
  expect(cut()).toEqual(before)
  expect((await read()).isError).not.toBe(true)
  expect((await replace()).isError).not.toBe(true)
  expect(cut().clips[0]?.source).toEqual(still)
})

it('uses the picture currently shown by a canvas card even when it is not a shot card', async () => {
  const { session, call, edit, cut } = await cutting()
  const asset = `${'c'.repeat(64)}.png`
  const params = { name: '云间', recipe: null, results: [{ asset, width: 80, height: 40 }], current: 0, size: 100, steps: [], outputs: {} }
  const added = session.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } }, undefined)
  if (!added.ok) throw new Error(added.message)
  const source = (await call('look')).text.split(' ').at(-1)
  expect((await edit([{ op: 'place', source }])).isError).not.toBe(true)
  expect(cut().clips.at(-1)).toMatchObject({ source: { name: '云间', asset }, frames: 72 })
})

it('trims beyond either end of the old source window, keeping detached audio and the next clip’s captions in sync', async () => {
  const { call, edit, cut, routes } = await cutting()
  routes.filmHasSound = () => true
  await edit([
    { op: 'replace', item: 'i1', source: 'a1' },
    { op: 'detach', item: 'i1' },
  ])
  await call('edit_captions_and_sound', { operations: [{ op: 'caption', start: 52, frames: 12, text: '木门轻响' }] })
  for (const [inFrame, outFrame] of [
    [72, 96],
    [6, 18],
  ] as const) {
    const result = await edit([{ op: 'trim', item: 'i1', inFrame, outFrame }])
    expect(result.isError).not.toBe(true)
    const frames = outFrame - inFrame
    expect(playedCut(cut())).toMatchObject({
      clips: [{ inFrame, frames }, { start: frames }],
      sounds: [{ start: 0, inFrame, frames }],
      captions: [{ start: frames + 4, text: '木门轻响' }],
    })
  }
})

it('refuses to transcribe the saved audio after a half-frame change to its source in the same batch', async () => {
  const { call, edit, routes } = await cutting()
  routes.filmHasSound = () => true
  const result = await edit([
    { op: 'replace', item: 'i1', source: 'a1' },
    { op: 'speed', item: 'i1', speed: 0.5 },
    { op: 'detach', item: 'i1' },
  ])
  const [item] = JSON.parse(result.text).sounds
  const batch = await call('edit_captions_and_sound', {
    operations: [
      { op: 'trim', item, start: 1, frames: 96 },
      { op: 'transcribe', item },
    ],
  })
  expect(batch).toMatchObject({ isError: true, text: expect.stringContaining('请先单独保存') })
})

it('keeps a probe on its clip across an unrelated canvas edit', async () => {
  const { edit, cut, routes, session, live } = await cutting()
  let piece: string | undefined
  routes.filmHasSound = () => {
    piece = live.list().find(({ actor }) => actor === 'external:film')?.step?.target?.piece
    const result = session.execute(
      { command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '鼓点' } } },
      undefined,
    )
    if (!result.ok) throw new Error(result.message)
    return true
  }
  const result = await edit([
    { op: 'replace', item: 'i1', source: 'a1' },
    { op: 'detach', item: 'i1' },
  ])
  expect(piece).toBe('steps')
  expect(result.isError).not.toBe(true)
  expect(playedCut(cut()).sounds).toMatchObject([{ source: video }])
})

it.each([false, true])(
  'a page reporting the cut during a probe only cancels the edit if it switched cuts (switched: %s)',
  async (switched) => {
    const { call, edit, cut, current, views, routes } = await cutting()
    await call('edit_cut', { copy: '副本' })
    await call('read_film')
    const episode = current()
    const before = cut()
    routes.filmHasSound = () => {
      views.report('owner', {
        focused: true,
        viewport: { x: 0, y: 0, width: 500, height: 500, zoom: 1 },
        selection: [],
        film: { episode: episode.id, cuts: { [episode.id]: episode.cuts[switched ? 1 : 0]!.id } },
      })
      return true
    }
    const result = await edit([
      { op: 'replace', item: 'i1', source: 'm1' },
      { op: 'detach', item: 'i1' },
    ])
    expect(!!result.isError).toBe(switched)
    const detached = expect.objectContaining({ sounds: [expect.objectContaining({ source: video })] })
    expect(playedCut(cut())).toEqual(switched ? playedCut(before) : detached)
  },
)

it('does not detach a probed take if its selected material was replaced without changing the cut', async () => {
  const { edit, cut, routes, session } = await cutting()
  const before = cut()
  routes.filmHasSound = () => {
    const { nodes } = session.bus.document
    const { film } = readFilm(nodes)
    const materials = film.materials.map((item, i) => (i === 0 ? { ...item, source: still } : item))
    const result = session.execute({ command: 'film.save', args: filmEdit(film, { ...film, materials }, nodes, 2) }, undefined)
    if (!result.ok) throw new Error(result.message)
    return true
  }
  const result = await edit([
    { op: 'replace', item: 'i1', source: 'm1' },
    { op: 'detach', item: 'i1' },
  ])
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
  expect(cut()).toEqual(before)
})

it('asks before downloading FFmpeg for detachment and leaves ordinary editing out of that question', async () => {
  const { edit, cut, session, routes, render } = await cutting()
  Object.assign(render, { missing: async () => ({ name: 'FFmpeg' }) })
  let probes = 0
  routes.filmHasSound = (asset) => {
    probes++
    return asset === video.asset
  }
  await edit([{ op: 'replace', item: 'i1', source: 'a1' }])
  expect(cut().clips[0]!.source).toEqual(video)
  const detach = () => edit([{ op: 'detach', item: 'i1' }])
  expect((await detach()).text).toMatch(/q\d+/)
  expect(probes).toBe(0)
  const [waiting] = session.questions!.pending()
  expect(waiting!.lines[0]!.facts.join(' ')).toContain('FFmpeg')
  await session.questions!.answer(waiting!.id, replying(waiting!.lines, true), { account: waiting!.account, admin: true })
  const result = await detach()
  expect(result.isError).not.toBe(true)
  const [item] = JSON.parse(result.text).sounds
  await edit([{ op: 'mix', item, volume: 0.6, fadeOut: 5 }])
  expect(playedCut(cut())).toMatchObject({
    clips: [{ volume: 0 }, { shotId: 'door' }],
    sounds: [{ source: video, frames: 48, volume: 0.6, fadeOut: 5 }],
  })
})

const overlay = { ...pictureClip('lamp', 24, still), source: still, start: 0, lane: 1 }
const adjustment = { id: 'mist', name: '雾', start: 0, frames: 12, effects: [{ type: 'blur' as const, amount: 0.4 }] }
const marker = { id: 'bell', kind: 'marker' as const, name: '铃声', start: 9, frames: 1 }
const link = { id: 'intro', part: 'intro' as const, source: 'other', sourceCut: 'rough', stamp: 'x'.repeat(43), items: ['opening'] }

it('keeps the positions of overlays, adjustment layers and markers when changing the project clock', async () => {
  const { edit, cut } = await cutting('steps', {
    overlays: [{ ...overlay, start: 240 }],
    adjustments: [adjustment],
    chapters: [marker],
  })
  expect((await edit([{ op: 'settings', fps: 48 }])).isError).not.toBe(true)
  expect(cut()).toMatchObject({
    fps: 48,
    overlays: [{ start: 480, frames: overlay.frames * 2 }],
    adjustments: [{ frames: 24 }],
    chapters: [{ start: 18 }],
  })
})

it.each([
  { operation: { op: 'split', item: 'i1', at: 48 }, why: '切点', next: 'read_film' },
  { operation: { op: 'transition', item: 'i1', transition: 'dissolve' }, why: '叠化', next: 'read_film' },
  { operation: { op: 'move', item: 'i1', to: 2 }, why: '排序位置', next: 'read_film' },
  { operation: { op: 'place', source: 'a1', inFrame: 141, frames: 12 }, why: '余量', next: 'read_film' },
  { operation: { op: 'detach', item: 'i1' }, why: '原声', next: 'read_film' },
  { operation: { op: 'trim', item: 'i1', frames: 12 }, why: '锁定', next: 'edit_cut', lock: 'picture' },
  { operation: { op: 'follow' }, why: '解锁', next: 'edit_cut', lock: 'captions' },
  { operation: { op: 'follow' }, why: '叠加画面', next: 'read_film', layers: { overlays: [overlay] } },
  { operation: { op: 'follow' }, why: '调整图层', next: 'read_film', layers: { adjustments: [adjustment] } },
  { operation: { op: 'follow' }, why: '章节或标记', next: 'read_film', layers: { chapters: [marker] } },
  { operation: { op: 'follow' }, why: '模板关联', next: 'read_film', layers: { templateLinks: [link] } },
  { operation: { op: 'settings', fps: 30 }, why: '解锁', next: 'edit_cut', lock: 'music' },
  { operation: { op: 'settings', fps: 48 }, why: '章节或标记', next: 'read_film', layers: { chapters: [marker] } },
])('refuses $operation.op with a next step and saves none of the batch ($why)', async ({ operation, why, next, lock, layers }) => {
  const { edit, current, session } = await cutting('steps', layers)
  const before = current()
  const rev = session.bus.rev
  const result = await edit([{ op: 'rename', name: '不应保留' }, ...(lock ? [{ op: 'track', track: lock, locked: true }] : []), operation])
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining(why) })
  expect(result.text).toContain(next)
  expect(session.bus.rev).toBe(rev)
  expect(current()).toEqual(before)
})
