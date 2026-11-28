import { expect, it } from 'vitest'
import { advance, CHOOSE, type Facts, type Stage } from './stage'

const none: Facts = { cloud: false, local: false, made: false }
const cloud: Facts = { ...none, cloud: true }
const local: Facts = { ...none, local: true }
const both: Facts = { ...none, cloud: true, local: true }
const made: Facts = { ...both, made: true }

it.each<[string, Facts[], Stage]>([
  ['nothing ready offers the ways to start', [none, none], CHOOSE],
  [
    'the cloud ready first asks for the gesture through it, and the machine ready later keeps it',
    [none, cloud, both],
    { at: 'gesture', via: 'cloud' },
  ],
  [
    'the machine ready first asks for the gesture through it, and a key pasted later keeps it',
    [none, local, both],
    { at: 'gesture', via: 'local' },
  ],
  ['the way named going away hands over to the one still ready', [local, both, cloud], { at: 'gesture', via: 'cloud' }],
  ['every way going away offers them again', [cloud, none], CHOOSE],
  ['a picture made ends the map, whatever comes after', [cloud, made, none], { at: 'done' }],
])('%s', (_, facts, stage) => {
  expect(facts.reduce(advance, CHOOSE)).toEqual(stage)
})
