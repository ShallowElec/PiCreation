import { emptyDocument, type ProjectDocument } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import type { QuestionOver } from '@picreation/kernel/shared/question'
import { askedQuestions, cardState } from '@picreation/kernel/testing'
import type { Cost } from '@picreation/plugin-api'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { holdModal } from '../modal'
import { Store } from '../store'
import * as notices from '../toast'
import { AgentMark } from '../agent/AgentMark'
import { openQuestion } from '../agent/results'
import { QuestionSheet } from './QuestionSheet'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1', origin: 'http://127.0.0.1:47620' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

type Asked = Awaited<ReturnType<typeof askedQuestions>>
type Questions = Asked['questions']
type Line = Parameters<Questions['propose']>[1][number]
type Pending = ReturnType<Questions['pending']>[number]

const usd = (amount: number): Cost => ({ amount, currency: 'USD' })
const ME = { account: 'owner', admin: true }

let asked: Asked
beforeEach(async () => {
  asked = await askedQuestions((message) => expect.fail(message))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})
afterEach(() => asked.close())

/** A page over the kernel's own questions, of a project with the cards `灯塔` and `海鸥`. */
async function page() {
  const card = (id: string, name: string) => ({ id, type: 'text', position: { x: 0, y: 0 }, params: { name, text: '' } })
  let document = { ...emptyDocument(), nodes: { a: card('a', '灯塔'), b: card('b', '海鸥') } } as ProjectDocument
  const moved = new Set<() => void>()
  const { questions } = asked
  questions.follow({
    get document() {
      return document
    },
    subscribe: (listener) => {
      const tell = listener as () => void
      moved.add(tell)
      return () => moved.delete(tell)
    },
  })
  const cards = (...ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, { name: id === 'a' ? '灯塔' : '海鸥', was: cardState(document, id) }]))
  const line = (title: string, more: Partial<Line> = {}): Line => ({
    ...{
      title,
      effect: 'edit',
      gives: [],
      facts: [],
      irreversible: false,
      call: '',
      digest: title,
      cards: {},
      terms: [],
      modes: ['review'],
    },
    price: { cost: [], unpriced: [], hourly: [] },
    ...more,
  })
  const run = (amount: number, more: Partial<Line> = {}): Line =>
    line('生成', {
      effect: 'run',
      cost: [usd(amount)],
      price: { cost: [usd(amount)], unpriced: [], hourly: [] },
      irreversible: true,
      ...more,
    })
  const by = (agent: string) => ({ who: `external:${agent}`, turn: 't1', agent, account: 'owner' })
  const ask = (of: Line, agent = 'Codex', joins = false) => questions.rule({ ...by(agent), joins, line: of, as: () => of.digest })
  const plan = (...lines: Line[]) =>
    questions.propose(
      { ...by('Codex'), task: '配齐画面', plan: { summary: '先改灯塔，再生成', made: {} } },
      lines.map((of, i) => ({ ...of, nth: i + 1, planned: 'loose' as const, digest: `${i}` })),
    )

  const heard = new Set<(over: QuestionOver) => void>()
  vi.spyOn(api, 'on').mockImplementation(((channel: string, listener: (over: QuestionOver) => void) => {
    if (channel === 'questionOver') heard.add(listener)
    return () => heard.delete(listener)
  }) as typeof api.on)
  const answer = vi.spyOn(api, 'answerQuestion').mockImplementation((id, reply) => questions.answer(id, reply, ME))
  const session = {
    document,
    runs: [],
    asks: [],
    questions: [],
    preferences: {},
    llmSpent: [],
    spent: [],
    project: { name: 'Sea' },
    backend: { models: [], backends: [], runsOn: {} },
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit', 'admin'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ agents: [] })
  questions.listen(({ ended = [] }) => {
    for (const over of ended) for (const listener of heard) listener(over)
    store.set({ questions: questions.pending() })
  })
  const mounted = mount(
    <>
      <QuestionSheet store={store} />
      <output>
        <AgentMark store={store} place="a" />
      </output>
      <output>
        <AgentMark store={store} place="b" />
      </output>
    </>,
  )
  const does = (what: () => Promise<unknown>) => act(async () => void (await what()))
  /** Presses `label`, and waits for the kernel to have what that answers in its file. */
  const click = async (label: string) => {
    await mounted.click(label)
    await does(() => Promise.allSettled(answer.mock.results.map(({ value }) => value as unknown)))
  }
  const wants = () => mounted.headings().find((heading) => heading.includes('想'))
  const view = { ...mounted, click, wants }
  const open = (at = 0) => view.settle(() => openQuestion(store, questions.pending()[at]!.id))
  const ticks = () => view.tagged('button').flatMap((b) => (b['role'] === 'checkbox' ? [`${b['aria-label']} ${b['aria-checked']}`] : []))
  const change = (id: string) =>
    view.settle(() => {
      document = { ...document, nodes: { ...document.nodes, [id]: { ...document.nodes[id]!, params: { name: '夜景' } } } }
      for (const tell of moved) tell()
    })
  return { view, store, questions, answer, line, run, ask, plan, cards, open, ticks, change, does }
}

it('says what the agent wants, whose word its reason is, each thing it would do and the most it may cost', async () => {
  const { view, plan, line, run, cards, open } = await page()
  await plan(
    line('修改提示词', {
      cards: cards('a'),
      changes: [{ node: 'a', field: 'recipe.prompt', before: { text: '白天' }, after: { text: '夜里' } }],
    }),
    run(0.04, { cards: cards('a') }),
    run(0.12, { cards: cards('b'), facts: ['图片和提示词会发送到 fal'] }),
  )
  await open()
  expect(view.headings()).toEqual(expect.arrayContaining(['Codex 想修改提示词、生成', 'Codex 的说明']))
  for (const said of ['先改灯塔，再生成', '白天 → 夜里', '图片和提示词会发送到 fal', '最多花US$0.16']) expect(view.text()).toContain(said)
  expect(view.said()).toEqual(expect.arrayContaining(['拒绝', '同意 3 项，最多 US$0.16']))
})

it('names the remote destination and time billing before approving a location change without a per-run price', async () => {
  const { view, ask, line, open, questions, answer } = await page()
  const title = '将 SD 1.5 的运行位置设为 ComfyUI（AutoDL-Pi）'
  await ask(
    line(title, {
      timeBilled: true,
      gives: [
        { title: '模型', value: 'SD 1.5' },
        { title: '运行于', value: 'ComfyUI（AutoDL-Pi）' },
      ],
    }),
  )
  await open()
  expect(view.wants()).toBe(`Codex 想${title}`)
  expect(view.text()).toContain('按时计费')
  expect(view.text()).not.toMatch(/免费|价格未知|最多花/)
  await view.click(`展开${title}`)
  expect(view.text()).toContain('模型SD 1.5运行于ComfyUI（AutoDL-Pi）')
  const question = questions.pending()[0]!
  const [item] = question.lines
  await view.click(`允许${title}，机器按时计费`)
  expect(answer).toHaveBeenCalledExactlyOnceWith(question.id, { yes: { [item!.id]: item!.as }, no: [] })
})

it('does not call per-use charges a maximum while a time-billed item is selected', async () => {
  const { view, plan, line, run, open } = await page()
  await plan(line('选择远程机器', { timeBilled: true }), run(0.25))
  await open()
  expect(view.text()).toContain('已知费用US$0.25')
  expect(view.said()).toContain('同意 2 项，已知 US$0.25，机器按时计费')
  expect(view.text()).not.toMatch(/最多花|免费/)
  await view.click('选择远程机器')
  expect(view.said()).toContain('允许生成，最多 US$0.25')
})

it('compares a new fixed price against time billing, not a free refused action', async () => {
  const { view, ask, line, cards, open, questions } = await page()
  const target = { cards: cards('a'), about: ['a'] }
  await ask(line('生成', { ...target, timeBilled: true }))
  const [{ id, lines }] = questions.pending() as [Pending]
  await questions.answer(id, { yes: {}, no: [lines[0]!.id] }, ME)
  await ask(line('生成', { ...target, digest: 'fixed', cost: [usd(0.25)] }))
  await open()
  expect(view.text()).toContain('按时计费 → US$0.25')
  expect(view.text()).not.toContain('免费')
})

it('keeps an unknown price separate from the known cost and the cap a yes grants for this task', async () => {
  const { view, ask, run, open } = await page()
  const unpriced = [{ task: 'image', on: 'local', model: 'demo', platform: 'demo' }]
  await ask(run(0.25, { cap: usd(1), price: { cost: [usd(0.25)], unpriced, hourly: [] } }))
  await open()
  expect(view.text()).toContain('已知费用US$0.25')
  expect(view.text()).toContain('任务上限US$1.00')
  expect(view.said()).toContain('允许生成，已知 US$0.25，另有未知费用')
})

it('closes on Escape over settings, after the menu on top of it, without answering', async () => {
  const { view, ask, open, line, answer, questions } = await page()
  const closePlace = holdModal('place')
  try {
    await ask(line('移动'))
    await open()
    const escape = () => view.tell('keydown', { key: 'Escape', target: {}, stopPropagation: () => undefined })
    const closeMenu = holdModal('menu', { above: true, covers: false })
    try {
      await escape()
      expect(view.wants()).toBe('Codex 想移动')
    } finally {
      closeMenu()
    }
    await escape()
    expect(view.wants()).toBeUndefined()
    expect(answer).not.toHaveBeenCalled()
    expect(questions.pending()).toHaveLength(1)
  } finally {
    closePlace()
  }
})

it('says which changes are free and marks money that cannot be taken back on its own line', async () => {
  const { view, ask, line, run, open } = await page()
  await ask(line('移动'))
  await ask(run(0.04), 'Claude')
  await open()
  expect(view.text()).toContain('免费')
  expect(view.text()).not.toContain('最多花')
  await view.click('还有 1 个')
  expect(view.text()).toContain('US$0.04不能撤销')
})

it('shows both prompts in full on expanding a line of a long plan', async () => {
  const { view, ask, line, cards, open } = await page()
  const same = '海上日出'.repeat(499)
  await ask(
    line('改提示词', {
      cards: cards('a'),
      changes: [{ node: 'a', field: 'recipe.prompt', before: { text: `${same}白天` }, after: { text: `${same}夜里` } }],
    }),
  )
  await open()
  expect(view.text()).not.toContain(same)
  await view.click('展开改提示词「灯塔」')
  expect(view.text()).toContain(`${same}白天${same}夜里`)
})

/** The prompt of card `a` as a call would change it to `to`. */
const prompt = (to: string) => ({ node: 'a', field: 'recipe.prompt', before: { text: '白天' }, after: { text: to } })

it('says that the person said no before, with their word, and each thing that is otherwise now, old and new', async () => {
  const { view, ask, run, cards, open, questions } = await page()
  const four = { gives: [{ title: '数量', value: '4' }], changes: [prompt('夜里')], cards: cards('a'), about: ['a'] }
  await ask(run(0.16, four))
  const [{ id, lines }] = questions.pending() as [Pending]
  await questions.answer(id, { yes: {}, no: [lines[0]!.id], word: '太贵了' }, ME)
  await ask(run(0.04, { ...four, digest: '1', gives: [{ title: '数量', value: '1' }], changes: [prompt('黄昏')] }))
  await open()
  const [, refused] = view.text().split('你之前拒绝过')
  for (const said of ['你说：太贵了', '4 → 1', '夜里 → 黄昏', 'US$0.16 → US$0.04']) expect(refused).toContain(said)
})

it.each([false, true])('compares fields, arguments and costs present only in one proposal (removed: %s)', async (removed) => {
  const { view, ask, line, cards, open, questions } = await page()
  const base = { cards: cards('a'), about: ['a'] }
  const one = line('修改', { ...base, changes: [prompt('海上')] })
  const more = line('修改', {
    ...base,
    digest: 'two',
    changes: [prompt('海上'), { node: 'a', field: 'recipe.width', before: { text: '1024' }, after: { text: '1536' } }],
    gives: [{ title: '张数', value: '四张' }],
    cost: [usd(0.25)],
  })
  await ask(removed ? more : one)
  const [{ id, lines }] = questions.pending() as [Pending]
  await questions.answer(id, { yes: {}, no: [lines[0]!.id] }, ME)
  await ask(removed ? one : more)
  await open()
  const [, compared] = view.text().split('你之前拒绝过')
  expect(compared).toContain(removed ? '1536 → 1024' : '1024 → 1536')
  expect(compared).toContain(removed ? '四张 → 无' : '四张')
  expect(compared).toContain(removed ? 'US$0.25 → 免费' : '免费 → US$0.25')
})

it('names the first kinds of things a long plan would do, and counts them all', async () => {
  const { view, plan, line, open } = await page()
  await plan(line('删除'), line('移动'), line('改名'), line('改名'))
  await open()
  expect(view.wants()).toBe('Codex 想删除、移动等 4 项')
})

it('says of a closed line how many of its cards change when it shows the change of the first alone', async () => {
  const { view, ask, line, cards, open } = await page()
  await ask(line('修改提示词', { cards: cards('a', 'b'), changes: [prompt('夜里'), { ...prompt('黄昏'), node: 'b' }] }))
  await open()
  expect([view.text().includes('黄昏'), view.text().includes('共 2 项改动')]).toEqual([false, true])
  await view.click('展开修改提示词「灯塔」「海鸥」')
  expect([view.text().includes('黄昏'), view.text().includes('共 2 项改动')]).toEqual([true, false])
})

it('takes a line out, and those that need it, from the sum, the button and the answer', async () => {
  const { view, plan, line, run, cards, open, answer, questions, ticks } = await page()
  await plan(line('添加'), run(0.04, { needs: [1] }), run(0.12, { cards: cards('b') }))
  const [question] = questions.pending()
  const [add, first, second] = question!.lines
  await open()
  await view.click('添加')
  expect(ticks()).toEqual(['添加 false', '生成 false', '生成「海鸥」 true'])
  expect(view.text()).toContain('也不做：生成')
  await view.click('允许生成，最多 US$0.12')
  expect(answer).toHaveBeenCalledExactlyOnceWith(question!.id, { yes: { [second!.id]: second!.as }, no: [add!.id, first!.id] })
  expect(questions.pending()).toEqual([])
})

it('ticks again what a line needs, with it', async () => {
  const { view, plan, line, run, open, ticks } = await page()
  await plan(line('添加'), run(0.04, { needs: [1] }))
  await open()
  await view.click('添加')
  await view.click('生成')
  expect(ticks()).toEqual(['添加 true', '生成 true'])
})

it('can refuse the lines left after another window answered all those the sheet opened with', async () => {
  const { view, ask, line, open, answer, questions, does, ticks } = await page()
  await ask(line('移动'), 'Codex', true)
  await open()
  await does(() => ask(line('改名'), 'Codex', true))
  const [{ id, lines }] = questions.pending() as [Pending]
  await does(() => questions.answer(id, { yes: {}, no: [lines[0]!.id] }, ME))
  expect(ticks()).toEqual(['改名 false'])
  await view.click('拒绝')
  expect(answer).toHaveBeenCalledExactlyOnceWith(id, { yes: {}, no: [lines[1]!.id] })
  expect(questions.pending()).toEqual([])
})

it('shows a line that came since apart and unticked, answers it with nothing, and asks about it next', async () => {
  const { view, ask, line, open, answer, ticks, does, questions } = await page()
  await ask(line('移动'), 'Codex', true)
  const [moved] = questions.pending()[0]!.lines
  await open()
  await does(() => ask(line('改名'), 'Codex', true))
  expect([ticks(), view.text().includes('又多了 1 项')]).toEqual([['移动 true', '改名 false'], true])
  await view.click('允许移动')
  const [, reply] = answer.mock.calls[0]!
  expect([Object.keys(reply.yes), reply.no]).toEqual([[moved!.id], []])
  expect([ticks(), view.text().includes('又多了')]).toEqual([['改名 true'], false])
})

it.each<[string, (o: Awaited<ReturnType<typeof page>>) => Promise<unknown>, string, string]>([
  ['whose price changed', ({ ask, run, cards, does }) => does(() => ask(run(0.4, { cards: cards('a') }))), '价格变了', 'US$0.40'],
  ['whose card somebody changed', ({ change }) => change('a'), '「灯塔」改过', 'US$0.04'],
])('unticks a line %s, says so, and takes a yes to it only as it is now', async (_, changes, said, price) => {
  const o = await page()
  const { view, ask, run, cards, open, ticks, questions } = o
  await ask(run(0.04, { cards: cards('a') }))
  await open()
  await changes(o)
  expect([ticks(), view.text().includes(said)]).toEqual([['生成「灯塔」 false'], true])
  await view.click('同意')
  expect(questions.pending()).toHaveLength(1)
  await view.click('生成「灯塔」')
  expect(view.text()).not.toContain('重新勾选')
  await view.click(`允许生成，最多 ${price}`)
  expect(questions.pending()).toEqual([])
})

it.each<[string, (questions: Questions, id: string, line: { id: string; as: string }) => Promise<unknown>, string]>([
  ['on a device', (q, id, l) => q.answer(id, { yes: { [l.id]: l.as }, no: [] }, { ...ME, on: '书房电脑' }), '已在「书房电脑」上回答'],
  ['in another window', (q, id, l) => q.answer(id, { yes: {}, no: [l.id] }, ME), '已在另一个窗口回答'],
  ['by a stop', (q) => q.withdraw(() => true, 'stopped'), 'Codex 已停止，不用回答了'],
  ['by its agent', (q) => q.withdraw(() => true, 'finished'), 'Codex 已不需要'],
  ['by one that asks for more', (q) => q.withdraw(() => true, 'covered'), 'Codex 已把它并入另一个询问'],
])('says how a question ended %s, and offers no answer to it any more', async (_, ends, said) => {
  const { view, ask, line, open, questions, does } = await page()
  const notice = vi.spyOn(notices, 'toast').mockReturnValue(1)
  await ask(line('移动'))
  await open()
  const [question] = questions.pending()
  await does(() => ends(questions, question!.id, question!.lines[0]!))
  expect(view.said()).not.toContain('拒绝')
  const elsewhere = said.startsWith('已在')
  expect(elsewhere ? notice.mock.calls.flat() : view.text()).toContain(said)
  if (!elsewhere) await view.click('关闭')
  expect(view.wants()).toBeUndefined()
  notice.mockRestore()
})

it('keeps what was ticked when no answer came back, and takes a second press after the first arrived for done', async () => {
  const { view, ask, line, run, open, answer, questions, ticks, does } = await page()
  await ask(line('移动'), 'Codex', true)
  await ask(line('改名'), 'Codex', true)
  await ask(run(0.04), 'Claude')
  await open()
  await view.click('改名')
  const { id } = questions.pending()[0]!
  let taken: Parameters<Questions['answer']>[1]
  answer.mockImplementationOnce((_, reply) => ((taken = reply), Promise.reject(new TypeError('Failed to fetch'))))
  await view.click('允许移动')
  expect([ticks(), view.text().includes('你的选择还在')]).toEqual([['移动 true', '改名 false'], true])
  await does(() => questions.answer(id, taken, ME))
  expect(view.wants()).toBe('Claude 想生成')
})

it('does not reopen a sheet closed while an answer was on the way', async () => {
  const { view, ask, line, open, answer, questions, does } = await page()
  for (const agent of ['Codex', 'Claude']) await ask(line('移动'), agent)
  await open()
  const sent = Promise.withResolvers<void>()
  answer.mockImplementationOnce(async (id, reply) => {
    await sent.promise
    return questions.answer(id, reply, ME)
  })
  await view.fire('click', '允许移动')
  await view.fire('click', '关闭Agent 的询问')
  await does(() => {
    sent.resolve()
    return answer.mock.results[0]!.value as Promise<unknown>
  })
  expect(view.wants()).toBeUndefined()
  expect(questions.pending().map(({ agent }) => agent)).toEqual(['Claude'])
})

it('does not grant a changed prerequisite through its dependent’s tick', async () => {
  const { view, plan, run, line, open, ticks, change, cards, answer } = await page()
  await plan(line('修改', { cards: cards('a') }), run(0.04, { needs: [1] }))
  await open()
  await change('a')
  await view.click('生成')
  expect(ticks()).toEqual(['修改「灯塔」 false', '生成 false'])
  await view.click('同意')
  expect(answer).not.toHaveBeenCalled()
  await view.click('修改「灯塔」')
  expect(ticks()).toEqual(['修改「灯塔」 true', '生成 true'])
})

it('keeps the third simultaneous question open if an answer sent before switching arrives late', async () => {
  const { view, ask, line, open, answer, questions, does } = await page()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  for (const agent of ['Codex', 'Claude', 'Pi']) await ask(line('移动'), agent)
  clock.mockRestore()
  await open()
  const sent = Promise.withResolvers<void>()
  answer.mockImplementationOnce(async (id, reply) => {
    await sent.promise
    return questions.answer(id, reply, ME)
  })
  await view.fire('click', '允许移动')
  await view.fire('click', '还有 2 个')
  expect(view.wants()).toBe('Claude 想移动')
  await view.fire('click', '还有 2 个')
  expect(view.wants()).toBe('Pi 想移动')
  await does(() => {
    sent.resolve()
    return answer.mock.results[0]!.value as Promise<unknown>
  })
  expect(view.wants()).toBe('Pi 想移动')
})

it('can send a lost answer again, with the same lines and word', async () => {
  const { view, ask, line, open, answer, questions } = await page()
  await ask(line('移动'), 'Codex', true)
  await ask(line('改名'), 'Codex', true)
  await open()
  await view.click('改名')
  await view.type('告诉 Codex 怎么改', '名字保留')
  answer.mockRejectedValueOnce(new TypeError('Failed to fetch'))
  await view.click('允许移动')
  expect(view.text()).toContain('你的选择还在')
  await view.click('允许移动')
  expect(answer.mock.calls[1]).toEqual(answer.mock.calls[0])
  expect(questions.pending()).toEqual([])
})

it('goes on to the next question after an answer, and says how many wait', async () => {
  const { view, ask, line, open, questions } = await page()
  for (const agent of ['Codex', 'Claude', 'Pi']) await ask(line('移动'), agent)
  await open()
  expect(view.said()).toContain('还有 2 个')
  await view.click('允许移动')
  expect([view.wants(), view.said().includes('还有 1 个')]).toEqual(['Claude 想移动', true])
  await view.click('拒绝')
  await view.click('允许移动')
  expect([view.wants(), questions.pending()]).toEqual([undefined, []])
})

it('answers neither at Enter nor at the second press of a double click', async () => {
  const { view, ask, line, open, answer } = await page()
  await ask(line('移动'))
  await open()
  let kept = false
  await view.fire('keydown', '允许移动', { key: 'Enter', preventDefault: () => (kept = true) })
  await view.fire('click', '允许移动', { detail: 2 })
  await view.fire('click', '拒绝', { detail: 2 })
  expect([kept, answer.mock.calls, view.text().includes('回车不会回答')]).toEqual([true, [], true])
})

it('sends what the agent is to do otherwise with a no, and never loses it to a yes to all', async () => {
  const { view, ask, line, open, answer } = await page()
  await ask(line('移动'))
  await open()
  await view.type('告诉 Codex 怎么改', '往左一点')
  await view.click('允许移动')
  expect(answer).not.toHaveBeenCalled()
  await view.click('拒绝')
  expect(answer.mock.calls[0]![1]).toMatchObject({ yes: {}, word: '往左一点' })
})

it('ticks all or none at once from six lines on', async () => {
  const { view, plan, line, open, ticks } = await page()
  await plan(...['一', '二', '三', '四', '五', '六'].map((title) => line(title)))
  await open()
  await view.click('全不选')
  expect(ticks().filter((tick) => tick.endsWith('true'))).toEqual([])
  await view.click('全选')
  expect(view.said()).toContain('同意 6 项')
})

it('marks on the canvas what a yes would do to each card, but one taken out, until the sheet closes', async () => {
  const { view, store, plan, line, run, cards, open } = await page()
  await plan(line('改名', { cards: cards('a') }), run(0.04, { cards: cards('a') }), run(0.12, { cards: cards('b') }))
  await open()
  expect(view.text()).toMatch(/^Codex 待确认：改名、生成Codex 待确认：生成Codex/)
  await view.click('生成「海鸥」')
  expect(view.text()).toMatch(/^Codex 待确认：改名、生成CodexCodex 想/)
  await view.settle(() => store.set({ question: null }))
  expect(view.text()).toBe('')
})

it('says no to nothing that came since and was ticked and taken out again: it waits on', async () => {
  const { view, ask, line, open, answer, does, questions } = await page()
  await ask(line('移动'), 'Codex', true)
  await open()
  await does(() => ask(line('改名'), 'Codex', true))
  await view.click('改名')
  await view.click('改名')
  await view.click('允许移动')
  expect(answer.mock.calls[0]![1].no).toEqual([])
  expect(questions.pending()[0]!.lines.map(({ title }) => title)).toEqual(['改名'])
})
