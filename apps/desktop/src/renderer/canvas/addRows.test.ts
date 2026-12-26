import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo, Contribution } from '@picreation/kernel/shared/api'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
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
/**
 * `sketch` takes references, `painter` paints over a picture, `clip` starts videos from words, `motion` needs a first
 * picture and `ending` needs a first and a last picture; `mask` only segments for edit steps.
 * All run on this machine.
 */
const backend = {
  models: [
    { id: 'sketch', name: 'Sketch', backend: 'local', tiers: ['high'], capabilities: ['text-to-image', 'references'] },
    { id: 'painter', name: 'Painter', backend: 'local', tiers: ['high'], capabilities: ['text-to-image', 'image-to-image'] },
    {
      id: 'editor',
      name: 'Editor',
      backend: 'local',
      tiers: ['high'],
      capabilities: ['image-to-image', 'references'],
      imageInputs: { mode: 'source', maxImages: 1, strength: false },
    },
    { id: 'clip', name: 'Clip', backend: 'local', tiers: ['high'], capabilities: ['text-to-video'] },
    { id: 'motion', name: 'Motion', backend: 'local', tiers: ['high'], capabilities: ['image-to-video'] },
    { id: 'ending', name: 'Ending', backend: 'local', tiers: ['high'], capabilities: ['image-to-video', 'last-frame'] },
    { id: 'mask', name: 'Mask', backend: 'local', tiers: ['high'], capabilities: ['segment'] },
  ],
  backends: [{ id: 'local', name: '本机', plugin: 'p', ready: true, offers: offered }],
  runsOn: {},
} as unknown as BackendInfo

const recipe = defaultRecipe(
  { model: 'sketch', tier: 'high', width: 512, height: 512, count: 1 },
  { models: [], ...offered, capabilities: [] },
)
const picture = (id: string, name: string, prompt: string, video = false) => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: {
    name,
    recipe: { ...recipe, prompt },
    results: [{ asset: `${'a'.repeat(64)}.${video ? 'mp4' : 'png'}`, width: 512, height: 512, ...(video ? { kind: 'video' } : {}) }],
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
  entry('editSteps', 'cutout', 'remove-bg', { name: '去背景', media: ['image'], needs: ['segment'], description: '把主体抠出来' }),
  entry('editSteps', 'motion', 'interpolate', { name: '插帧', media: ['video'], needs: ['video-interpolate'] }),
  entry('editSteps', 'cutout', 'old', { name: '旧抠图', media: ['image'], needs: ['segment'], retired: true }),
  entry('nodeTypes', 'notes', 'sticky', { name: '便签', version: 1 }),
]

function rows(
  from: AddFrom,
  o: {
    mayEdit?: boolean
    solo?: string | null
    canEdit?: boolean
    query?: string
    doc?: ProjectDocument
    backend?: BackendInfo
    pasteBlocked?: string
  } = {},
) {
  return addRows({
    from,
    mayEdit: o.mayEdit ?? true,
    doc: o.doc ?? doc,
    backend: o.backend ?? backend,
    envs: [],
    mayInstall: true,
    entries,
    context: { canvas: true, 'scope.edit': true },
    keymap: keymapOf(entries),
    solo: o.solo ?? null,
    canEdit: () => o.canEdit ?? true,
    query: o.query ?? '',
    model: 'sketch',
    now: 0,
    pasteBlocked: o.pasteBlocked,
  })
}
const names = (list: { name: string }[]) => list.map((r) => r.name)

it('from anywhere on the canvas lists the nodes, the models that run, the steps, and the app’s commands that have keys', () => {
  expect(names(rows({ from: 'canvas' }))).toEqual([
    '新建图片',
    '新建视频',
    '新建提示词片段',
    '新建便签',
    '新建画框',
    '导入图片、视频或音频…',
    '便签',
    '写剧本',
    'Sketch',
    'Painter',
    'Editor',
    'Clip',
    'Motion',
    'Ending',
    '去背景',
    '插帧',
    '显示全部',
    '整理',
    '收拾抠图',
  ])
})

it('offers a script-first storyboard entry only from an editable canvas', () => {
  expect(rows({ from: 'canvas' }).find((row) => row.key === 'story:fromScript')?.action).toEqual({ do: 'story' })
  expect(rows({ from: 'canvas' }, { mayEdit: false }).some((row) => row.key === 'story:fromScript')).toBe(false)
  expect(rows({ from: 'output', node: 'lighthouse' }).some((row) => row.key === 'story:fromScript')).toBe(false)
})

it.each(['故事', '剧本', '分镜'])('finds the script-first entry by %s', (query) => {
  expect(shownRows(rows({ from: 'canvas' }), 'all', query, []).map((item) => item.row.key)).toContain('story:fromScript')
})

it('a right-click on empty canvas puts 粘贴 and 全选 at the top', () => {
  expect(names(rows({ from: 'canvas', menu: true }).slice(0, 2))).toEqual(['粘贴', '全选'])
})

it('a page that cannot read the clipboard shows 粘贴 as unavailable and says why', () => {
  expect(rows({ from: 'canvas', menu: true }, { pasteBlocked: '按 Ctrl+V 粘贴' })[0]?.disabled).toBe('按 Ctrl+V 粘贴')
})

it.each([
  ['its platform refused the key', { cloud: true, key: { state: 'invalid', reason: '401' } }, '密钥无效：「火山方舟」拒绝了这个密钥'],
  ['no model makes videos', null, '未安装：没有能生成视频的模型'],
] as const)('新建视频 says why it cannot be added when the only model that makes videos cannot run as %s', (_, ark, why) => {
  const seedance = { id: 'seedance', name: 'Seedance', backend: 'ark', tiers: [], capabilities: ['text-to-video'] }
  const info = {
    models: ark ? [seedance] : [],
    backends: [{ id: 'ark', name: '火山方舟', plugin: 'ark', ready: true, offers: offered, ...ark }],
    runsOn: {},
  } as unknown as BackendInfo
  expect(rows({ from: 'canvas' }, { backend: info }).find((r) => r.name === '新建视频')?.disabled).toBe(why)
})

it('新建视频 names the platform that refused its key before one never set up', () => {
  const offers = [
    { id: 'seedance', backend: 'ark' },
    { id: 'kling', backend: 'fal' },
  ]
  const models = offers.map((m) => ({ ...m, name: m.id, tiers: [], capabilities: ['text-to-video'] }))
  const info = {
    models,
    backends: [
      { id: 'ark', name: '火山方舟', plugin: 'ark', ready: true, offers: offered, cloud: true, missing: 'key' },
      { id: 'fal', name: 'fal.ai', plugin: 'fal', ready: true, offers: offered, cloud: true, key: { state: 'invalid', reason: '401' } },
    ],
    runsOn: {},
  } as unknown as BackendInfo
  expect(rows({ from: 'canvas' }, { backend: info }).find((r) => r.name === '新建视频')?.disabled).toBe(
    '密钥无效：「fal.ai」拒绝了这个密钥',
  )
})

it('lists no model that makes neither pictures nor videos, such as one that only segments for an edit step', () => {
  expect(names(rows({ from: 'canvas' }).filter((r) => r.section === 'models'))).toEqual([
    'Sketch',
    'Painter',
    'Editor',
    'Clip',
    'Motion',
    'Ending',
  ])
})

it.each([
  ['the only place that offers it', ['local'], 'local', '本机'],
  ['nowhere yet when several offer it and none was chosen, to be chosen on first use', ['local', 'web'], undefined, '第一次用时选择'],
])('a model row says it runs at %s', (_, places, runsOn, place) => {
  const two = {
    ...backend,
    models: places.map((at) => ({ ...backend.models[0], backend: at })),
    backends: [...backend.backends, { id: 'web', name: '云', plugin: 'q', ready: true, cloud: true, offers: offered }],
  } as unknown as BackendInfo
  const [row] = rows({ from: 'canvas' }, { backend: two }).filter((r) => r.section === 'models')
  expect([row?.runsOn, row?.about.place]).toEqual([runsOn, place])
})

it.each([
  ['新建图片', 'Sketch', ['参考图']],
  ['新建视频', 'Clip', ['文生视频']],
])('%s’s card says what %s, the model it starts with, can do and where it runs', (name, _, tags) => {
  const row = rows({ from: 'canvas' }).find((r) => r.name === name)
  expect(row?.about).toMatchObject({ tags, place: '本机' })
})

it('a wire let go on empty canvas names each compatible model input instead of turning an image role into a first frame', () => {
  const listed = rows({ from: 'output', node: 'lighthouse' })
  expect(names(listed.filter((r) => r.section === 'nodes'))).toEqual([])
  expect(listed.filter((r) => r.section === 'models').map((r) => [r.name, r.action])).toEqual([
    ['Sketch · 参考图', { do: 'picture', output: 'image', model: 'sketch', role: 'reference' }],
    ['Painter · 底图', { do: 'picture', output: 'image', model: 'painter', role: 'init' }],
    ['Editor · 原图', { do: 'picture', output: 'image', model: 'editor', role: 'init' }],
    ['Motion · 首帧', { do: 'picture', output: 'video', model: 'motion', role: 'first' }],
    ['Ending · 首帧', { do: 'picture', output: 'video', model: 'ending', role: 'first' }],
    ['Ending · 尾帧', { do: 'picture', output: 'video', model: 'ending', role: 'last' }],
  ])
  expect(names(listed.filter((r) => r.section === 'steps'))).toEqual(['去背景'])
})

it('a wire does not offer an unavailable chosen location just because another one runs the model', () => {
  const pinned = { ...backend, runsOn: { motion: 'offline' } }
  const listed = rows({ from: 'output', node: 'lighthouse' }, { backend: pinned })
  expect(names(shownRows(listed, 'video', '', []).map((item) => item.row))).toEqual(['Ending · 首帧', 'Ending · 尾帧'])
})

it('an output menu can open straight to compatible video inputs without hiding its role names', () => {
  const listed = rows({ from: 'output', node: 'lighthouse', category: 'video' })
  expect(names(shownRows(listed, 'video', '', []).map((item) => item.row))).toEqual(['Motion · 首帧', 'Ending · 首帧', 'Ending · 尾帧'])
})

it('the reference shortcut lists reference models without originals, base images or unrelated steps', () => {
  expect(names(rows({ from: 'output', node: 'lighthouse', category: 'image' }))).toEqual(['Sketch · 参考图'])
})

it.each([
  [false, undefined, '免费'],
  [true, undefined, '价格未知'],
  [true, 0, '免费'],
  [true, 0.25, '¥0.25/秒'],
] as const)('describes the actual place and price on input choices (cloud %s, rate %s)', (cloud, rate, expected) => {
  const places = backend.backends.map((b) => ({ ...b, cloud }))
  const models = backend.models.map((m) => ({
    ...m,
    ...(rate === undefined ? {} : { prices: [{ tier: 'high', currency: 'CNY', amount: rate, per: 'second' as const }] }),
  }))
  const listed = rows({ from: 'output', node: 'lighthouse' }, { backend: { ...backend, backends: places, models } })
  expect(listed.find((row) => row.name === 'Motion · 首帧')?.about).toMatchObject({ place: '本机', cost: expected })
})

it('an empty port lists what can feed it: a new picture, an import, and the other pictures, which connect', () => {
  const listed = rows({ from: 'input', node: 'lighthouse', role: 'reference' })
  expect(names(listed)).toEqual(['新建图片', '导入图片…', '港口'])
  expect(listed.at(-1)?.action).toEqual({ do: 'connect', node: 'harbour' })
})

it.each([
  ['the one picture selected', 'lighthouse', true, ['去背景'], undefined],
  ['a selected picture that cannot be edited now, listed but saying so', 'lighthouse', false, ['去背景'], '这张图现在不能编辑'],
])('the edit steps apply to %s', (_, solo, canEdit, steps, why) => {
  const listed = rows({ from: 'canvas' }, { solo, canEdit }).filter((r) => r.section === 'steps')
  expect(names(listed)).toEqual(steps)
  expect(listed.map((r) => r.disabled)).toEqual(steps.map(() => why))
})

it('with nothing selected, each edit step is listed waiting for its own kind of media: a picture, or a video', () => {
  const listed = rows({ from: 'canvas' }, { solo: null }).filter((r) => r.section === 'steps')
  expect(listed.map((r) => [r.name, r.needs, r.disabled])).toEqual([
    ['去背景', 'image', '先选中一张图片'],
    ['插帧', 'video', '先选中一个视频'],
  ])
})

it('an edit step no backend here can run can still be added, saying why it cannot run yet', () => {
  const listed = rows({ from: 'canvas' }).filter((r) => r.section === 'steps')
  expect(listed.map((r) => [r.name, r.unable])).toEqual([
    ['去背景', undefined],
    ['插帧', expect.stringMatching(/^没有能.*的模型/)],
  ])
})

it('a recording is searchable as audio, not eligible as an image reference', () => {
  const card = picture('sound', '脚步', '')
  const recorded = { asset: `${'b'.repeat(64)}.wav`, kind: 'audio', width: 1024, height: 256, duration: 2.5 }
  const sound = { ...card, params: { ...card.params, recipe: null, results: [recorded] } }
  const updated = { ...doc, nodes: { ...doc.nodes, sound } }
  const listed = rows({ from: 'input', node: 'lighthouse', role: 'reference' }, { doc: updated })
  expect(shownRows(listed, 'audio', '', []).map((s) => s.row)).toMatchObject([{ name: '脚步', disabled: '只有图片能作为参考' }])
  expect(names(shownRows(listed, 'image', '', []).map((s) => s.row))).not.toContain('脚步')
})

it('an empty port lists the pictures that cannot feed it last, saying why', () => {
  const tangled = {
    nodes: { ...doc.nodes, reel: picture('reel', '海浪', '海浪', true), pier: picture('pier', '码头', '码头') },
    edges: { e: { id: 'e', from: { node: 'lighthouse', port: 'out' }, to: { node: 'harbour', port: 'reference' } } },
  } as unknown as ProjectDocument
  const listed = rows({ from: 'input', node: 'lighthouse', role: 'reference' }, { doc: tangled }).filter((r) => r.section === 'pictures')
  expect(listed.map((r) => [r.name, r.disabled])).toEqual([
    ['码头', undefined],
    ['港口', '会连成一个圈'],
    ['海浪', '只有图片能作为参考'],
  ])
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
  ['the video chip keeps what makes videos', 'video', ['新建视频', 'Clip', 'Motion', 'Ending']],
  ['the edit chip keeps the steps', 'edit', ['去背景', '插帧']],
  ['the plugin chip keeps the plugins’ nodes and commands', 'plugin', ['便签', '收拾抠图']],
] as const)('%s', (_, chip, kept) => {
  expect(names(shownRows(rows({ from: 'canvas' }), chip, '', []).map((s) => s.row))).toEqual(kept)
})

it('最近 lists what was added last first, once, until a query narrows the list', () => {
  const listed = rows({ from: 'canvas' })
  const shown = shownRows(listed, 'all', '', ['model:clip:video', 'node:frame'])
  expect(shown.slice(0, 2).map((s) => [s.section, s.row.name])).toEqual([
    ['recent', 'Clip'],
    ['recent', '新建画框'],
  ])
  expect(shown.filter((s) => s.row.name === 'Clip')).toHaveLength(1)
  expect(shownRows(listed, 'all', '画', ['node:frame']).some((s) => s.section === 'recent')).toBe(false)
})
