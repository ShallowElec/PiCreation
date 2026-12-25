import type { Change, NodeRecord } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { APP_NODE_TYPES } from './appManifest'
import { NodeTypes, type NodeTypeDef } from './nodeTypes'
import type { Contribution } from './shared/api'

/** A plugin's type whose second version renamed `n` to `count`. */
const box: NodeTypeDef = {
  type: 'someone.thing/box',
  name: '盒子',
  version: 2,
  params: z.object({ count: z.int() }),
  migrate: (params, from) => (from === 1 ? { count: params['n'] } : params),
  sockets: { in: ['in'], out: ['out'] },
}
const types = () => new NodeTypes([...APP_NODE_TYPES, box])
const node = (type: string, params: Record<string, unknown>, version?: number): NodeRecord => ({
  id: 'n1',
  type,
  position: { x: 0, y: 0 },
  params,
  ...(version === undefined ? {} : { version }),
})
/** A plugin's note, at version 2, as its manifest declares it: with no params schema or migrate. */
const declared = (enabled: boolean): Contribution<'nodeTypes'> => ({
  plugin: 'someone.notes',
  version: '1.0.0',
  enabled,
  builtIn: false,
  kind: 'nodeTypes',
  id: 'note',
  data: { name: '便签', version: 2 },
})
const picture = { name: '灯塔', recipe: null, results: [], current: 0, size: 260 }
const frame = { name: '分组 1', w: 400, h: 300, collapsed: false }

describe('NodeTypes', () => {
  it.each([
    ['a picture', node('image', picture)],
    ['a frame', node('frame', frame)],
    ["a plugin's type", node('someone.thing/box', { count: 3 }, 2)],
  ])("accepts %s whose params fit its type's schema", (_, n) => {
    expect(types().validate(n)).toBeNull()
  })

  it.each([
    ['a picture with no size', node('image', { ...picture, size: 0 }), '图片参数无效：「size」'],
    ['a frame with no width', node('frame', { ...frame, w: -1 }), '画框参数无效：「w」'],
    ["a plugin's type with a count that is not a number", node('someone.thing/box', { count: 'x' }, 2), '盒子参数无效：「count」要填数字'],
    ['params stored by a newer version of the type', node('someone.thing/box', { count: 3 }, 3), '来自更新的版本'],
    ['params still at an older version than the type', node('someone.thing/box', { n: 3 }), '还是旧版本'],
  ])('refuses %s, saying why', (_, n, reason) => {
    expect(types().validate(n)).toContain(reason)
  })

  it('accepts a node of a type nobody registered and leaves it as it is', () => {
    const n = node('gone.plugin/thing', { anything: [1, 2] })
    expect(types().validate(n)).toBeNull()
    expect(types().migrate(n)).toBe(n)
  })

  it('migrates params from an older version and records the version they are at', () => {
    expect(types().migrate(node('someone.thing/box', { n: 3 }))).toMatchObject({ params: { count: 3 }, version: 2 })
  })

  it('leaves the version of a node as it is when its type has no migrate, so it still says what its params are', () => {
    const registry = types()
    registry.declare([declared(true)])
    const n = node('someone.notes/note', { text: 'hi' })
    expect(registry.migrate(n)).toBe(n)
  })

  it.each([
    ['a line from a port the picture has not', 'image', 'image', 'frame', '图片没有插口 frame'],
    ['a line to a port the picture has not', 'image', 'image', 'image', '图片没有插口 image'],
    ['a line from a note into a prompt, as a note feeds nothing', 'note', 'text', 'prompt', '便签没有插口 text'],
  ])('refuses %s', (_, from, fromPort, toPort, reason) => {
    const words = { name: '便签 1', text: '客户要暖色' }
    const doc = { nodes: { a: node(from, from === 'note' ? words : picture), b: node('image', picture) }, edges: {} }
    const change: Change = {
      table: 'edges',
      id: 'e',
      after: { id: 'e', from: { node: 'a', port: fromPort }, to: { node: 'b', port: toPort } },
    }
    expect(types().check([change], doc)).toBe(reason)
  })

  it.each([
    ['a script under a card’s id, as a paste makes', node('story', { title: '', script: '孤立的草稿', shots: [] })],
    ['a picture under a script’s id', { ...node('image', picture), id: 'story/episode-1' }],
    ['a cut under a script’s id', { ...node('cut', {}), id: 'story/episode-1' }],
  ])('refuses %s, as a film record’s id says what it is', (_, after) => {
    expect(types().check([{ table: 'nodes', id: after.id, after }], { nodes: { [after.id]: after }, edges: {} })).toBe(
      `记录标识无效：${after.id}`,
    )
  })

  it('refuses a storyboard with two shots of one id, but takes shots with nothing written yet', () => {
    const blank = { number: '', action: '', source: '', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }
    const story = (...ids: string[]) => node('story', { title: '', script: '', shots: ids.map((id) => ({ id, ...blank })) })
    expect(types().validate(story('wave', 'wave'))).toContain('镜头 ID 重复')
    expect(types().validate(story('wave', 'lamp'))).toBeNull()
  })

  it('lets a node its type would refuse be moved, so a damaged one can still be moved out of the way', () => {
    const before = node('image', { ...picture, size: 0 })
    const after = { ...before, position: { x: 50, y: 0 } }
    expect(types().check([{ table: 'nodes', id: 'n1', before, after }], { nodes: { n1: after }, edges: {} })).toBeNull()
  })

  it('checks the types a plugin turned on declares, and forgets them once it is off', () => {
    const registry = types()
    const newer = node('someone.notes/note', {}, 3)
    registry.declare([declared(true)])
    expect(registry.validate(newer)).toContain('来自更新的版本')
    registry.declare([declared(false)])
    expect(registry.validate(newer)).toBeNull()
  })
})
