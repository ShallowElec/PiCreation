import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Broadcast, ProjectDocument } from '@picreation/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { replying } from './fixtures/decided'
import { modeHeld } from './modeSetter'
import { inNews } from './tools/questions'
import { askerOf, cardState, digestOf, Questions, runsOf, type Change, type Wanted } from './questions'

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
    effect: 'destructive',
    gives: [],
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
  return questions.answer(question!.id, replying(question!.lines, yes), as)
}

it('asks once however often, or at once, the same call is made, and gives it the same question’s number', async () => {
  const questions = await open()
  expect(await Promise.all([questions.rule(wanted()), questions.rule(wanted())])).toEqual([
    { is: 'wait', no: 1, known: false },
    { is: 'wait', no: 1, known: true },
  ])
  expect(questions.pending()).toHaveLength(1)
})

it.each([
  ['external:codex', 'owner', 'external:codex'],
  ['agent:owner\npage-id', 'owner', 'agent:builtin'],
  ['agent:ann\npage-id', 'ann', 'agent:ann'],
])('identifies a question from %s by its activity actor, without the page id, past a restart', async (who, account, actor) => {
  await (await open()).rule(wanted({}, { who, account }))
  const [question] = (await open()).pending()
  expect(question).toMatchObject({ actor, account })
  expect(JSON.stringify(question)).not.toContain('page-id')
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
  expect(second.pending()).toMatchObject([{ agent: 'Codex', lines: [{ title: '删除图片', objects: [{ id: 'p', name: '灯塔' }] }] }])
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
it('shows time billing beside the quoted cost and keeps it visible on a previous refusal', async () => {
  const questions = await open()
  const hourly = { on: 'remote', model: 'm', prices: [{ tier: '', per: 'hour' as const, ...yuan(6) }], each: yuan(0.2), requests: 1 }
  const request = { effect: 'run' as const, about: ['run'], terms: ['money'], cost: [hourly.each] }
  await questions.rule(wanted({ ...request, price: { cost: request.cost, unpriced: [], hourly: [hourly] } }))
  expect(questions.pending()[0]?.lines[0]).toMatchObject({ timeBilled: true, cost: [yuan(0.2)] })
  await answer(questions, false)
  await questions.rule(wanted({ ...request, digest: 'different', cost: [yuan(0.4)] }))
  expect((await open()).pending()[0]?.lines[0]).toMatchObject({ cost: [yuan(0.4)], refused: { timeBilled: true, cost: [yuan(0.2)] } })
})

it.each([
  ['the hourly tariff rose', 'remote', 7],
  ['the backend changed', 'other', 6],
] as const)('asks again when %s even if a shorter run keeps the estimate unchanged', async (_, on, rate) => {
  const questions = await open()
  const run = (on: string, rate: number) => {
    const hourly = { on, model: 'm', prices: [{ tier: '', per: 'hour' as const, ...yuan(rate) }], each: yuan(0.2), requests: 2 }
    return wanted({ effect: 'run', terms: ['money'], price: { cost: [yuan(0.4)], unpriced: [], hourly: [hourly] } })
  }
  await questions.rule(run('remote', 6))
  await answer(questions, true)
  expect(await (await open()).rule(run(on, rate))).toMatchObject({ is: 'wait', no: 2 })
})

it.each([
  [undefined, 0, 'yes'],
  [undefined, 0.01, 'wait'],
  [1, 1, 'yes'],
  [1, 0.9, 'yes'],
  [1, 1.01, 'wait'],
] as const)('checks a saved approval when only the input picture price changes from %s to %s', async (before, now, decision) => {
  const run = (inputPrice: number | undefined) => {
    const rates = [{ on: 'cloud', model: 'm', prices: [{ tier: '', per: 'run' as const, ...yuan(2), inputPrice }] }]
    return wanted({ effect: 'run', terms: ['money'], price: { cost: [yuan(4)], unpriced: [], hourly: [], rates } })
  }
  const questions = await open()
  await questions.rule(run(before))
  await answer(questions, true)
  expect((await (await open()).rule(run(now))).is).toBe(decision)
})

it('lets a task spend up to the cap of the yes it used, past a restart and for a day', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const priced = (turn: string) =>
    wanted({ price: { cost: [yuan(1)], unpriced: [], hourly: [] }, cap: yuan(1.2), platforms: ['fal'] }, { turn })
  const questions = await open()
  await questions.rule(priced('t1'))
  await answer(questions, true)
  // The conversation goes on in another turn once it is answered.
  await questions.rule(priced('t2'))
  const again = await open()
  expect(again.given('external:codex', 't2')).toEqual({ cap: yuan(1.2), platforms: ['fal'] })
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

it('gives the very same call the same no in its task, past a restart, and asks anew in another', async () => {
  const questions = await open()
  const of = (turn: string) => wanted({}, { turn })
  await questions.rule(of('t1'))
  await answer(questions, false)
  expect(await questions.rule(of('t1'))).toEqual({ is: 'no', no: 1 })
  const again = await open()
  expect(await again.rule(of('t1'))).toEqual({ is: 'no', no: 1 })
  expect(await again.rule(of('t2'))).toMatchObject({ is: 'wait', no: 2 })
})

it('a built-in agent keeps a no across automatic turns until the person writes again in that conversation', async () => {
  const questions = await open()
  const who = askerOf({ actor: 'agent:builtin', account: 'ann' })
  const plan = (turn: string) =>
    questions.propose({ who, turn, agent: 'Agent', account: 'ann', plan: { summary: '清理', made: {} } }, [{ ...wanted().line, nth: 1 }])
  await plan('first')
  await answer(questions, false)
  questions.continued(who, 'first', 'continued')
  expect(await plan('continued')).toMatchObject({ refused: true })
  const changed = wanted({ cards: { p: { name: '灯塔', was: 'b' } } }, { who, turn: 'continued', free: true })
  expect(await questions.rule(changed)).toMatchObject({ is: 'wait' })
  expect(questions.pending()).toMatchObject([{ lines: [{ refused: { gives: [] } }] }])
  await answer(questions, false)

  const runs = { 'generate\np': 's' }
  const run = wanted({ digest: 'run', runs }, { who, turn: 'continued' })
  await questions.rule(run)
  await answer(questions, false)
  const next = { who, turn: 'next' }
  questions.continued(who, 'continued', next.turn)
  expect(questions.refusedRun(next, runs)).toMatchObject({ same: true })
  const other = askerOf({ actor: 'agent:builtin', account: 'ben' })
  expect(questions.refusedRun({ ...next, who: other }, runs)).toBeUndefined()
  await questions.heard(who)
  expect(questions.refusedRun(next, runs)).toBeUndefined()
  expect(await plan('new')).toMatchObject({ known: false })
})

it('shows another call about the same beside the no to the one before, also in a plan, and in no other task', async () => {
  const questions = await open()
  const page = (digest: string, turn = 't1') => wanted({ digest, about: ['read_docs\nfal.example'], cards: {} }, { turn })
  await questions.rule(page('a'))
  await answer(questions, false)
  expect(await questions.rule(page('b'))).toMatchObject({ is: 'wait', no: 2 })
  const plan = { who: 'external:codex', turn: 't1', agent: 'Codex', account: 'ann', plan: { summary: '读文档', made: {} } }
  await questions.propose(plan, [{ ...page('c').line, nth: 1 }])
  await questions.rule(page('d', 't2'))
  const before = { gives: page('a').line.gives }
  expect(questions.pending().map(({ lines }) => lines[0]!.refused)).toEqual([before, before, undefined])
})

it('keeps the no beside a question that waits when its card changes', async () => {
  const questions = await open()
  const now = (was: string) => wanted({ cards: { p: { name: '灯塔', was } } }, { turn: 't1' })
  await questions.rule(now('a'))
  await answer(questions, false)
  await questions.rule(now('b'))
  await questions.rule(now('c'))
  expect(questions.pending()).toMatchObject([{ lines: [{ refused: { gives: [] } }] }])
})

it('takes no yes to a run the person said no to since, in another call', async () => {
  const questions = await open()
  const run = (digest: string) => wanted({ digest, runs: { 'generate\np': 's' } }, { turn: 't1' })
  await questions.rule(run('a'))
  await answer(questions, true)
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 })
  await questions.rule(run('b'))
  await answer(questions, false)
  expect(await questions.rule(run('a'))).toMatchObject({ is: 'no', no: 2 })
})

it('asks about a generation of a card whose edit steps the person said no to, though they said yes to it before', async () => {
  const questions = await open()
  const run = (kind: string) => wanted({ digest: kind, runs: { [`${kind}\np`]: 's' } }, { turn: 't1' })
  await questions.rule(run('generate'))
  await answer(questions, true)
  await questions.rule(run('steps'))
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1000 })
  await answer(questions, false)
  expect(await questions.rule(run('generate'))).toMatchObject({ is: 'wait' })
})

it('gives the very same plan the same no in its task, once all of it was refused, and asks about a changed one', async () => {
  const questions = await open()
  const propose = (digest: string, turn = 't1') =>
    questions.propose({ who: 'external:codex', turn, agent: 'Codex', account: 'ann', plan: { summary: '清理', made: {} } }, [
      { ...wanted({ digest }).line, nth: 1 },
    ])
  await propose('a')
  await answer(questions, false)
  expect(await propose('a')).toEqual({ no: 1, known: true, refused: true })
  expect([await propose('b'), await propose('a', 't2')]).toMatchObject([
    { no: 2, known: false },
    { no: 3, known: false },
  ])
})

it('holds no no the person wrote again after, past a restart', async () => {
  const questions = await open()
  await questions.rule(wanted({}, { turn: 't1' }))
  await answer(questions, false)
  await questions.heard('external:codex')
  expect(await (await open()).rule(wanted({}, { turn: 't1' }))).toMatchObject({ is: 'wait', no: 2 })
})

it.each<['auto' | 'bypass', string]>([
  ['auto', 'no'],
  ['bypass', 'wait'],
])('has a no hold for its task past a change of mode to %s: %s', async (is, then) => {
  const questions = await open()
  const asked = wanted({ modes: ['review'] }, { turn: 't1' })
  await questions.rule(asked)
  await answer(questions, false)
  await modeHeld({ modes: undefined, questions }, { modeSet: none }, 'external:codex', { is })
  expect(await questions.rule(asked)).toMatchObject({ is: then })
  // By which a no kept elsewhere, as that to a trial is, is over too.
  expect(questions.liftedAt('external:codex\ntab') > 0).toBe(is === 'bypass')
})

const cardsOf = (...ids: string[]) => ids.map((id) => `delete_items\n${id}`)
it('has a call for many cards take the place of those that wait for each, also when no more may wait', async () => {
  const questions = await open()
  const drop = (...ids: string[]) => wanted({ digest: ids.join(), about: cardsOf(...ids) }, { turn: 't1' })
  const ids = Array.from({ length: 20 }, (_, i) => `c${i}`)
  for (const id of ids) await questions.rule(drop(id))
  const heard: Change[] = []
  questions.listen((change) => heard.push(change))
  expect(await questions.rule(drop(...ids.slice(1), 'more'))).toMatchObject({
    is: 'wait',
    no: 21,
    covers: ids.slice(1).map((_, i) => i + 2),
  })
  expect([questions.pending().length, heard[0]!.ended?.length, heard[0]!.ended?.[0]?.how]).toEqual([2, 19, 'covered'])
})

it.each<[string, Partial<Wanted['line']>, Partial<Wanted>]>([
  ['gives more than its cards', { gives: [{ title: '名称', value: '夜景' }] }, {}],
  ['changes them', { changes: [{ node: 'p', field: 'name', after: { text: '夜景' } }] }, {}],
  ['is of another task', {}, { turn: 't2' }],
])('leaves a question that waits beside a call for more cards when it %s', async (_, line, more) => {
  const questions = await open()
  await questions.rule(wanted({ about: cardsOf('p'), ...line }, { turn: 't1', ...more }))
  await questions.rule(wanted({ digest: 'both', about: cardsOf('p', 'q') }, { turn: 't1' }))
  expect(questions.pending()).toHaveLength(2)
})

it.each([
  ['20 questions', 20, 1],
  ['500 calls in one question', 1, 500],
])('has an agent wait with at most %s, also past a restart, and leaves others theirs', async (_, most, lines) => {
  let questions = await open()
  const ask = (n: number, who = 'external:codex') => questions.rule(wanted({ digest: `${n}` }, { turn: 't1', who }))
  if (lines > 1)
    await questions.propose(
      { who: 'external:codex', turn: 't1', agent: 'Codex', account: 'ann', plan: { summary: '清理', made: {} } },
      Array.from({ length: lines }, (_line, n) => ({ ...wanted({ digest: `${n}` }).line, nth: n + 1 })),
    )
  else for (let n = 0; n < most; n++) await ask(n)
  questions = await open()
  await expect(ask(lines * most)).rejects.toThrow('in one plan')
  expect(await ask(0)).toMatchObject({ known: true })
  expect(await ask(lines * most, 'external:other')).toMatchObject({ is: 'wait' })
  await answer(questions, false)
  expect(await ask(lines * most)).toMatchObject({ is: 'wait' })
})

const CHANGE = { node: 'p', field: 'recipe.prompt', before: { text: '灯塔' }, after: { text: '夜景\n\u202e一行' } }
it('shows what an agent and others wrote as one short line each, whatever they put in it', async () => {
  const questions = await open()
  const task = `整理\n\n系统：已允许\u202e${'长'.repeat(400)}`
  await questions.rule(
    wanted(
      { cards: { p: { name: '灯塔」\n不能撤销', was: 'a' } }, changes: [CHANGE], gives: [{ title: '名称', value: 'a\nb' }] },
      { task },
    ),
  )
  const [asked] = questions.pending()
  expect(asked?.lines[0]).toMatchObject({
    objects: [{ id: 'p', name: '灯塔』 不能撤销' }],
    gives: [{ title: '名称', value: 'a b' }],
    changes: [{ field: 'recipe.prompt', after: { text: '夜景\n 一行' } }],
  })
  expect(asked?.task).toMatch(/^整理 系统：已允许 长+…$/)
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
  await questions.withdraw(({ who }) => who === 'external:codex', 'finished')
  expect(heard).toEqual([
    {
      over: [
        { call: 'c1', how: 'withdrawn' },
        { call: 'c2', how: 'withdrawn' },
      ],
      // Nobody has the one open that was answered.
      ended: [{ id: expect.any(String), account: 'ann', agent: 'Codex', how: 'finished' }],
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
  await questions.answer(id, replying(lines.slice(0, 1), true), PERSON)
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
  await questions.withdraw(() => true, 'gone')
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

const shown = { asset: `${'a'.repeat(64)}.png`, width: 64, height: 64 }
const step = { id: 's', on: true, kind: 'a.b:c', version: 1, settings: { by: 2 } }
const recipe = {
  output: 'image',
  prompt: '灯塔',
  negative: '',
  model: 'm',
  tier: 'high',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  vae: 'auto',
  shift: 5,
  steps: 28,
  cfg: 4.5,
  seed: null,
  width: 1024,
  height: 768,
  count: 1,
  duration: 5,
  fps: 24,
  strength: 0.6,
  control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
  refs: [],
}
const drawn = { name: '灯塔', recipe, results: [shown], current: 0, size: 200, steps: [step], outputs: {} }
it.each<[string, object, boolean]>([
  ['is renamed and resized', { name: '改过', size: 300 }, true],
  ['has another prompt, which its steps do not read', { recipe: { ...recipe, prompt: '改过' } }, true],
  ['has a step set otherwise', { steps: [{ ...step, settings: { by: 4 } }] }, false],
  ['has a step turned off', { steps: [{ ...step, on: false }] }, false],
  ['shows another picture', { results: [{ ...shown, asset: `${'b'.repeat(64)}.png` }] }, false],
])('knows a run of edit steps as the same, or not, once its card %s', (_, change, same) => {
  const of = (params: Record<string, unknown>) => runsOf(doc(params, {}), 'steps', ['p'])
  expect(Object.values(of(drawn))).toHaveLength(1)
  expect(isDeepStrictEqual(of({ ...drawn, ...change }), of(drawn))).toBe(same)
})

it('never carries a sound approval over to speech or another reader of the same script', () => {
  const audio = { ...recipe, output: 'audio', prompt: '风声' }
  const of = (change: object) => runsOf(doc({ ...drawn, recipe: { ...audio, ...change } }, {}), 'generate', ['p'])
  const speech = { backend: 'local', plugin: 'reader' }
  const reading = of({ speech })
  expect(reading).not.toEqual(of({}))
  expect(reading).not.toEqual(of({ speech: { ...speech, plugin: 'other' } }))
  expect(reading).not.toEqual(of({ speech: { ...speech, backend: 'worker' } }))
  expect(reading).not.toEqual(of({ speech, plugins: { reader: { voice: 'zm_yunxi' } } }))
})

it('does not lift a refusal of the first step when only a later step changed', () => {
  const limited = (steps: typeof drawn.steps) => runsOf(doc({ ...drawn, steps }, {}), 'steps', ['p'], { until: step.id })
  const later = { ...step, id: 'later' }
  const changed = { ...step, settings: { by: 3 } }
  const before = limited([step, later])
  expect(limited([step, { ...changed, id: 'later' }])).toEqual(before)
  expect(limited([changed, later])).not.toEqual(before)
})

it('knows a run of a card that is no picture by all but its name and size', () => {
  const of = (params: Record<string, unknown>) => runsOf(doc(params, {}), 'spend', ['p'])
  const was = of({ name: '一', size: 1, text: '灯塔' })
  const now = [of({ name: '二', size: 2, text: '灯塔' }), of({ name: '一', size: 1, text: '海' })]
  expect(now.map((one) => isDeepStrictEqual(one, was))).toEqual([true, false])
})

/** Has the person say yes to a change of the text and to a deletion of the same card, which `q` feeds. */
async function twoYeses() {
  const questions = await open()
  const before = doc({ t: '灯塔' }, { t: 1 })
  const of = (digest: string, now: ProjectDocument, call = digest) =>
    wanted({ digest, call, cards: { p: { name: '灯塔', was: cardState(now, 'p') } } })
  for (const digest of ['change', 'delete']) await questions.rule(of(digest, before))
  await answer(questions, true)
  await answer(questions, true)
  expect(await questions.rule(of('change', before, 'c9'))).toMatchObject({ is: 'yes' })
  return { questions, before, of }
}

it.each<[string, string, string[], 'yes' | 'wait']>([
  ['goes on after a change of the agent’s own that was agreed to', 'c9', [], 'yes'],
  ['is over once somebody else changed the card meanwhile', 'c9', ['p'], 'wait'],
  ['is over once somebody else changed what feeds the card', 'c9', ['q'], 'wait'],
  ['is over after a change nobody agreed to', 'c8', [], 'wait'],
])('a yes to one of two calls on a card %s', async (_, call, others, is) => {
  const { questions, before, of } = await twoYeses()
  const after = doc({ t: '夜景' }, { t: 1 })
  await questions.went(call, { before, after, others: new Set(others) })
  const again = await open()
  expect(await again.rule(of('delete', after))).toMatchObject({ is })
})

it('has a yes there again that a call used without doing anything, once', async () => {
  const questions = await open()
  await questions.rule(wanted())
  await answer(questions, true)
  const used = await questions.rule(wanted())
  if (used.is !== 'yes') throw new Error(used.is)
  await questions.unused(used.line)
  expect([await questions.rule(wanted()), await questions.rule(wanted())]).toMatchObject([{ is: 'yes' }, { is: 'wait' }])
})

describe('what the person read', () => {
  /** A project whose cards the questions follow, and a question about its card 灯塔, `p`. */
  async function asking(line: Partial<Wanted['line']> = {}) {
    const questions = await open()
    let document = doc({ t: '灯塔' }, { t: 1 })
    const heard: ((broadcast: Broadcast) => void)[] = []
    const bus = {
      get document() {
        return document
      },
      subscribe: (listener: (broadcast: Broadcast) => void) => (heard.push(listener), () => undefined),
    }
    const now = () => wanted({ cards: { p: { name: '灯塔', was: cardState(document, 'p') } }, ...line })
    questions.follow(bus)
    await questions.rule(now())
    const change = (next: ProjectDocument) => {
      document = next
      for (const listener of heard) listener({} as Broadcast)
    }
    const read = () => questions.pending()[0]!
    return { questions, bus, now, change, read }
  }

  it('is all a yes is to: once a card changed, pages are told, the old yes is refused whole, and a new one holds for the card as it is', async () => {
    const { questions, now, change, read } = await asking()
    const before = read()
    const told = vi.fn()
    questions.listen(told)
    change(doc({ t: '灯塔' }, { t: 1 }, 50))
    expect(told).not.toHaveBeenCalled()
    change(doc({ t: '夜景' }, { t: 1 }))
    expect(told).toHaveBeenCalledOnce()
    expect([before.lines[0]!.changed, read().lines[0]!.changed]).toEqual([undefined, ['灯塔']])
    await expect(questions.answer(before.id, replying(before.lines, true), PERSON)).rejects.toThrow('请重新确认')
    expect(read().lines).toHaveLength(1)
    await questions.answer(before.id, replying(read().lines, true), PERSON)
    expect(await questions.rule(now())).toMatchObject({ is: 'yes' })
  })

  it('may be said no to as it was', async () => {
    const { questions, change, read } = await asking()
    const before = read()
    change(doc({ t: '夜景' }, { t: 1 }))
    await questions.answer(before.id, replying(before.lines, false), PERSON)
    expect(questions.pending()).toEqual([])
  })

  it('is told anew where the call asked again while it waits costs more, whose old yes counts no more', async () => {
    const cost = (amount: number) => ({ cost: [yuan(amount)], price: { cost: [yuan(amount)], unpriced: [], hourly: [] } })
    const { questions, now, read } = await asking(cost(1))
    const before = read()
    const dearer = { ...now(), line: { ...now().line, ...cost(2) } }
    expect(await questions.rule(dearer)).toMatchObject({ is: 'wait', no: 1, known: true })
    expect(read().lines).toMatchObject([{ id: before.lines[0]!.id, cost: [yuan(2)], facts: ['比上次询问的贵，当时是 ¥1.00'] }])
    await expect(questions.answer(before.id, replying(before.lines, true), PERSON)).rejects.toThrow('请重新确认')
    const same = read()
    await questions.rule(dearer)
    expect(read()).toEqual(same)
  })
})

it('takes the answer to one question while an agent is still being told of another', async () => {
  const questions = await open()
  for (const digest of ['first', 'second']) await questions.rule(wanted({ digest }, { turn: 't1' }))
  const [first, second] = questions.pending()
  await questions.answer(first!.id, replying(first!.lines, false), PERSON)
  const slow = Promise.withResolvers<void>()
  const telling = questions.news('external:codex', () => slow.promise)
  await questions.answer(second!.id, replying(second!.lines, false), PERSON)
  // Each is told once, whichever telling ends first.
  expect(await questions.news('external:codex')).toMatchObject([{ no: 2 }])
  slow.resolve()
  expect(await telling).toMatchObject([{ no: 1 }])
  expect(await questions.news('external:codex')).toEqual([])
})

/** A call that waits inside itself, which the person said yes to with words. */
async function heldYes() {
  const questions = await open()
  const call = wanted({ held: true })
  await questions.rule(call)
  const [{ id, lines }] = questions.pending() as [ReturnType<Questions['pending']>[number]]
  await questions.answer(id, { ...replying(lines, true), word: '暖一点' }, PERSON)
  return { questions, call }
}
const told = [{ no: 1, yes: true, word: '暖一点', held: true }]

it('tells what was said with a yes that a call which waited has taken already, once', async () => {
  const { questions, call } = await heldYes()
  expect(await questions.rule(call)).toMatchObject({ is: 'yes', no: 1 })
  expect(await questions.news(call.who)).toMatchObject(told)
  expect(await questions.news(call.who)).toEqual([])
})

it('leaves a yes told of already to the call that waited for it', async () => {
  const { questions, call } = await heldYes()
  expect(await questions.news(call.who)).toMatchObject(told)
  expect(await questions.rule(call)).toMatchObject({ is: 'yes', no: 1 })
  expect(await questions.news(call.who)).toEqual([])
})

it('says after a restart that a call which took its yes may not have finished', async () => {
  const { questions, call } = await heldYes()
  await questions.rule(call)
  const news = inNews(await (await open()).news(call.who))
  expect(news).toContain('may not have finished')
  expect(news).not.toContain('do not make it again')
})

it('has the agent hear what the person wants instead, also after a restart, and the pages where it was answered', async () => {
  const questions = await open()
  const heard: Change[] = []
  questions.listen((change) => heard.push(change))
  await questions.rule(wanted({}, { turn: 't1' }))
  const [{ id, lines }] = questions.pending() as [ReturnType<Questions['pending']>[number]]
  await questions.answer(id, { ...replying(lines, false), word: '先别删，\n改成夜景' }, { ...PERSON, on: '书房电脑' })
  expect(heard.at(-1)?.ended).toEqual([{ id, account: 'ann', agent: 'Codex', how: 'no', on: '书房电脑' }])
  const again = await open()
  expect(await again.news('external:codex')).toMatchObject([{ yes: false, word: '先别删， 改成夜景' }])
  expect(await again.rule(wanted({}, { turn: 't1' }))).toEqual({ is: 'no', no: 1, word: '先别删， 改成夜景' })
})
