import type { Contribution } from '@picreation/kernel/shared/api'
import { IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import type { Step } from '@picreation/kernel/shared/steps'
import { expect, it, vi } from 'vitest'
import { draftOf, fitRail, handOf, opensOn, pageOf, railOf, withTool, type StepDef } from './editPage'
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const image = (steps: Step[] = []): ImageParams => {
  const value = readImage({
    id: 'p',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: 'p', recipe: null, results: [{ asset: `${'a'.repeat(64)}.png`, width: 16, height: 16 }], current: 0, size: 260, steps },
  })
  if (!value) throw new Error('expected image')
  return value
}
const step = (id: string, group: 'change' | 'frame' | undefined, order = 1): StepDef =>
  ({
    plugin: 'test',
    id,
    enabled: true,
    data: {
      name: id,
      version: 1,
      media: ['image'],
      needs: [],
      defaults: { text: '' },
      settings: { text: { type: 'text', title: '内容' } },
      group,
      order,
    },
  }) as unknown as Contribution<'editSteps'>
const available = (...all: StepDef[]) => new Map(all.map((item) => [`${item.plugin}:${item.id}`, item]))

it('orders rail tools by declared group and order, leaving ungrouped tools for 更多', () => {
  const rail = railOf(available(step('later', 'change', 2), step('first', 'change', 1), step('plugin', undefined)), 'image')
  expect({ groups: rail.groups.flat().map((item) => item.id), rest: rail.rest.map((item) => item.id) }).toEqual({
    groups: ['first', 'later'],
    rest: ['plugin'],
  })
})
it('moves tools that cannot fit a short page into 更多', () =>
  expect(
    fitRail({ groups: [[step('a', 'change'), step('b', 'change'), step('c', 'change')]], rest: [step('plugin', undefined)] }, 210).more.map(
      (item) => item.id,
    ),
  ).toEqual(['a', 'b', 'c', 'plugin']))
it('restores only the current person’s draft and keeps drafts out of ordinary states', () => {
  const steps: Step[] = [
    { id: 'one', on: true, kind: 'test:paint', version: 1, settings: {} },
    { id: 'mine', on: true, kind: 'test:paint', version: 1, settings: { text: 'mine' }, draft: 'me' },
    { id: 'theirs', on: true, kind: 'test:paint', version: 1, settings: { text: 'theirs' }, draft: 'you' },
  ]
  const original: ImageParams = { ...image(), steps }
  expect(draftOf(original, 'me')).toMatchObject({ after: 'one', step: { id: 'mine' } })
  const kinds = available(step('paint', 'change'))
  const hand = handOf(original, kinds, 'me', kinds.get('test:paint')!, 'one', new Map())
  expect(withTool(original, { step: 'one', hand }, kinds, 'me').steps.map((item) => item.id)).toEqual(['one', 'mine'])
})
it('shows mask controls only while a tool is in hand, so opening a tool creates no saved state', () => {
  const p = image()
  const c = {
    ...step('paint', 'change'),
    data: { ...step('paint', 'change').data, settings: { area: { type: 'mask', title: '' } } },
  } as StepDef
  const kinds = available(c)
  const hand = handOf(p, kinds, 'me', c, null, new Map())
  expect(pageOf(p, { step: null, hand, marking: false }, kinds, false)).toMatchObject({
    cell: 'test:paint',
    marks: 'button',
    card: null,
    panel: 'tool',
  })
  expect(pageOf(p, { step: null, hand: null, marking: false }, kinds, false)).toMatchObject({
    cell: null,
    marks: 'none',
    card: null,
    panel: 'original',
  })
})

it.each([
  ['no model', true, undefined],
  ['a ready model', false, 'test:instruct'],
] as const)('opens a picture with %s without guessing another tool', (_, unavailable, expected) => {
  const c = step('instruct', 'change')
  const kinds = available(step('crop', 'frame'), { ...c, data: { ...c.data, needs: ['instruct-edit'] } })
  const reason = unavailable ? new Map([['test:instruct', '没有模型']]) : new Map<string, string>()
  expect(opensOn(image(), kinds, 'me', undefined, reason).tool).toBe(expected)
})
