import { expect, it } from 'vitest'
import { castAmong, type Role } from './image'
import type { ShotSetting } from './shotPlaces'

const person = (name: string, ...pictures: string[]): ShotSetting => ({
  entityId: name,
  revisionId: 'v1',
  name,
  kind: 'character',
  description: '',
  avoid: '',
  pictures,
})
const two = [person('林夏', 'lin-main', 'lin-side'), person('陈伯', 'chen-main', 'chen-side')]

it.each<[string, string[], number, Role[], (string[] | string)[][]]>([
  [
    'everyone’s main picture before anyone’s second',
    ['references'],
    2,
    [],
    [
      ['full', ['lin-main']],
      ['full', ['chen-main']],
    ],
  ],
  [
    'one of two as one is all that fits',
    ['references'],
    1,
    [],
    [
      ['full', ['lin-main']],
      ['full', []],
    ],
  ],
  [
    'none on a model that takes no reference',
    ['text-to-image'],
    0,
    [],
    [
      ['unsupported', []],
      ['unsupported', []],
    ],
  ],
  [
    'none with a video that starts from a frame, which is no fault of its model',
    ['image-to-video'],
    0,
    ['first'],
    [
      ['first-frame', []],
      ['first-frame', []],
    ],
  ],
])('sends %s', (_, capabilities, max, taken, want) => {
  const video = capabilities.includes('image-to-video')
  const model = {
    id: 'm',
    name: 'M',
    tiers: [''],
    backend: 'b',
    capabilities,
    ...(max && { imageInputs: { mode: 'references', maxImages: max } }),
  }
  const lines = taken.map((role) => ({ role, asset: 'frame' }))
  const cast = castAmong(two, lines, { model: 'm', output: video ? 'video' : 'image' } as never, { models: [model] } as never)
  expect(cast.map(({ lacks = '', sent }) => [lacks, sent])).toEqual(want)
})

it.each<[Role | undefined, string, string[]]>([
  ['reference', 'lin-main', ['lin-main']],
  ['init', 'lin-main', ['lin-main']],
  ['reference', 'other', []],
  [undefined, '', []],
])('recognizes a hand-picked portrait on %s as a single source, never adding it automatically', (role, asset, sent) => {
  const model = {
    id: 'm',
    name: 'M',
    tiers: [''],
    backend: 'b',
    capabilities: ['image-to-image', 'references'],
    imageInputs: { mode: 'source' as const, maxImages: 1 },
  }
  const lines = role ? [{ role, asset }] : []
  const cast = castAmong([person('林夏', 'lin-main')], lines, { model: 'm', output: 'image' }, { models: [model], backends: [] })
  expect(cast[0]?.sent).toEqual(sent)
  expect(cast[0]?.adds).toEqual([])
  expect(cast[0]?.lacks).toBe(sent.length ? undefined : 'unsupported')
})

it('has room for as many references as its model takes beside the picture the card starts from', () => {
  const model = {
    id: 'm',
    name: 'M',
    tiers: [''],
    backend: 'b',
    capabilities: ['image-to-image', 'references'],
    imageInputs: { maxReferences: 2 },
  }
  const cast = castAmong(two, [{ role: 'init', asset: 'base' }], { model: 'm', output: 'image' }, {
    models: [model],
    backends: [],
  } as never)
  expect(cast.map(({ sent }) => sent)).toEqual([['lin-main'], ['chen-main']])
})
