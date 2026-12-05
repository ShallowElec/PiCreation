import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo, Contribution } from '@picreation/kernel/shared/api'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { defaultRecipe, IMAGE, type Role } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { keymapOf } from '../keymap'
import { addRows, shownRows, type AddFrom } from './addRows'

// The page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
})

const offered = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
/** `sketch` takes references, `painter` paints over a picture; `clip` makes videos. All run on this machine. */
const backend = {
  models: [
    { id: 'sketch', name: 'Sketch', backend: 'local', tiers: ['high'], capabilities: ['text-to-image', 'references'] },
    { id: 'painter', name: 'Painter', backend: 'local', tiers: ['high'], capabilities: ['text-to-image', 'image-to-image'] },
    { id: 'clip', name: 'Clip', backend: 'local', tiers: ['high'], capabilities: ['text-to-video'] },
  ],
  backends: [{ id: 'local', name: '本机', plugin: 'p', ready: true, offers: offered }],
  runsOn: {},
} as unknown as BackendInfo

const recipe = defaultRecipe(
  { model: 'sketch', tier: 'high', width: 512, height: 512, count: 1 },
  { models: [], ...offered, capabilities: [] },
)
const picture = (id: string, name: string, prompt: string) => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: {
    name,
    recipe: { ...recipe, prompt },
    results: [{ asset: `${'a'.repeat(64)}.png`, width: 512, height: 512 }],
    current: 0,
    size: 260,
    steps: [],
    outputs: {},
  },
})
const doc = {
  nodes: { lighthouse: picture('lighthouse', '灯塔', '海边的灯塔'), harbour: picture('harbour', '港口', '清晨的港口') },
  edges: {},
} as unknown as ProjectDocument

const entry = <K extends Contribution['kind']>(kind: K, plugin: string, id: string, data: object) =>
  ({ kind, plugin, id, data, enabled: true, version: '1', builtIn: plugin === APP }) as unknown as Contribution
const entries = [
  entry('commands', APP, 'fitAll', { title: '显示全部', effect: 'read' }),
  entry('keybindings', APP, 'fitAll', { command: 'fitAll', keys: ['Shift+1'], when: 'canvas' }),
  entry('commands', APP, 'tidy', { title: '整理', effect: 'edit' }),
  entry('keybindings', APP, 'tidy', { command: 'tidy', keys: ['Shift+T'], when: 'canvas' }),
  entry('commands', APP, 'like', { title: '喜欢所选图片', effect: 'edit' }),
  entry('keybindings', APP, 'like', { command: 'like', keys: ['L'], when: 'selection' }),
  entry('commands', APP, 'queue', { title: '队列', effect: 'read' }),
  entry('commands', 'cutout', 'tidyUp', { title: '收拾抠图', effect: 'edit' }),
  entry('editSteps', 'cutout', 'remove-bg', { name: '去背景', media: ['image'], description: '把主体抠出来' }),
  entry('editSteps', 'motion', 'interpolate', { name: '插帧', media: ['video'] }),
  entry('nodeTypes', 'notes', 'sticky', { name: '便签', version: 1 }),
]

function rows(from: AddFrom, o: { mayEdit?: boolean; solo?: string | null; query?: string; role?: Role } = {}) {
  return addRows({
    from,
    mayEdit: o.mayEdit ?? true,
    doc,
    backend,
    entries,
    context: { canvas: true, 'scope.edit': true },
    keymap: keymapOf(entries),
    solo: o.solo ?? null,
    query: o.query ?? '',
    role: o.role ?? 'reference',
    now: 0,
  })
}
const names = (list: { name: string }[]) => list.map((r) => r.name)

it('from anywhere on the canvas lists the nodes, the models that run, the steps, and the app’s commands that have keys', () => {
  expect(names(rows({ from: 'canvas' }))).toEqual([
    '新图片',
    '新视频',
    '画框',
    '导入图片…',
    '便签',
    'Sketch',
    'Painter',
    'Clip',
    '去背景',
    '插帧',
    '显示全部',
    '整理',
    '收拾抠图',
  ])
})

it('a right-click on empty canvas puts 粘贴 and 全选 at the top', () => {
  expect(names(rows({ from: 'canvas', menu: true }).slice(0, 2))).toEqual(['粘贴', '全选'])
})

it.each([
  ['a reference', 'reference', ['Sketch']],
  ['a picture to paint over', 'init', ['Painter']],
] as const)('a wire let go on empty canvas, as %s, lists new pictures and only the models that take it so', (_, role, models) => {
  const listed = rows({ from: 'output', node: 'lighthouse' }, { role })
  expect(names(listed.filter((r) => r.section === 'nodes'))).toEqual(['新图片', '新视频'])
  expect(names(listed.filter((r) => r.section === 'models'))).toEqual(models)
  expect(names(listed.filter((r) => r.section === 'steps'))).toEqual(['去背景'])
})

it('an empty port lists what can feed it: a new picture, an import, and the other pictures, which connect', () => {
  const listed = rows({ from: 'input', node: 'lighthouse', role: 'reference' })
  expect(names(listed)).toEqual(['新图片', '导入图片…', '港口'])
  expect(listed.at(-1)?.action).toEqual({ do: 'connect', node: 'harbour' })
})

it.each([
  ['the one picture selected', 'lighthouse', ['去背景'], undefined],
  ['nothing selected, listed but saying a picture is needed', null, ['去背景', '插帧'], '先选中一张图片'],
])('the edit steps apply to %s', (_, solo, steps, why) => {
  const listed = rows({ from: 'canvas' }, { solo }).filter((r) => r.section === 'steps')
  expect(names(listed)).toEqual(steps)
  expect(listed.map((r) => r.disabled)).toEqual(steps.map(() => why))
})

it('a page that may not edit lists only the pictures found and the commands that only look', () => {
  expect(names(rows({ from: 'canvas' }, { mayEdit: false, query: '灯塔' }))).toEqual(['显示全部', '灯塔'])
})

it('a query finds pictures by their description and keeps the other rows whose name holds it', () => {
  const listed = rows({ from: 'canvas' }, { query: '港口' })
  expect(names(shownRows(listed, 'all', '港口', []).map((s) => s.row))).toEqual(['港口'])
  expect(shownRows(listed, 'all', '港口', [])[0]?.row.action).toEqual({ do: 'go', node: 'harbour' })
})

it.each([
  ['the video chip keeps what makes videos', 'video', ['新视频', 'Clip']],
  ['the edit chip keeps the steps', 'edit', ['去背景', '插帧']],
  ['the plugin chip keeps the plugins’ nodes and commands', 'plugin', ['便签', '收拾抠图']],
] as const)('%s', (_, chip, kept) => {
  expect(names(shownRows(rows({ from: 'canvas' }), chip, '', []).map((s) => s.row))).toEqual(kept)
})

it('最近 lists what was added last first, once, until a query narrows the list', () => {
  const listed = rows({ from: 'canvas' })
  const shown = shownRows(listed, 'all', '', ['model:clip', 'node:frame'])
  expect(shown.slice(0, 2).map((s) => [s.section, s.row.name])).toEqual([
    ['recent', 'Clip'],
    ['recent', '画框'],
  ])
  expect(shown.filter((s) => s.row.name === 'Clip')).toHaveLength(1)
  expect(shownRows(listed, 'all', '画', ['node:frame']).some((s) => s.section === 'recent')).toBe(false)
})
