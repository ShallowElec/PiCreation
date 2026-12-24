import type { ActivityChange, ActivityView } from '@picreation/kernel/shared/activity'
import { describe, expect, it } from 'vitest'
import type { State } from '../store'
import { linesOf, undoOf, type Line } from './outcome'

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
  const requested = { ...state(), openRequests: [{ id: 'r', title: '生成', node: 'p', at: 1, status: 'lost' as const }] }
  it.each<[string, ActivityView[], ReturnType<typeof state>, ReturnType<typeof undoOf>]>([
    ['takes back a card it made', [card], state(), { entries: [card.id] }],
    ['takes back one whose run still waits', [card], state('queued'), { entries: [card.id] }],
    ['keeps one that is being generated', [card], state('running'), { why: '正在生成' }],
    ['keeps one a platform may still bill a picture for', [card], requested, { why: '正在生成' }],
    ['keeps one that has a picture', [card, ran('p')], state(), { why: '有生成的图片，会保留' }],
    ['offers none for a card that only ran', [ran('p')], state(), undefined],
  ])('%s', (_, task, now, undo) => {
    expect(undoOf(lines(task)[0] as Line, now)).toEqual(undo)
  })
})
