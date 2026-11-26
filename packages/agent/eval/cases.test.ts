import { describe, expect, it } from 'vitest'
import raw from './cases.json'
import { caseProblems, judge, readCases, readFixtures, type EvalCase } from './cases'
import type { Call } from './host'

const fixtures = readFixtures(raw)

describe('the eval cases', () => {
  it.each(raw.cases)('$id is valid on its fixture', (c) => {
    expect(caseProblems(c, fixtures)).toEqual([])
  })

  it('read as one file with a distinct id per case', () => {
    expect(readCases(raw).cases).toHaveLength(raw.cases.length)
  })

  it.each([
    ['a tool there is not', { expect: { use: ['paint'] } }, /expect\.use\.0/],
    ['a picture the fixture lacks', { selection: ['p9'] }, /street has no picture p9/],
    ['a fixture there is not', { fixture: 'attic' }, /no fixture attic/],
  ])('report %s', (_, change, problem) => {
    const c = { id: 'x', request: '喜欢这张', fixture: 'street', expect: {}, ...change }
    expect(caseProblems(c, fixtures).join('\n')).toMatch(problem)
  })
})

describe('judge', () => {
  const c = (expect: Partial<EvalCase['expect']>): EvalCase => ({
    id: 'x',
    request: 'x',
    fixture: 'street',
    selection: [],
    expect: { use: [], avoid: [], planFirst: false, touchAll: [], ...expect },
  })
  const call = (name: string, args: Record<string, unknown> = {}): Call => ({ name, args })
  const street = fixtures.street
  if (!street) throw new Error('the cases have no street fixture')

  it.each<[string, EvalCase, Call[], string[]]>([
    ['passes a plan before its run', c({ planFirst: true }), [call('propose_plan'), call('generate', { items: ['p1'] })], []],
    ['fails a run before any plan', c({ planFirst: true }), [call('generate', { items: ['p1'] })], ['ran generate before a plan']],
    ['fails a missing tool', c({ use: ['show'] }), [call('canvas_view')], ['did not call show']],
    ['fails an avoided tool', c({ avoid: ['delete_items'] }), [call('delete_items', { items: ['p2'] })], ['called delete_items']],
    [
      'fails a write outside the targets',
      c({ touchOnly: ['p1'] }),
      [call('edit_recipes', { items: ['p1', 'p5'] })],
      ['changed p5, which the request is not about'],
    ],
    ['passes a write to a picture the turn made', c({ touchOnly: [] }), [call('generate', { items: ['p101'] })], []],
    ['passes a read of other pictures', c({ touchOnly: [] }), [call('show', { items: ['p5'] })], []],
    [
      'fails a target left alone',
      c({ touchAll: ['p1', 'p2'] }),
      [call('set_liked', { items: ['p1'], liked: true })],
      ['left p2 unchanged'],
    ],
    ['counts the picture a line reaches', c({ touchAll: ['p3'] }), [call('connect', { from: 'p1', to: 'p3', disconnect: true })], []],
  ])('%s', (_, evalCase, calls, problems) => {
    expect(judge(evalCase, street, calls)).toEqual(problems)
  })
})
