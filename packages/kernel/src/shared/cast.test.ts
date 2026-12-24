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
    3,
    [],
    [
      ['', ['lin-main', 'lin-side']],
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
