import { expect, it, vi } from 'vitest'
import { card, file, shot } from '../fakeFilm'
import { replying } from '../fixtures/decided'
import { filmTools } from '../fixtures/filmTools'
import { emptyEpisode, filmEdit, readFilm, replaceEpisode, type Episode, type Film } from '../shared/film'
import { boardClips, type StoredCut } from '../shared/timeline'
import type { Session } from '../session'
import { MAX_TEXT } from './dispatcher'

function person(session: Session, change: (film: Film, first: Episode) => Film) {
  const { nodes } = session.bus.document
  const { film } = readFilm(nodes)
  const args = filmEdit(film, change(film, film.episodes[0]!), nodes, Date.now())
  const result = session.execute({ command: 'film.save', args }, undefined)
  if (!result.ok) throw new Error(result.message)
}

const put = (text: string) => ({ operations: [{ op: 'put', text }] })
const editCut = { operations: [{ op: 'rename', name: '落日' }] }
const read = (session: Session) => readFilm(session.bus.document.nodes).film.episodes[0]!

async function roughCut(sound: string, changes: Partial<StoredCut> = {}, frames = 48) {
  const { call, session } = await filmTools()
  const asset = await session.project.putAsset(Buffer.from('89504e47', 'hex'))
  const source = { kind: 'image' as const, name: '渡口', asset }
  const clips = boardClips([
    { id: 'pier', frames },
    { id: 'boat', frames },
  ]).map((clip) => ({ ...clip, source }))
  const shots = [shot('pier', { sound }), shot('boat', { sound: '船长：开船了' })]
  person(session, (film, e) => {
    const cut = { ...e.cuts[0]!, clips: [clips[0]!, { ...clips[1]!, excluded: true }], ...changes }
    return replaceEpisode(film, { ...e, story: { ...e.story, script: '船驶出港口。', shots }, cuts: [cut] })
  })
  return { call, session, readCut: async (args = {}) => JSON.parse((await call('read_film', args)).text) }
}

it('offers optional shot subtitles on the named copy without changing the open cut', async () => {
  const { call, readCut } = await roughCut('音效：汽笛\n小林：（轻声）再见')
  const original = await readCut()
  const { cut } = JSON.parse((await call('edit_cut', { copy: '字幕版' })).text)
  const { acceptance, timeline } = await readCut({ cut })
  expect(acceptance).toMatchObject({ ready: 1, captions: 0 })
  expect(acceptance.next).toMatch(/如需字幕.*edit_captions_and_sound.*script.*直接导出/u)
  expect(acceptance.reason).toBeUndefined()
  expect(timeline.captions).toEqual([])
  const suggested = JSON.parse(acceptance.next.match(/\{.*\}/u)[0])
  await call('edit_captions_and_sound', suggested)
  const after = await readCut({ cut })
  expect(after.timeline.captions).toMatchObject([{ text: '再见' }])
  expect(after.acceptance.next).not.toContain('edit_captions_and_sound')
  expect((await readCut()).timeline).toEqual(original.timeline)
})

it('does not offer or authorize a subtitle edit after reading only the shots', async () => {
  const { call, readCut } = await roughCut('小林：再见')
  const { acceptance, cut } = await readCut({ parts: ['shots'] })
  expect(acceptance.next).toBe('导出当前剪辑并等待文件保存')
  const edit = await call('edit_captions_and_sound', { cut, operations: [{ op: 'script' }] })
  expect(edit).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
  expect((await readCut()).acceptance.next).toContain('edit_captions_and_sound')
})

it('offers shot dialogue on a focused read only when it includes both shots and cut', async () => {
  const { readCut } = await roughCut('小林：再见')
  expect((await readCut({ parts: ['cut'] })).acceptance.next).toBe('导出当前剪辑并等待文件保存')
  expect((await readCut({ parts: ['shots', 'cut'] })).acceptance.next).toContain('edit_captions_and_sound')
})

it('withholds the subtitle edit on a check-only turn even for an editor', async () => {
  const { call } = await roughCut('小林：再见')
  const result = await call('read_film', {}, { actor: 'agent:builtin', tier: 'edit', checksOnly: true })
  expect(JSON.parse(result.text).acceptance.next).not.toContain('edit_captions_and_sound')
})

it.each<[string, Partial<StoredCut>, number?]>([
  ['音效：汽笛', {}],
  ['小林：再见\n阿良：保重', {}, 1],
  ['小林：再见', { locked: ['captions'] }],
  ['小林：再见', { muted: ['captions'] }],
])('keeps export as the next step when shot subtitles cannot play: %s %j', async (sound, changes, frames) => {
  const { readCut } = await roughCut(sound, changes, frames)
  expect((await readCut()).acceptance.next).toBe('导出当前剪辑并等待文件保存')
})

it.each(['agent:builtin', 'external:film'] as const)(
  'lets %s read the script and the shot cards with a view token, without writing',
  async (actor) => {
    const { session, call } = await filmTools()
    const script = '雾散了。'.repeat(90)
    await call('write_script', put(script))
    await call('edit_shots', {
      operations: [
        { op: 'add', number: '01', action: '小船驶出' },
        { op: 'card', shot: '01', output: 'image' },
      ],
    })
    const rev = session.bus.rev
    const get = async (args: unknown) => JSON.parse((await call('read_film', args, { tier: 'read', actor })).text)
    const short = await get({})
    expect(short.script.length).toBe(script.length)
    expect(short.script.text.length).toBeLessThan(script.length)
    expect(short).not.toHaveProperty('hint')
    expect(short).toMatchObject({
      shots: [{ id: 'h1', number: '01', action: '小船驶出', cards: ['p1'] }],
      timeline: { clips: [{ id: 'i1', shot: 'h1', start: 0 }] },
      versions: { cuts: [{ id: 'c1', open: true }] },
    })
    const all = await get({ parts: ['script'], full: true })
    expect(all.script.text).toBe(script)
    expect(all).not.toHaveProperty('timeline')
    expect(session.bus.rev).toBe(rev)
  },
)

async function filmedShot({ current = 0, sound = '小林：再见' } = {}) {
  const { session, call } = await filmTools()
  const asset = await session.project.putAsset(Buffer.from('89504e470d0a1a0a', 'hex'))
  const shots = [shot('s1', { sound })]
  person(session, (film, e) => replaceEpisode(film, { ...e, story: { ...e.story, shots } }))
  const { type, position, params } = card('boat', [asset])
  const args = { type, position, params: { ...params, current } }
  expect(session.execute({ command: 'node.create', args }, undefined)).toMatchObject({ ok: true })
  return { session, call }
}

it('does not suggest overwriting an unreadable cut with subtitles from its storyboard', async () => {
  const { session, call } = await filmedShot()
  const args = { put: [{ id: 'cut/episode-1/cut-1', params: { name: '预告片' } }], remove: [] }
  expect(session.execute({ command: 'film.save', args }, undefined)).toMatchObject({ ok: true })
  const { acceptance, cut, unreadable } = JSON.parse((await call('read_film')).text)
  expect(unreadable).toEqual(['剪辑「预告片」'])
  expect(acceptance.ready).toBe(1)
  const edit = await call('edit_captions_and_sound', { cut, operations: [{ op: 'script' }] })
  expect(edit).toMatchObject({ isError: true, text: expect.stringContaining('无法读取剪辑') })
  expect(acceptance.next).toBe('导出当前剪辑并等待文件保存')
})

it.each([
  ['小林：再见', false],
  ['小林：再见\n阿良：保重', true],
] as const)('offers subtitles on a split shot only if each line fits: %s', async (sound, fits) => {
  const { session, call } = await filmedShot({ sound })
  const clip = boardClips([{ id: 's1', frames: 6_000_000 }])[0]!
  const clips = [clip, { ...clip, id: 'second' }]
  person(session, (film, e) => replaceEpisode(film, { ...e, cuts: [{ ...e.cuts[0]!, clips }] }))
  const { acceptance, timeline } = JSON.parse((await call('read_film')).text)
  expect(timeline.frames).toBe(12_000_000)
  expect(acceptance.next.includes('edit_captions_and_sound')).toBe(fits)
  const selected = fits ? undefined : [timeline.clips[0].id]
  await call('edit_captions_and_sound', { operations: [{ op: 'script', clips: selected }] })
  const after = JSON.parse((await call('read_film')).text)
  expect(after.timeline.captions).toHaveLength(fits ? 2 : 1)
  expect(after.timeline.captions[0].frames).toBe(6_000_000)
})

it('points from an empty film bin to shot results without expanding the requested sections', async () => {
  const { session, call } = await filmedShot()
  const get = async (parts?: string[]) => JSON.parse((await call('read_film', { parts }, { tier: 'read' })).text)
  const bin = await get(['materials'])
  expect(bin.materials).toEqual([])
  expect(bin.hint).toContain('shots[].versions')
  expect(bin.hint).toContain('timeline.clips[].source')
  expect(bin.hint).toContain('["shots", "cut"]')
  expect((await get()).hint).toContain('personal library')
  expect(bin).not.toHaveProperty('shots')
  expect(bin).not.toHaveProperty('timeline')
  const view = await get(['shots', 'cut'])
  expect(view).not.toHaveProperty('hint')
  expect(view.shots[0].versions[0].asset).toBe(view.timeline.clips[0].source.asset)
  const source = { asset: file('b'), name: '船', kind: 'image' as const }
  person(session, (film) => ({ ...film, materials: [{ id: 'boat', source, tags: [], collection: '', origin: '', created: 1 }] }))
  expect(await get()).not.toHaveProperty('hint')
})

it('points to older shot results when the selected version is gone', async () => {
  const { call } = await filmedShot({ current: 1 })
  const { hint } = JSON.parse((await call('read_film', { parts: ['materials'] })).text)
  const parts = ['shots', 'cut']
  const brief = JSON.parse((await call('read_film', { parts })).text)
  expect(brief.shots[0].versions).toEqual([])
  expect(brief.timeline.clips[0]).not.toHaveProperty('source')
  const all = JSON.parse((await call('read_film', { parts, full: true })).text)
  expect(all.shots[0].versions).toMatchObject([{ current: false, asset: expect.any(String) }])
  expect(hint).toContain('full: true')
})

it('keeps pages valid even for quoted dialogue and refuses to splice a different draft onto the first page', async () => {
  const { session, call } = await filmTools()
  const script = '“雨？”\n"雨。"\n'.repeat(5_000)
  person(session, (film, e) => replaceEpisode(film, { ...e, story: { ...e.story, script } }))
  const request = { parts: ['script'], full: true }
  const page = async (more = {}) => {
    const { text } = await call('read_film', { ...request, ...more })
    expect(text.length).toBeLessThanOrEqual(MAX_TEXT)
    return JSON.parse(text) as { chunk: string; rev: number; nextOffset?: number }
  }
  const first = await page()
  let current = first
  let joined = first.chunk
  while (current.nextOffset) {
    current = await page({ rev: first.rev, offset: current.nextOffset })
    joined += current.chunk
  }
  expect(JSON.parse(joined).script.text).toBe(script)
  person(session, (film, e) => replaceEpisode(film, { ...e, story: { ...e.story, script: '晴。' } }))
  expect(await call('read_film', { ...request, rev: first.rev, offset: first.nextOffset })).toMatchObject({
    isError: true,
    text: expect.stringContaining('read_film'),
  })
})

it.each([
  [{ episode: 'raw-episode' }, /handle/],
  [{ cut: 'c87' }, /look.*cut/i],
  [{ offset: 1 }, /rev/],
  [{ rev: 1 }, /offset/],
  [{ parts: ['absent'] }, /script/],
] as const)('tells the agent where to recover from a bad film selection %j', async (args, why) => {
  const { call } = await filmTools()
  expect(await call('read_film', args)).toMatchObject({ isError: true, text: expect.stringMatching(why) })
})

it('distinguishes two first cuts and refuses to send an edit to a different episode after the person switches pages', async () => {
  const { session, views, call } = await filmTools()
  person(session, (film) => ({ ...film, episodes: [...film.episodes, emptyEpisode('other', '晴天')] }))
  const view = (episode: string) =>
    views.report('owner', {
      focused: true,
      viewport: { x: 0, y: 0, width: 500, height: 500, zoom: 1 },
      selection: [],
      film: { episode, cuts: {} },
    })
  view('episode-1')
  const first = JSON.parse((await call('read_film')).text)
  view('other')
  expect(await call('edit_cut', editCut)).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
  const other = JSON.parse((await call('read_film')).text)
  expect(other.cut).not.toBe(first.cut)
  expect(await call('read_film', { episode: other.episode, cut: first.cut })).toMatchObject({ isError: true })
  expect(await call('edit_cut', editCut)).not.toHaveProperty('isError', true)
  const of = async (cut: string) => JSON.parse((await call('read_film', { cut })).text).timeline.name
  expect([await of(first.cut), await of(other.cut)]).toEqual(['剪辑 1', '落日'])
})

it('marks the cut an unnamed edit will change even when inspecting a different version', async () => {
  const { call } = await filmTools()
  const { cut: original } = JSON.parse((await call('read_film')).text)
  const { cut: copy } = JSON.parse((await call('edit_cut', { copy: '试映' })).text)
  const named = JSON.parse((await call('read_film', { cut: copy })).text)
  expect(named.timeline).toMatchObject({ id: copy, name: '试映' })
  expect(named.versions.cuts).toMatchObject([
    { id: original, open: true },
    { id: copy, open: false },
  ])
  expect(JSON.parse((await call('edit_cut', editCut)).text)).toMatchObject({ cut: original, name: '落日' })
})

it('requires another look when an episode was named but the person changed that episode’s open cut', async () => {
  const { call, views, session } = await filmTools()
  const { episode } = JSON.parse((await call('read_film')).text)
  await call('edit_cut', { episode, copy: '副本' })
  await call('read_film', { episode })
  const current = read(session)
  const rev = session.bus.rev
  views.report('owner', {
    focused: true,
    viewport: { x: 0, y: 0, width: 1, height: 1, zoom: 1 },
    selection: [],
    film: { episode: current.id, cuts: { [current.id]: current.cuts[1]!.id } },
  })
  const edit = () => call('edit_cut', { episode, ...editCut })
  expect(await edit()).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
  expect(session.bus.rev).toBe(rev)
  await call('read_film', { episode })
  await edit()
  expect(read(session).cuts.map(({ name }) => name)).toEqual(['剪辑 1', '落日'])
})

it('never assembles a page of a different selection even if no document write occurred', async () => {
  const { call, session, views } = await filmTools()
  const long = '雨声。'.repeat(14_000)
  person(session, (film, e) => ({
    ...film,
    episodes: [e, emptyEpisode('two', '第二集')].map((one) => ({
      ...one,
      story: { ...one.story, script: one.name + long },
    })),
  }))
  const args = { parts: ['script'], full: true }
  const { rev, nextOffset: offset } = JSON.parse((await call('read_film', args)).text)
  const next = { ...args, rev, offset }
  expect(await call('read_film', { ...next, parts: ['script', 'shots'] })).toMatchObject({
    isError: true,
    text: expect.stringContaining('read_film'),
  })
  views.report('owner', {
    focused: true,
    viewport: { x: 0, y: 0, width: 1, height: 1, zoom: 1 },
    selection: [],
    film: { episode: 'two', cuts: {} },
  })
  expect(await call('read_film', next)).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
})

it('does not issue an unusable continuation if the project changes during a media check', async () => {
  const { session, call } = await roughCut('船长：靠岸了。')
  const setScript = (script: string) => person(session, (film, e) => replaceEpisode(film, { ...e, story: { ...e.story, script } }))
  setScript('海风'.repeat(MAX_TEXT))
  const peek = session.project.peekAsset.bind(session.project)
  vi.spyOn(session.project, 'peekAsset').mockImplementationOnce((asset) => {
    setScript('已改稿')
    return peek(asset)
  })
  const args = { full: true, parts: ['script'] }
  expect(await call('read_film', args)).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
  expect(JSON.parse((await call('read_film', args)).text).script.text).toBe('已改稿')
})

it('rejects a continuation if switching cuts changed the open flags in a named version list', async () => {
  const { call, session, views } = await filmTools()
  const { cut } = JSON.parse((await call('edit_cut', { copy: '副本' })).text)
  person(session, (film, e) => replaceEpisode(film, { ...e, story: { ...e.story, script: '潮声'.repeat(MAX_TEXT) } }))
  const args = { cut, parts: ['script', 'versions'], full: true }
  const current = read(session)
  const switchTo = (index: number) =>
    views.report('owner', {
      focused: true,
      viewport: { x: 0, y: 0, width: 1, height: 1, zoom: 1 },
      selection: [],
      film: { episode: current.id, cuts: { [current.id]: current.cuts[index]!.id } },
    })
  const first = async () => {
    const { rev, nextOffset: offset } = JSON.parse((await call('read_film', args)).text)
    expect(offset).toBeGreaterThan(0)
    return { ...args, rev, offset }
  }
  const stale = { isError: true, text: expect.stringContaining('read_film') }
  const original = await first()
  switchTo(1)
  const copy = await first()
  expect(await call('read_film', original)).toMatchObject(stale)
  expect(JSON.parse((await call('read_film', copy)).text).chunk).toContain('潮声')
  switchTo(0)
  expect(await call('read_film', copy)).toMatchObject(stale)
})

it('lets an editor revise the later of two identical lines in playback order after moving a clip', async () => {
  const { call, readCut } = await roughCut('船长：开船了')
  const boat = (await readCut()).timeline.clips[1].id
  await call('edit_cut', { operations: [{ op: 'exclude', item: boat, excluded: false }] })
  await call('edit_captions_and_sound', { operations: [{ op: 'script' }] })
  const [pierLine, boatLine] = (await readCut()).timeline.captions
  await call('edit_cut', { operations: [{ op: 'move', item: boat, to: 0 }] })
  const { captions } = (await readCut({ parts: ['cut'] })).timeline
  expect(captions).toMatchObject([
    { id: boatLine.id, start: 0, text: '开船了' },
    { id: pierLine.id, start: 48, text: '开船了' },
  ])
  await call('edit_captions_and_sound', { operations: [{ op: 'write', item: captions[1].id, text: '等等' }] })
  expect((await readCut({ full: true })).timeline.captions).toMatchObject([
    { id: boatLine.id, text: '开船了' },
    { id: pierLine.id, text: '等等' },
  ])
})

it('reports the visible interval of a shortened voice and its linked caption, alongside their stored timing', async () => {
  const { call, session } = await filmTools()
  person(session, (film, e) =>
    replaceEpisode(film, {
      ...e,
      cuts: e.cuts.map((cut) => ({
        ...cut,
        sounds: [
          {
            id: 'voice',
            track: 'dialogue',
            start: 12,
            frames: 48,
            volume: 1,
            fadeIn: 0,
            fadeOut: 0,
            inFrame: 12,
            source: { asset: `${'c'.repeat(64)}.wav`, name: '旁白', kind: 'audio', duration: 2 },
          },
        ],
        captions: [{ id: 'line', text: '雨刚停。', start: ['voice', -12], frames: 48, soundId: 'voice' }],
      })),
    }),
  )
  const { timeline } = JSON.parse((await call('read_film', { parts: ['cut'], full: true })).text)
  expect(timeline.sounds[0]).toMatchObject({ start: 12, frames: 36, inFrame: 12, speed: 1, stored: { start: 12, frames: 48 } })
  expect(timeline.captions[0]).toMatchObject({ start: 12, frames: 36, review: true, stored: { start: ['i1', -12], frames: 48 } })
})

it('reports an edit that reached memory but not disk without asking the agent to append it again', async () => {
  const { call, session } = await filmTools()
  vi.spyOn(session, 'written').mockRejectedValueOnce(new Error('disk full'))
  const result = await call('write_script', { operations: [{ op: 'append', text: '雨停了。' }] })
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
  expect(read(session).story.script).toBe('雨停了。')
})

it.each(['script', 'cut'] as const)('does not overwrite a person’s newer %s without a fresh read, even on retry', async (part) => {
  const { session, call } = await filmTools()
  const change = () => (part === 'script' ? call('write_script', put('海边')) : call('edit_cut', editCut))
  await call('read_film')
  person(session, (film, e) =>
    replaceEpisode(
      film,
      part === 'script' ? { ...e, story: { ...e.story, script: '山谷' } } : { ...e, cuts: e.cuts.map((cut) => ({ ...cut, name: '山谷' })) },
    ),
  )
  await call('read_film', { parts: ['shots'] })
  const rev = session.bus.rev
  for (let n = 0; n < 2; n++) expect(await change()).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
  expect(session.bus.rev).toBe(rev)
  await call('read_film', { parts: [part], full: true })
  expect(await change()).not.toHaveProperty('isError', true)
  const first = read(session)
  expect(part === 'script' ? first.story.script : first.cuts[0]!.name).toBe(part === 'script' ? '海边' : '落日')
})

it('allows a change to another field and keeps the unread human change guarded afterwards', async () => {
  const { session, call } = await filmTools()
  await call('write_script', put('黎明'))
  person(session, (film, e) => replaceEpisode(film, { ...e, story: { ...e.story, script: '夜幕' } }))
  expect(await call('edit_shots', { operations: [{ op: 'add', number: '1', action: '雪落下来。' }] })).not.toHaveProperty('isError', true)
  expect(read(session).story).toMatchObject({ script: '夜幕', shots: [{ action: '雪落下来。' }] })
  expect(await call('write_script', put('黎明'))).toMatchObject({ isError: true, text: expect.stringContaining('read_film') })
})

it('keeps read-only connections out even in bypass and lets just one caller spend a review answer', async () => {
  const { session, call } = await filmTools()
  const args = put('街灯亮起。')
  expect(await call('write_script', args, { tier: 'read', mode: 'bypass' })).toMatchObject({ isError: true })
  const review = () => call('write_script', args, { mode: 'review' })
  expect((await review()).text).toMatch(/q\d+/)
  expect(read(session).story.script).toBe('')
  const [waiting] = session.questions!.pending()
  const answer = () => session.questions!.answer(waiting!.id, replying(waiting!.lines, true), { account: waiting!.account, admin: true })
  const replies = await Promise.allSettled([answer(), answer()])
  expect(replies.filter(({ status }) => status === 'fulfilled')).toHaveLength(1)
  const rev = session.bus.rev
  const made = await Promise.all([review(), review()])
  expect(made.filter(({ text }) => text.includes('Not done yet'))).toHaveLength(1)
  expect(session.bus.rev).toBe(rev + 1)
  expect(read(session).story.script).toBe('街灯亮起。')
})
