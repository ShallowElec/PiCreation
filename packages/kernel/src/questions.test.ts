import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProjectDocument } from '@picreation/core'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { askerOf, cardState, digestOf, Questions, type Change, type Wanted } from './questions'

let dir: string
let file: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-questions-'))
  file = join(dir, 'questions.json')
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const none = () => undefined
const open = () => Questions.open(file, none)
const PERSON = { account: 'ann', admin: false }

const DIGEST = digestOf('delete_items', { items: ['p'] })
/** Codex wants to delete 灯塔, which is as `was` says. */
const wanted = (line: Partial<Wanted['line']> = {}, more: Partial<Wanted> = {}): Wanted => ({
  who: 'external:codex',
  agent: 'Codex',
  account: 'ann',
  joins: false,
  as: () => line.digest ?? DIGEST,
  ...more,
  line: {
    title: '删除图片',
    objects: ['灯塔'],
    facts: [],
    irreversible: false,
    call: 'c1',
    digest: DIGEST,
    cards: { p: { name: '灯塔', was: 'a' } },
    terms: ['purge'],
    modes: ['auto'],
    ...line,
  },
})

/** Answers every line of the first question that waits. */
const answer = (questions: Questions, yes: boolean, as = PERSON) => {
  const [question] = questions.pending()
  return questions.answer(question!.id, Object.fromEntries(question!.lines.map((l) => [l.id, yes])), as)
}

it('asks once however often, or at once, the same call is made, and gives it the same question’s number', async () => {
  const questions = await open()
  expect(await Promise.all([questions.rule(wanted()), questions.rule(wanted())])).toEqual([
    { is: 'wait', no: 1, known: false },
    { is: 'wait', no: 1, known: true },
  ])
  expect(questions.pending()).toHaveLength(1)
})

it('lets one call through on a yes, of two made at once', async () => {
  const questions = await open()
  await questions.rule(wanted())
  await answer(questions, true)
  const rulings = await Promise.all([questions.rule(wanted()), questions.rule(wanted())])
  expect(rulings).toMatchObject([
    { is: 'yes', no: 1 },
    { is: 'wait', no: 2 },
  ])
})

it('keeps a question past a restart, and a yes, which is used up past one too', async () => {
  await (await open()).rule(wanted())
  const second = await open()
  expect(second.pending()).toMatchObject([{ agent: 'Codex', lines: [{ title: '删除图片', objects: ['灯塔'] }] }])
  await answer(second, true)
  expect(await (await open()).rule(wanted())).toMatchObject({ is: 'yes', no: 1 })
  expect(await (await open()).rule(wanted())).toMatchObject({ is: 'wait', no: 2 })
  expect((await stat(file)).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
})

it.each<[string, Partial<Wanted['line']>, string[] | undefined, string[]]>([
  ['the card changed since', { cards: { p: { name: '灯塔', was: 'b' } } }, ['「灯塔」'], ['「灯塔」在上次同意后改过']],
  ['it risks more now', { terms: ['purge', 'money'] }, [], ['和上次同意的内容不同']],
  ['it is of another card', { digest: digestOf('delete_items', { items: ['q'] }) }, undefined, []],
])('takes no yes for a call when %s, and says so as it asks anew', async (_, line, changed, facts) => {
  const questions = await open()
  await questions.rule(wanted())
  await answer(questions, true)
  expect(await questions.rule(wanted(line))).toEqual({ is: 'wait', no: 2, known: false, ...(changed && { changed }) })
  expect(questions.pending()[0]?.lines[0]?.facts).toEqual(facts)
})

const yuan = (amount: number) => ({ amount, currency: 'CNY' })
it('lets a task spend up to the cap of the yes it used, on top of what it had spent, past a restart and for a day', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const priced = (turn: string) =>
    wanted(
      { price: { cost: [yuan(1)], unpriced: [], hourly: [] }, cap: yuan(1.2), platforms: ['fal'] },
      { turn, spent: (currency) => (currency === 'CNY' ? 0.5 : 0) },
    )
  const questions = await open()
  await questions.rule(priced('t1'))
  await answer(questions, true)
  // The conversation goes on in another turn once it is answered.
  await questions.rule(priced('t2'))
  const again = await open()
  expect(again.given('external:codex', 't2')).toEqual({ cap: yuan(1.7), platforms: ['fal'] })
  const nothing = { platforms: [] }
  expect([again.given('external:codex', 't1'), again.given('external:other', 't2')]).toEqual([nothing, nothing])
  vi.setSystemTime(Date.now() + 24 * 60 * 60_000)
  expect(again.given('external:codex', 't2')).toEqual(nothing)
})

it('takes no yes of the day before', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const questions = await open()
  await questions.rule(wanted())
  await answer(questions, true)
  vi.setSystemTime(Date.now() + 24 * 60 * 60_000)
  expect(await questions.rule(wanted())).toMatchObject({ is: 'wait', no: 2 })
})

it('takes no yes given to another agent', async () => {
  const questions = await open()
  await questions.rule(wanted())
  await answer(questions, true)
  expect(await questions.rule(wanted({}, { who: 'external:other' }))).toMatchObject({ is: 'wait' })
})

it('tells a no once, and asks anew after that', async () => {
  const questions = await open()
  await questions.rule(wanted())
  await answer(questions, false)
  expect(await questions.rule(wanted())).toEqual({ is: 'no', no: 1 })
  expect(await questions.rule(wanted())).toMatchObject({ is: 'wait', no: 2 })
})

it('is answered once: the second of two answers is refused, and the first holds', async () => {
  const questions = await open()
  await questions.rule(wanted())
  const said = await Promise.allSettled([answer(questions, false), answer(questions, true)])
  expect(said.map((s) => (s.status === 'rejected' ? (s.reason as Error).message : 'taken'))).toEqual(['taken', '已经回答过'])
  expect(await questions.rule(wanted())).toMatchObject({ is: 'no' })
})

it.each([
  ['another person', {}, { account: 'bob', admin: true }],
  ['a page that may not run the machine, where the call reaches it', { scope: 'admin' as const }, PERSON],
])('takes no answer from %s', async (_, more, as) => {
  const questions = await open()
  await questions.rule(wanted({}, more))
  await expect(answer(questions, true, as)).rejects.toThrow('不是问你的')
  expect(questions.pending()).toHaveLength(1)
})

it('neither asks, takes an answer nor uses a yes that cannot be written', async () => {
  const lost = await Questions.open(join(dir, 'gone', 'questions.json'), none)
  await expect(lost.rule(wanted())).rejects.toThrow()
  expect(lost.pending()).toEqual([])
  const questions = await open()
  await questions.rule(wanted())
  await rm(dir, { recursive: true })
  await expect(answer(questions, true)).rejects.toThrow()
  expect(questions.pending()).toHaveLength(1)
})

it('takes back what is withdrawn for good, a yes not used yet included', async () => {
  const questions = await open()
  const heard: Change[] = []
  await questions.rule(wanted())
  await answer(questions, true)
  await questions.rule(wanted({ digest: 'other', call: 'c2' }))
  questions.listen((change) => heard.push(change))
  await questions.withdraw(({ who }) => who === 'external:codex')
  expect(heard).toEqual([
    {
      over: [
        { call: 'c1', how: 'withdrawn' },
        { call: 'c2', how: 'withdrawn' },
      ],
    },
  ])
  const again = await open()
  expect(again.pending()).toEqual([])
  expect(await again.rule(wanted())).toMatchObject({ is: 'wait' })
})

it('puts what joins in one question while it waits, each line answered by itself', async () => {
  const questions = await open()
  const joins = { joins: true, turn: 't1' }
  await questions.rule(wanted({}, joins))
  expect(await questions.rule(wanted({ digest: 'move', title: '移动' }, joins))).toMatchObject({ is: 'wait', no: 1, known: false })
  expect(await questions.rule(wanted({ digest: 'else' }, { joins: true, turn: 't2' }))).toMatchObject({ no: 2 })
  const [{ id, lines }] = questions.pending() as [ReturnType<Questions['pending']>[number]]
  await questions.answer(id, { [lines[0]!.id]: true }, PERSON)
  expect(questions.pending()[0]?.lines.map((l) => l.title)).toEqual(['移动'])
  expect(await questions.rule(wanted({}, joins))).toMatchObject({ is: 'yes', no: 1 })
})

it('tells whoever waits on a question as soon as it is answered, and that it is over once it is withdrawn', async () => {
  const questions = await open()
  const { signal } = new AbortController()
  await questions.rule(wanted())
  expect(await questions.settled('external:codex', 1, 0, signal)).toBe('waiting')
  const settled = questions.settled('external:codex', 1, 60_000, signal)
  await answer(questions, true)
  expect(await settled).toEqual([{ no: 1, title: '删除图片', yes: true }])
  expect(await questions.settled('external:other', 1, 60_000, signal)).toBe('gone')
  await questions.withdraw(() => true)
  expect(await questions.settled('external:codex', 1, 60_000, signal)).toBe('gone')
})

it('says that what was asked is lost where its file is damaged, and lets no call through on it', async () => {
  const warned: string[] = []
  await writeFile(file, '{"next":2,"questions":[{')
  const questions = await Questions.open(file, (message) => warned.push(message))
  expect(warned).toHaveLength(1)
  expect(await questions.rule(wanted())).toMatchObject({ is: 'wait' })
})

const node = (id: string, params: Record<string, unknown>, x = 0) => ({ id, type: 'image', version: 1, position: { x, y: 0 }, params })
const doc = (p: Record<string, unknown>, q: Record<string, unknown>, x = 0): ProjectDocument => ({
  nodes: { p: node('p', p, x), q: node('q', q) },
  edges: { e: { id: 'e', from: { node: 'q', port: 'out' }, to: { node: 'p', port: 'in' } } },
})
it.each<[string, ProjectDocument, boolean]>([
  ['only moved', doc({ a: 1, b: 2 }, { t: 1 }, 50), true],
  ['with its settings in another order', doc({ b: 2, a: 1 }, { t: 1 }), true],
  ['with other settings', doc({ a: 1, b: 3 }, { t: 1 }), false],
  ['fed by a card that changed', doc({ a: 1, b: 2 }, { t: 2 }), false],
  ['with a line less', { ...doc({ a: 1, b: 2 }, { t: 1 }), edges: {} }, false],
])('takes a card %s for the same or not', (_, now, same) => {
  expect(cardState(now, 'p') === cardState(doc({ a: 1, b: 2 }, { t: 1 }), 'p')).toBe(same)
})

it('tells the conversations of one person’s built-in agent apart', () => {
  const of = (client: string) => askerOf({ actor: 'agent:ann', account: 'ann', client })
  expect(of('tab')).not.toBe(of('other'))
})
