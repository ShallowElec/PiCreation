import { describe, expect, it } from 'vitest'
import type { Contribution, PluginInfo } from '@picreation/kernel/shared/api'
import { resolveNodeType, type NodeTypeView } from './nodeTypes'

const declared = (plugin: string, id: string, name: string, enabled = true): Contribution<'nodeTypes'> => ({
  plugin,
  version: '1.0.0',
  enabled,
  builtIn: false,
  kind: 'nodeTypes',
  id,
  data: { name, version: 1 },
})
const plugin = (id: string, name: string, enabled: boolean, state: PluginInfo['state'] = enabled ? 'idle' : 'off'): PluginInfo => ({
  id,
  name,
  version: '1.0.0',
  dir: `/plugins/${id}`,
  builtIn: false,
  enabled,
  state,
  settings: [],
  credentials: [],
  processes: [],
  capabilities: [],
})
const app = [declared('picreation.app', 'image', '图'), declared('picreation.app', 'frame', '分组')]

describe('resolveNodeType', () => {
  it.each<[string, string, Contribution<'nodeTypes'>[], PluginInfo[], NodeTypeView]>([
    ['a picture', 'image', app, [], { kind: 'builtin', title: '图' }],
    ['a frame', 'frame', app, [], { kind: 'builtin', title: '分组' }],
    [
      'a type an enabled plugin declares',
      'someone.notes/note',
      [declared('someone.notes', 'note', '便签')],
      [plugin('someone.notes', '便签本', true)],
      { kind: 'undrawn', title: '便签', name: '便签本' },
    ],
    [
      'a type of a plugin that is off',
      'someone.notes/note',
      [declared('someone.notes', 'note', '便签', false)],
      [plugin('someone.notes', '便签本', false)],
      { kind: 'off', title: '便签', plugin: 'someone.notes', name: '便签本' },
    ],
    [
      'a type of a plugin that waits for consent',
      'someone.notes/note',
      [declared('someone.notes', 'note', '便签', false)],
      [plugin('someone.notes', '便签本', true, 'needs-consent')],
      { kind: 'consent', title: '便签', plugin: 'someone.notes', name: '便签本' },
    ],
    [
      'a type of a plugin not installed',
      'someone.thing/box',
      app,
      [],
      { kind: 'missing', title: 'someone.thing/box', plugin: 'someone.thing' },
    ],
    ['a bare type nobody declares', 'sticky', app, [], { kind: 'missing', title: 'sticky', plugin: 'sticky' }],
  ])('shows %s as what it is', (_, type, contributions, plugins, expected) => {
    expect(resolveNodeType(type, contributions, plugins)).toEqual(expected)
  })
})
