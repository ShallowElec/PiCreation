import { beforeEach, describe, expect, it } from 'vitest'
import type { ClientView, ViewCommand } from './shared/view'
import { Views } from './views'

const looking = (focused: boolean, selection: string[] = []): ClientView => ({
  viewport: { x: 0, y: 0, width: 1200, height: 800, zoom: 1 },
  selection,
  focused,
})

/** Who each page there is of. */
let pages: Map<string, string>
let sent: ViewCommand[]
let views: Views

beforeEach(() => {
  pages = new Map([
    ['tab-1', 'ann'],
    ['tab-2', 'ann'],
    ['tab-3', 'ann'],
    ['tab-4', 'bob'],
  ])
  sent = []
  views = new Views({
    present: (client, account) => pages.has(client) && (account === undefined || pages.get(client) === account),
    emit: (command) => sent.push(command),
  })
})

describe('Views', () => {
  it('keeps the latest view each page reported', () => {
    views.report('tab-1', looking(true, ['a']))
    views.report('tab-1', looking(true, ['b']))
    views.report('tab-2', looking(false, ['c']))
    expect(views.of('tab-1')).toEqual({ client: 'tab-1', view: looking(true, ['b']) })
    expect(views.of('tab-2')?.view.selection).toEqual(['c'])
  })

  it('drops a report from a page whose stream is not open', () => {
    views.report('tab-9', looking(true))
    expect(views.of('tab-9')).toBeUndefined()
    expect(views.active('ann')).toBeUndefined()
  })

  it('forgets the view of a page that left', () => {
    views.report('tab-1', looking(true))
    views.forget('tab-1')
    expect(views.of('tab-1')).toBeUndefined()
    expect(views.active('ann')).toBeUndefined()
  })

  it.each([
    [
      'the one focused last',
      [
        ['tab-1', true],
        ['tab-2', true],
        ['tab-3', false],
      ],
      'tab-2',
    ],
    [
      'the one focused last, though it reported since without the focus',
      [
        ['tab-1', true],
        ['tab-2', true],
        ['tab-2', false],
        ['tab-1', false],
      ],
      'tab-2',
    ],
    [
      'the one that reported last when none was focused',
      [
        ['tab-1', false],
        ['tab-3', false],
        ['tab-2', false],
      ],
      'tab-2',
    ],
    [
      'one of theirs, though someone else focused a page since',
      [
        ['tab-1', false],
        ['tab-4', true],
      ],
      'tab-1',
    ],
    ['none while only others have pages open', [['tab-4', true]], undefined],
  ] as const)('finds the active page of a person as %s', (_, reports, active) => {
    for (const [client, focused] of reports) views.report(client, looking(focused))
    expect(views.active('ann')?.client).toBe(active)
  })

  it('passes over a focused page once it left', () => {
    views.report('tab-1', looking(false))
    views.report('tab-2', looking(true))
    views.forget('tab-2')
    expect(views.active('ann')?.client).toBe('tab-1')
  })

  it('sends a command only to a page that is there', () => {
    const focus: ViewCommand = { client: 'tab-1', kind: 'focus', nodes: ['a'] }
    expect(views.command(focus)).toBe(true)
    expect(views.command({ client: 'tab-9', kind: 'compare', nodes: ['a', 'b'] })).toBe(false)
    expect(sent).toEqual([focus])
  })
})
