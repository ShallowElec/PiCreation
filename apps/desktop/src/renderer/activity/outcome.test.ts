import { CANCELLED, type ActivityChange, type ActivityView } from '@picreation/kernel/shared/activity'
import { backgroundEntry } from '@picreation/kernel/testing'
import { describe, expect, it } from 'vitest'
import type { State } from '../store'
import { countsOf, failuresOf, linesOf, pictureBefore, undoOf, type Line } from './outcome'

let made = 0
const entry = (more: Partial<ActivityView>): ActivityView => ({
  id: `e${++made}`,
  at: made,
  kind: 'tool',
  actor: 'external:codex',
  title: '修改参数',
  outcome: 'done',
  steps: [{ id: 1, rev: 1 }],
  ...more,
})
const wrote = (node: string, ...changes: Omit<ActivityChange, 'node'>[]) =>
  entry({ targets: [{ id: node, name: node }], changes: changes.map((change) => ({ node, ...change })) })
const prompt = (before: string, after: string) => ({ field: 'recipe.prompt', before: { text: before }, after: { text: after } })
const [there, a, b] = [{ value: true }, { asset: 'a' }, { asset: 'b' }]
const ran = (node: string, more: Partial<ActivityView> = {}) =>
  entry({ kind: 'run', targets: [{ id: node, name: node }], changes: [{ node, field: 'picture', before: a, after: b }], ...more })
const lines = (task: ActivityView[], after: ActivityView[] = []) => linesOf({ id: 't', entries: task }, [...after, ...task])
const undo = (of: ActivityView, node?: string) =>
  entry({ kind: 'undo', of: [of.id], ...(node ? { targets: [{ id: node, name: node }] } : {}) })

describe('linesOf', () => {
  it('has one line for a card however often it was changed, from what it was to what it is', () => {
    const [line, ...others] = lines([wrote('p', prompt('白天', '黄昏')), wrote('p', prompt('黄昏', '夜景')), ran('p')])
    expect(others).toEqual([])
    expect(line).toMatchObject({ changes: [{ ...prompt('白天', '夜景'), node: 'p' }], picture: { before: a, after: b }, made: true })
  })

  it.each<[string, ActivityView[], (string | undefined)[]]>([
    ['a card it made', [wrote('p', { field: 'card', after: there })], ['new']],
    ['a card it deleted', [wrote('p', { field: 'card', before: there })], ['deleted']],
    [
      'no line for one it made and deleted',
      [wrote('p', { field: 'card', after: there }), wrote('p', { field: 'card', before: there })],
      [],
    ],
    ['no line for a field it put back itself', [wrote('p', prompt('白天', '夜景')), wrote('p', prompt('夜景', '白天'))], []],
    ['a line for a card that was only moved', [wrote('p', { field: 'position' })], [undefined]],
  ])('says %s', (_, task, came) => {
    expect(lines(task).map((line) => line.came)).toEqual(came)
  })

  it('has a line for a card whose change is over the most its entry lists', () => {
    const call = entry({
      targets: ['p', 'q'].map((id) => ({ id, name: id })),
      changes: [{ node: 'p', field: 'position' }],
      more: 1,
    })
    expect(lines([call]).map(({ id, unlisted }) => [id, unlisted])).toEqual([
      ['p', undefined],
      ['q', true],
    ])
  })

  it('tells all the lines into one role apart, and none that it drew and took away', () => {
    const text = (line: string, more: Partial<ActivityChange>) => ({ field: 'input.prompt', line, ...more })
    const [one, two] = [{ text: '天气' }, { text: '构图' }]
    const both = [wrote('p', text('1', { after: one }), text('2', { after: two }))]
    const said = (task: ActivityView[]) => lines(task).map(({ changes }) => changes)
    expect(said(both)).toEqual([[{ node: 'p', field: 'input.prompt', after: { text: '天气、构图' } }]])
    expect(said([...both, wrote('p', text('1', { before: one }))])).toEqual([[{ node: 'p', field: 'input.prompt', after: two }]])
  })

  it('says of an undone card that the undo kept something', () => {
    const call = wrote('p', prompt('白天', '夜景'))
    expect(lines([call], [{ ...undo(call, 'p'), kept: ['p'] }])[0]).toMatchObject({ undone: true, kept: true })
  })

  it('has a line no undo is for where a call installed a plugin', () => {
    const [line] = lines([entry({ title: '提议安装平台', effect: 'read', outside: true, args: { name: 'Pix' } })])
    expect(line).toMatchObject({ name: '提议安装平台「Pix」', outside: true })
    expect(undoOf(line as Line, { doc: { nodes: {}, edges: {} }, runs: new Map(), openRequests: [] })).toBeUndefined()
  })

  it('tells card by card what was undone', () => {
    const both = entry({
      targets: ['p', 'q'].map((id) => ({ id, name: id })),
      changes: ['p', 'q'].map((node) => ({ node, ...prompt('白天', '夜景') })),
    })
    const undone = (...after: ActivityView[]) => lines([both], after).map((line) => line.undone)
    expect([undone(), undone(undo(both, 'p')), undone(undo(both, 'p'), undo(both, 'q'))]).toEqual([
      [false, false],
      [true, false],
      [true, true],
    ])
  })
})

describe('undoOf', () => {
  const state = (run?: 'running' | 'queued'): Pick<State, 'doc' | 'runs' | 'openRequests'> => ({
    doc: { nodes: { p: { id: 'p', type: 'image', position: { x: 0, y: 0 }, params: {} } }, edges: {} },
    runs: new Map(run ? [['p', { node: 'p', state: run } as never]] : []),
    openRequests: [],
  })
  const card = wrote('p', { field: 'card', after: there })
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }]
  const params = { name: '', recipe: null, results, current: 0, size: 256 }
  const filled = { ...state(), doc: { nodes: { p: { ...state().doc.nodes.p!, params } }, edges: {} } }
  const requested = { ...state(), openRequests: [{ id: 'r', title: '生成', node: 'p', at: 1, status: 'lost' as const }] }
  const fruitless = { ...requested, openRequests: requested.openRequests.map((request) => ({ ...request, empty: 'charged' as const })) }
  it.each<[string, ActivityView[], ReturnType<typeof state>, ReturnType<typeof undoOf>]>([
    ['takes back a card it made', [card], state(), true],
    ['takes back one whose run still waits', [card], state('queued'), true],
    ['keeps one that is being generated', [card], state('running'), { why: '正在生成' }],
    ['keeps one a platform may still bill a picture for', [card], requested, { why: '正在生成' }],
    ['takes back one a platform charged for and gave nothing', [card], fruitless, true],
    ['has deleting for one that has a picture, which an undo keeps', [card, ran('p')], state(), 'delete'],
    ['has deleting for one that someone else made a picture on', [card], filled, 'delete'],
    ['takes back one that came with its picture', [wrote('p', { field: 'card', after: a })], filled, true],
    ['offers none for a card that only ran', [ran('p')], state(), undefined],
  ])('%s', (_, task, now, undo) => {
    expect(undoOf(lines(task)[0] as Line, now)).toEqual(undo)
  })
})

it.each([
  ['the card shows the new one', ['a', 'b'], 1, { at: 0, back: false }],
  ['it was put back', ['a', 'b'], 0, { at: 0, back: true }],
  ['another is shown since', ['a', 'b', 'c'], 2, undefined],
  ['the old one was deleted', ['b'], 0, undefined],
])('pictureBefore finds the picture a run took the place of where %s', (_, files, current, before) => {
  const asset = (letter: string) => `${letter.repeat(64)}.png`
  const results = files.map((letter) => ({ asset: asset(letter), width: 4, height: 3 }))
  const params = { name: '', recipe: null, results, current, size: 256 }
  const nodes = { p: { id: 'p', type: 'image', position: { x: 0, y: 0 }, params } }
  const run = ran('p', { changes: [{ node: 'p', field: 'picture', before: { asset: asset('a') }, after: { asset: asset('b') } }] })
  expect(pictureBefore(lines([run])[0] as Line, { nodes, edges: {} })).toEqual(before)
})

it.each([
  ['running', undefined, '进行中', 0],
  ['done', undefined, '完成', 0],
  ['failed', '磁盘已满', '失败', 1],
  ['failed', CANCELLED, '已取消', 0],
  ['unanswered', undefined, '待你操作', 0],
  ['unfinished', undefined, '没有做完', 0],
] as const)('counts a background job once by its outcome (%s, %s), never by the successful start', (outcome, reason, word, failed) => {
  const start = entry({ title: '下载模型', outside: true })
  const job = { ...backgroundEntry('download', start.at, start.title, start), outcome, reason }
  const task = { id: start.id, entries: [start, job] }
  const result = lines(task.entries)
  expect(countsOf(task, result)).toEqual([[word, 1]])
  expect(failuresOf(task, result)).toBe(failed)
})

it('keeps the document edit and each job started by the same tool in the result', () => {
  const start = { ...wrote('p', prompt('白天', '傍晚')), outside: true }
  const job = (id: string) => backgroundEntry(id, start.at, '下载模型', start)
  const entries: ActivityView[] = [start, { ...job('a'), outcome: 'done' }, { ...job('b'), outcome: 'failed' }]
  expect(countsOf({ id: start.id, entries }, lines(entries))).toEqual([
    ['完成', 2],
    ['失败', 1],
  ])
})

it('counts a failed batch once even without a result line and keeps unrelated failures', () => {
  const batch = entry({ outcome: 'failed' })
  const entries = [batch, entry({ outcome: 'failed', of: [batch.id] }), entry({ outcome: 'failed' })]
  const task = { id: 't', entries }
  expect(countsOf(task, lines(entries))).toEqual([['调用失败', 2]])
  expect(failuresOf(task, lines(entries))).toBe(2)
})

it('countsOf tells pictures still being made, those called off and calls that failed from what is done', () => {
  const task = [
    wrote('p', { field: 'position' }),
    ran('q', { outcome: 'running', changes: [] }),
    ran('r', { outcome: 'failed', reason: CANCELLED, changes: [] }),
    ran('s', { outcome: 'failed', reason: '连不上', changes: [] }),
    entry({ outcome: 'failed' }),
  ]
  expect(countsOf({ id: 't', entries: task }, lines(task))).toEqual([
    ['完成', 1],
    ['正在生成', 1],
    ['已取消', 1],
    ['失败', 1],
    ['调用失败', 1],
  ])
})
