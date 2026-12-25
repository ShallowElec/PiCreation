import { expect, it, vi } from 'vitest'
import { replying } from '../fixtures/decided'
import { filmTools } from '../fixtures/filmTools'
import { emptyEpisode, filmEdit, readFilm, replaceEpisode, type Episode, type Film } from '../shared/film'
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
