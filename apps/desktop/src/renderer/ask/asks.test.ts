import type { AskField, PendingAsk } from '@picreation/kernel/shared/ask'
import type { JoinInfo } from '@picreation/kernel/shared/gateway'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../bridge'
import { gateway } from '../gateway'
import {
  agentAsk,
  buttons,
  initialDrafts,
  joinAsk,
  keyAnswer,
  pageAsks,
  safeChoice,
  safeLink,
  secondsLeft,
  sendAnswer,
  valuesOf,
  visibleAsks,
  type KeyAt,
} from './asks'

const desk = vi.hoisted((): { shell: unknown } => ({ shell: undefined }))
vi.mock('../shell', () => ({
  get serverShell() {
    return desk.shell
  },
}))

const ask = (id: string, at: number, more: Partial<PendingAsk> = {}): PendingAsk => ({
  id,
  at,
  expiresAt: at + 300_000,
  title: id,
  accept: '好',
  origin: { kind: 'agent', label: 'Agent' },
  ...more,
})

it.each([
  ['yes', { action: 'accept', values: {} }, { yes: { l1: 'as1', l2: 'as2' }, no: [] }],
  ['no', { action: 'decline' }, { yes: {}, no: ['l1', 'l2'] }],
] as const)('says %s to each line of an agent’s question that is shown', async (_, reply, said) => {
  const line = { effect: 'edit' as const, objects: [{ name: '灯塔' }], gives: [], facts: ['「灯塔」是 小红 做的'], irreversible: true }
  const lines = [
    { ...line, id: 'l1', as: 'as1', title: '删除图片' },
    { ...line, id: 'l2', as: 'as2', title: '移动', facts: [] },
  ]
  const shown = agentAsk({ id: 'question:1', at: 1, agent: 'Codex', task: '换成夜景', account: 'local', lines })
  // What the agent says stands apart from the app's own message.
  expect([shown.title, shown.message, shown.says]).toEqual(['Codex想删除图片、移动', undefined, '换成夜景'])
  const sent = vi.spyOn(api, 'answerQuestion').mockResolvedValue(undefined)
  await sendAnswer(shown, reply)
  expect(sent).toHaveBeenCalledExactlyOnceWith('question:1', said)
})

it('leaves out the lines this tab answered before the list drops them, and a question with none left', () => {
  const line = { title: '移动', effect: 'edit' as const, as: 'as', objects: [], gives: [], facts: [], irreversible: false }
  const question = (id: string, lines: string[]) => ({
    id,
    at: 1,
    agent: 'Codex',
    account: 'local',
    lines: lines.map((l) => ({ ...line, id: l })),
  })
  const questions = [question('question:1', ['l1', 'l2']), question('question:2', ['l3'])]
  const shown = pageAsks({ asks: [], questions, joins: [] }, new Set(['l1', 'l3']))
  expect(shown.map(({ id, rows }) => [id, rows?.map((row) => row.id)])).toEqual([['question:1', ['l2']]])
})

describe('visibleAsks', () => {
  const mine = ask('mine', 3, { client: 'tab' })
  const anyone = ask('anyone', 1)
  const other = ask('other', 2, { client: 'other tab' })
  it.each([
    ['shows those put to this tab or to any, oldest first', [mine, other, anyone], new Set<string>(), ['anyone', 'mine']],
    ['leaves out one this tab answered before the list drops it', [anyone, mine], new Set(['anyone']), ['mine']],
  ])('%s', (_, asks, answered, ids) => {
    expect(visibleAsks(asks, 'tab', answered).map((a) => a.id)).toEqual(ids)
  })
})

it.each([
  ['an ordinary question says yes first and by default, on Enter', false, 'accept', ['好 ↵', '取消 Esc']],
  ['a question that cannot be taken back says no first and by default, and yes by no key', true, 'decline', ['不要 Esc', '好']],
])('%s', (_, danger, safe, labels) => {
  const question = ask('q', 0, { danger, ...(danger ? { decline: '不要' } : {}) })
  expect(safeChoice(question)).toBe(safe)
  expect(buttons(question).map((b) => (b.key ? `${b.label} ${b.key}` : b.label))).toEqual(labels)
})

describe('keyAnswer', () => {
  const plain = ask('plain', 0)
  const danger = ask('danger', 0, { danger: true })
  const nowhere: KeyAt = { elsewhere: false, choice: null, radio: false }
  const press = (key: string, more: { repeat?: boolean; isComposing?: boolean } = {}) => ({
    key,
    repeat: false,
    isComposing: false,
    ...more,
  })
  it.each([
    [
      'Enter with yes focused on a danger question answers nothing and asks for a click',
      danger,
      press('Enter'),
      { ...nowhere, choice: 'accept' },
      'click',
    ],
    ['Enter with no focused presses that button', plain, press('Enter'), { ...nowhere, choice: 'decline' }, 'native'],
    ['Enter with no focused on a danger question presses that button', danger, press('Enter'), { ...nowhere, choice: 'decline' }, 'native'],
    ['Enter in a field says yes', plain, press('Enter'), nowhere, 'accept'],
    ['Enter in a field of a danger question keeps what was typed and asks for a click', danger, press('Enter'), nowhere, 'click'],
    ['Enter on a choice picks it', plain, press('Enter'), { ...nowhere, radio: true }, 'native'],
    ['Enter picking a word in an input method stays there', plain, press('Enter', { isComposing: true }), nowhere, 'native'],
    ['Enter in a field elsewhere on the page stays there', plain, press('Enter'), { ...nowhere, elsewhere: true }, 'native'],
    ['a held Enter does not answer', plain, press('Enter', { repeat: true }), { ...nowhere, choice: 'accept' }, null],
    ['Escape says no', plain, press('Escape'), { ...nowhere, choice: 'accept' }, 'decline'],
    ['a held Escape does not answer', plain, press('Escape', { repeat: true }), nowhere, null],
    ['any other key stays with the focus', plain, press('a'), nowhere, 'native'],
  ] as const)('%s', (_, question, key, at, result) => {
    expect(keyAnswer(question, key, at)).toBe(result)
  })
})

describe('valuesOf', () => {
  const fields: Record<string, AskField> = {
    name: { type: 'text', title: '名字' },
    key: { type: 'secret', title: '密钥' },
    count: { type: 'number', title: '张数', default: 2, integer: true },
    sure: { type: 'boolean', title: '确定' },
    size: { type: 'choice', title: '尺寸', options: [{ value: 'big', title: '大' }], default: 'big' },
  }
  const filled = { name: 'a', key: 'k', count: '3', sure: true, size: 'big' }
  it.each([
    ['types each value as its field takes it', filled, { ok: true, values: { name: 'a', key: 'k', count: 3, sure: true, size: 'big' } }],
    ['an emptied number takes its default', { ...filled, count: ' ' }, { ok: true, values: { ...filled, count: 2 } }],
    ['an empty text with no default is not filled in', { ...filled, name: '' }, { ok: false, error: '「名字」还没有填' }],
    ['an empty secret is not filled in', { ...filled, key: '' }, { ok: false, error: '「密钥」还没有填' }],
    ['a number that is not one is refused', { ...filled, count: '3张' }, { ok: false, error: '「张数」要填数字' }],
  ])('%s', (_, drafts, result) => {
    expect(valuesOf(fields, drafts)).toEqual(result)
  })

  it('starts each field at its default, a secret always empty', () => {
    expect(initialDrafts(fields)).toEqual({ name: '', key: '', count: '2', sure: false, size: 'big' })
  })
})

it.each([
  ['https://example.com/docs', 'https://example.com/docs'],
  ['javascript:alert(1)', null],
  ['http://example.com', null],
  ['not a link', null],
])('a link to %s opens as %s', (url, href) => {
  expect(safeLink(url)).toBe(href)
})

it.each([
  [31_000, null],
  [30_000, 30],
  [1_200, 2],
  [-5_000, 0],
])('with %i ms left the card counts down %s seconds', (left, seconds) => {
  expect(secondsLeft(ask('q', 0, { expiresAt: 100_000 }), 100_000 - left)).toBe(seconds)
})

describe('a device asking to join', () => {
  const join: JoinInfo = { id: 'j1', name: '平板', kind: 'browser', address: '10.0.0.2', at: 1, expiresAt: 300_001 }

  it('is asked with 拒绝 first and as what a key press gives', () => {
    const asked = joinAsk(join)
    expect([asked.title, buttons(asked).map((b) => b.label), safeChoice(asked)]).toEqual(['平板 想加入', ['拒绝', '允许'], 'decline'])
  })

  it.each([
    ['browser', '允许后，它能打开你的全部项目。'],
    ['extension', '允许后，它能查找模型，并把模型发送到你的下载。'],
  ] as const)('says what letting a %s in gives it, no more', (kind, gives) => {
    expect(joinAsk({ ...join, kind }).message).toContain(gives)
  })

  it.each([true, false])(
    'has the system’s dialog of the desktop app ask before another one is let in, which may cancel: %s',
    async (yes) => {
      const approveJoin = vi.fn(async () => yes)
      desk.shell = { version: 6, approveJoin }
      onTestFinished(() => void (desk.shell = undefined))
      const page = vi.spyOn(gateway, 'devices.approve').mockResolvedValue(undefined)
      page.mockClear()
      const answer = { action: 'accept', values: {} } as const
      expect(await sendAnswer(joinAsk({ ...join, kind: 'desktop' }), answer)).toBe(yes)
      expect(approveJoin.mock.calls).toEqual([['j1']])
      expect(page).not.toHaveBeenCalled()
      // Any other device gets nothing such a dialog confirms.
      await sendAnswer(joinAsk(join), answer)
      expect(page).toHaveBeenCalledExactlyOnceWith('j1')
    },
  )

  it.each([
    ['允许 lets it in', 'accept', 'devices.approve'],
    ['拒绝 turns it away', 'decline', 'devices.reject'],
  ] as const)('%s at the gateway, not at the kernel', async (_, action, call) => {
    const sent = vi.spyOn(gateway, call).mockReset().mockResolvedValue(undefined)
    const kernel = vi.spyOn(api, 'answerAsk')
    await sendAnswer(joinAsk(join), action === 'accept' ? { action, values: {} } : { action })
    expect(sent).toHaveBeenCalledExactlyOnceWith('j1')
    expect(kernel).not.toHaveBeenCalled()
  })
})
