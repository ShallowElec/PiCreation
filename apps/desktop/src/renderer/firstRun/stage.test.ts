import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo, KeyCheck } from '@picreation/kernel/shared/api'
import { IMAGE } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { expect, it } from 'vitest'
import { advance, CHOOSE, cloudVerdict, factsOf, opensOnMap, type Facts, type Stage } from './stage'

const none: Facts = { cloud: false, local: false, begun: false }
const cloud: Facts = { ...none, cloud: true }
const local: Facts = { ...none, local: true }
const both: Facts = { ...none, cloud: true, local: true }
const begun: Facts = { ...both, begun: true }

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
  ['anything on the canvas ends the map, whatever comes after', [cloud, begun, none], { at: 'done' }],
])('%s', (_, facts, stage) => {
  expect(facts.reduce(advance, CHOOSE)).toEqual(stage)
})

/** A platform with a key saved, as the kernel says it once it asked about the key, or before with no check. */
const withKey = (key: KeyCheck | undefined): BackendInfo =>
  ({
    models: [{ id: 'm', name: 'M', backend: 'cloud', tiers: [], capabilities: ['text-to-image'] }],
    backends: [{ id: 'cloud', name: '云', plugin: 'cloud', ready: true, cloud: true, ...(key && { key }) }],
  }) as unknown as BackendInfo

it.each<[string, KeyCheck | undefined, ReturnType<typeof cloudVerdict>]>([
  ['the platform took', { state: 'valid' }, 'ready'],
  ['the platform refused', { state: 'invalid', reason: 'API 密钥无效或无权限' }, 'none'],
  [
    'whose check could not reach the platform',
    { state: 'unknown', reason: '无法连接平台：检查网络或代理后重试', offline: true },
    'unchecked',
  ],
  ['the platform has no way to tell of', { state: 'unknown' }, 'unchecked'],
  ['not asked about yet', undefined, 'none'],
])('the cloud with a key %s is %s', (_, key, verdict) => {
  expect(cloudVerdict(withKey(key))).toBe(verdict)
})

const nothingRuns = { models: [], backends: [] } as unknown as BackendInfo

it.each<[string, ProjectDocument['nodes'][string]]>([
  [
    'a picture brought in, which no backend made',
    { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params: { name: '灯塔', results: [{ made: false }] } },
  ],
  ['a text', { id: 'a', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: '灯塔' } }],
])('the map ends once the canvas holds only %s, which it would cover', (_, node) => {
  const doc = { nodes: { a: node }, edges: {} } as ProjectDocument
  expect(advance(CHOOSE, factsOf(nothingRuns, doc))).toEqual({ at: 'done' })
})

it.each<[string, boolean, boolean]>([
  ['opens on the map for a person who may change it', true, true],
  ['opens on no map for a person it is shared with to look at only', false, false],
])('an empty project nothing can make a picture for %s', (_, mayEdit, map) => {
  expect(opensOnMap(nothingRuns, { nodes: {}, edges: {} } as ProjectDocument, mayEdit)).toBe(map)
})
