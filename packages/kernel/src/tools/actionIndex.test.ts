import { builtinCommands, equal } from '@picreation/core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { z } from 'zod'
import { appCommands } from '../commands'
import { builtinTools } from '../fixtures/builtinTools'
import { dispatching } from '../fixtures/dispatching'
import { ADMIN_CALLS } from '../shared/admin'
import { CALLS } from '../shared/api'
import { workerCalls } from '../shared/calls/worker'
import { PLACES, risksOf, type CatalogueEntry } from '../shared/catalogue'
import { GATEWAY_CALLS } from '../shared/gateway'
import type { CallTable } from '../shared/rpc'
import { actions, personOnly, registerFindAction, settingCall } from './actionIndex'
import { importArgs } from './actionImports'
import { MAX_TEXT } from './dispatcher'
import { pageInputs } from './pageActions'
import { batchRead, readPlumbing, storedRead } from './readPlumbing'

let dir: string
let fixture: Awaited<ReturnType<typeof dispatching>>
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-find-'))
  fixture = await dispatching(dir)
  registerFindAction(fixture.registry)
})
afterAll(async () => {
  await fixture.session.close()
  await rm(dir, { recursive: true, force: true })
})

interface Page {
  hits: (Pick<CatalogueEntry, 'id' | 'title' | 'args' | 'risks' | 'undo' | 'shows'> & {
    example?: unknown
    returns?: string
    schemaPart?: string
    tool?: string
  })[]
  total: number
  places?: { at: string; title: string; count: number }[]
  next?: { offset: number; schemaOffset?: number }
}

async function find(args: object): Promise<Page> {
  const result = await fixture.call('find_action', args, { tier: 'read', audience: 'mcp', mode: 'review' })
  expect(result.isError, result.text.slice(0, 250)).toBeUndefined()
  expect(result.text.length).toBeLessThanOrEqual(MAX_TEXT)
  return JSON.parse(result.text) as Page
}

it('finds every action by the exact title a person sees, even when many other titles contain it', async () => {
  for (const { title, id } of actions().values()) {
    const { hits } = await find({ words: title })
    expect(
      hits.map((hit) => hit.id),
      title,
    ).toContain(id)
  }
  expect(fixture.waited).toEqual([])
})

it.each([
  ['鼠标', '设置', 'setting.wheel'],
  ['mouse WHEEL', 'settings', 'setting.wheel'],
  ['默认模型', 'settings', 'setting.model'],
  ['默认尺寸', '设置', 'setting.size'],
  ['外观', '设置', 'setting.defaultSky'],
  ['appearance', 'settings', 'setting.motion'],
  ['默认引擎', '', 'runOn'],
  ['默认引擎', '设置', 'runOn'],
  ['set default engine', 'settings', 'runOn'],
  ['模型运行位置', '设置', 'runOn'],
  ['运行于', '画布', 'runOn'],
  ['change default image model', 'settings', 'setting.model'],
  ['默认图片尺寸', '设置', 'setting.size'],
  ['滚轮平移', '设置', 'setting.wheel'],
  ['starry canvas background', 'settings', 'setting.defaultSky'],
  ['canvas background', 'settings', 'shell.saveDeviceBackground'],
  ['runsOn', '', 'runOn'],
  ['语义选区', '', 'queryModels'],
  ['videoEdit', '', 'queryModels'],
  ['台词对齐', '', 'queryModels'],
  ['声音设计', '', 'queryModels'],
  ['export_studio cube', '', 'queryModels'],
  ['export_studio glb', '', 'queryModels'],
  ['3D 骨骼绑定', '', 'queryModels'],
  ['import_manga', '', 'shot.importManga'],
  ['Codex 移除', '设置', 'shell.removeAgent'],
  ['Claude Code 断开', '设置', 'shell.disconnectAgent'],
  ['素材集', '素材库', 'saveCollection'],
  ['新建合集', '素材库', 'saveCollection'],
  ['create collection', 'materials', 'saveCollection'],
  ['加入合集', '素材库', 'addMaterials'],
  ['add to collection', 'materials', 'changeMaterials'],
  ['查看合集', '素材库', 'queryMaterials'],
  ['model folder', '', 'setDownloadFolder'],
  ['触控板始终', '', 'setting.wheel'],
  ['rename project', 'projects', 'renameProject'],
  ['search materials', 'materials', 'queryMaterials'],
  ['project results', 'materials', 'queryMaterials'],
  ['生成结果', '素材库', 'addMaterials'],
  ['提示词', '', 'pipeline'],
  ['批量预览', '', 'pipeline'],
  ['批量核对提示词', '', 'pipeline'],
  ['batch preview prompts', '', 'pipeline'],
  ['node.setParams', '画布', 'node.setParams'],
])('finds %s in %s', async (words, at, expected) => {
  const { hits } = await find({ words, at })
  expect(hits.map(({ id }) => id)).toContain(expected)
})

it.each([
  ['note', 'node.create'],
  ['add sticky note', 'node.create'],
  ['新建便签', 'node.create'],
  ['create prompt snippet', 'node.create'],
  ['rename note', 'node.setParams'],
  ['编辑便签', 'node.setParams'],
  ['move note', 'node.move'],
  ['移动提示词片段', 'node.move'],
  ['remove sticky note', 'node.delete'],
  ['删除便签', 'node.delete'],
])('offers the matching canvas operation first for %s', async (words, id) => {
  const { hits } = await find({ words, at: 'canvas' })
  expect(hits[0]?.id).toBe(id)
})

it.each(['prompt', 'effective prompt', 'submitted prompt', '生效提示词', '查看提交词'])(
  'shows how to check %s across pictures separately from the stored words',
  async (words) => {
    const { hits } = await find({ words })
    const preview = hits.find(({ id }) => id === 'pipeline')
    expect(preview).toMatchObject({ tool: 'read_app', example: ['p1'] })
    expect(preview?.returns).toContain(
      'read_app {"reads":[{"id":"pipeline","args":["p1"],"path":"request.prompt"},{"id":"pipeline","args":["p2"],"path":"request.prompt"}]}',
    )
    expect(preview?.returns).toMatch(/document.*params\.recipe\.prompt/)
  },
)

it.each(['edit prompt', '修改提示词'])('keeps %s on the picture rather than changing a note or snippet', async (words) => {
  const { hits } = await find({ words, at: 'canvas' })
  expect(hits[0]).toMatchObject({ id: 'image.setRecipe', example: { recipe: { prompt: expect.any(String) } } })
})

it.each(['connect prompt snippet', 'connect prompt snippets', 'link prompt snippet', '连接提示词片段', '连线 提示词片段'])(
  'offers to connect, not disconnect, for %s',
  async (words) => {
    const { hits } = await find({ words, at: 'canvas' })
    expect(hits[0]?.id).toBe('edge.connectText')
    expect(hits.map(({ id }) => id)).not.toContain('edge.disconnect')
  },
)

it.each(['detach', 'disconnect prompt', 'unlink prompt snippet', '断开提示词', '断开提示词片段'])(
  'finds the single-link disconnect guide for %s',
  async (words) => {
    const { hits } = await find({ words })
    expect(hits[0]).toMatchObject({ id: 'edge.disconnect', returns: expect.stringContaining('connect {') })
    expect(hits.map(({ id }) => id)).not.toContain('edge.connectText')
  },
)

it('checks for a replaced draft before previewing, detaching and setting just one picture’s prompt', async () => {
  const { hits } = await find({ ids: ['edge.disconnect'] })
  const guide = hits[0]!.returns!
  const tools = builtinTools()
  const examples = Array.from(guide.matchAll(/\b(connect|edit_recipes) (\{.*?\})\./gu), ([, tool, args]) => [
    tool,
    tools.get(tool!)!.input.parse(JSON.parse(args!) as unknown),
  ])
  expect(examples).toEqual([
    ['connect', { links: [{ from: 'x1', to: 'p1', disconnect: true }] }],
    ['edit_recipes', { items: ['p1'], prompt: { set: expect.stringMatching(/\S/) } }],
  ])
  expect(guide).toMatch(/inspect_item.*in place of.*not read.*hidden draft.*read_app/i)
  expect(guide).toMatch(/own words.*read_app .*document.*params\.recipe\.prompt.*pipeline.*request\.prompt.*connect \{/)
  expect(guide).toMatch(/does not freeze.*\{prompt\}/)
  expect(guide).toMatch(/settings.*again/)
})

it.each(['move note', 'move prompt snippet', 'delete prompt', '删除提示词'])('does not offer card deletion for %s', async (words) => {
  expect((await find({ words, at: 'canvas' })).hits.map(({ id }) => id)).not.toContain('node.delete')
})

it.each([
  ['delete prompt snippet', 'node.delete', { ids: ['x1'] }],
  ['删除提示词片段', 'node.delete', { ids: ['x1'] }],
  ['delete text node', 'node.delete', { ids: ['x1'] }],
  ['移动文本节点', 'node.move', { moves: [{ id: 'x1' }] }],
  ['move text node', 'node.move', { moves: [{ id: 'x1' }] }],
  ['move sticky note', 'node.move', { moves: [{ id: 'n1' }] }],
  ['新建提示词片段', 'node.create', { type: 'text' }],
] as const)('uses the right kind of card in the example for %s', async (words, id, example) => {
  const { hits } = await find({ words, at: 'canvas' })
  expect(hits[0]).toMatchObject({ id, example })
})

it.each(['frame', 'resize frame', '移动画框', '调整画框大小'])('finds a usable frame move and resize for %s', async (words) => {
  const { hits } = await find({ words })
  expect(hits[0]).toMatchObject({
    id: 'canvas.arrange',
    tool: 'do_actions',
    example: {
      moves: [{ id: 'f1', position: { x: expect.any(Number), y: expect.any(Number) } }],
      frames: [{ id: 'f1', w: expect.any(Number), h: expect.any(Number) }],
    },
    returns: expect.stringMatching(/members.*moves.*tidy:true.*multiple frames/),
  })
  const guide = hits[0]!.returns
  expect(guide).toMatch(/node\.move.*without resizing/)
  expect(guide).toMatch(/canvas_view.*collapsed.*params\.w.*params\.h/)
  expect(guide).toContain('read_app {"reads":[{"id":"document","args":{"handle":"f1"}}]}')
})

it('offers the default model before a change of where that model runs', async () => {
  const { hits } = await find({ at: '设置', words: '设置默认模型' })
  expect(hits[0]?.id).toBe('setting.model')
})

it('offers places and counts after a miss, and pages summaries without repeating an action', async () => {
  const { hits, places } = await find({ words: 'zzz-not-an-action' })
  expect(hits).toEqual([])
  expect(places?.map((place) => place.at)).toEqual(Object.keys(PLACES))
  const listed = new Set<string>()
  for (const place of places!) {
    const ids: string[] = []
    let next: Page['next'] = { offset: 0 }
    while (next) {
      const page = await find({ at: place.at, ...next })
      ids.push(...page.hits.map(({ id }) => id))
      next = page.next
    }
    expect(ids, place.at).toHaveLength(place.count)
    expect(new Set(ids).size, place.at).toBe(place.count)
    for (const id of ids) listed.add(id)
  }
  expect(listed).toEqual(new Set(actions().keys()))
  const first = await find({})
  expect(first.hits.length).toBeGreaterThanOrEqual(10)
  expect(first.hits.length).toBeLessThanOrEqual(20)
  expect(first.hits[0]).not.toHaveProperty('args')
  const second = await find(first.next!)
  const ids = [...first.hits, ...second.hits].map((hit) => hit.id)
  expect(new Set(ids).size).toBe(ids.length)
})

it('describes read-only plumbing by id but does not offer it as an action', async () => {
  const { hits } = await find({ ids: ['session', 'document', 'settings', 'execute'] })
  expect(hits.map(({ id, tool }) => [id, tool])).toEqual([
    ['session', 'read_app'],
    ['document', 'read_app'],
    ['settings', 'read_app'],
  ])
  expect(hits.some(({ id }) => actions().has(id))).toBe(false)
  expect((await find({ words: 'session' })).hits.map((hit) => hit.id)).not.toContain('session')
})

it('returns schemas even for a short search, and names the action that undoes the change', async () => {
  const { hits } = await find({ words: 'trashProject' })
  expect(hits[0]).toMatchObject({
    id: 'trashProject',
    args: { type: 'array' },
    undo: { by: 'restoreProject' },
    returns: expect.stringContaining('batch'),
  })
})

it('shows where to get a project result id and how to tell whether the library is still indexing', async () => {
  const [add] = (await find({ ids: ['addMaterials'] })).hits
  expect(add).toMatchObject({
    tool: 'do_actions',
    example: [[{ result: expect.stringMatching(/^[^/]+\/[^/]+\/[0-9a-f]{64}\.mp4$/) }]],
    returns: expect.stringContaining('queryMaterials'),
  })
  expect(add!.returns).toContain('tiles[].id')
  expect(add!.returns).toContain('reason')
  const [query, state] = (await find({ ids: ['queryMaterials', 'openMaterials'] })).hits
  expect(query).toMatchObject({ tool: 'read_app', example: [{ in: 'results' }], returns: expect.stringContaining('openMaterials') })
  expect(state).toMatchObject({ tool: 'read_app', example: [], returns: expect.stringContaining('looking') })
  for (const hit of [query, add]) {
    expect(hit?.returns).toMatch(/listProjects.*open:true/)
    expect(hit?.returns).toMatch(/document.*params\.results\[n\]\.asset/)
    expect(hit?.returns).toContain('key/id/asset')
  }
})

it('does not offer page-only plans or spend grants as run arguments', async () => {
  const { hits } = await find({ ids: ['run'] })
  const options = hits[0]!.args?.prefixItems?.[1] as z.core.JSONSchema.BaseSchema
  expect(Object.keys(options.properties ?? {})).toEqual(expect.arrayContaining(['prices', 'shown']))
  expect(options.properties).not.toHaveProperty('planned')
  expect(options.properties).not.toHaveProperty('grant')
  expect(hits[0]!.example).toEqual([['p1']])
})

const tables: Partial<Record<CatalogueEntry['source'], CallTable>> = {
  call: CALLS,
  admin: ADMIN_CALLS,
  gateway: GATEWAY_CALLS,
  worker: workerCalls,
}
const commands = new Map([...builtinCommands, ...appCommands(() => null)].map(({ id, args }) => [id, args]))

function validator({ source, id }: CatalogueEntry): z.ZodType | undefined {
  if (id === 'document' || id === 'settings') return storedRead
  if (id === 'batch') return batchRead
  if (id === 'shot.importManga') return builtinTools().get('import_manga')?.input
  if (source === 'command') return commands.get(id)
  if (source === 'upload') return importArgs
  if (source === 'page' || source === 'shell') return pageInputs[id]
  return tables[source]?.[id]?.args
}

it('round-trips every advertised schema through the text limit, with examples accepted by the real handlers', async () => {
  const all = new Map([...actions(), ...readPlumbing()])
  const ids = [...all.keys()]
  const received: string[] = []
  const errors: string[] = []
  let fragments = ''
  let next: Page['next'] = { offset: 0 }
  while (next) {
    const page = await find({ ids, ...next })
    for (const hit of page.hits) {
      const entry = all.get(hit.id)!
      if (hit.schemaPart !== undefined) {
        fragments += hit.schemaPart
        if (page.next?.schemaOffset) continue
      }
      const schema = fragments ? (JSON.parse(fragments) as unknown) : hit.args
      fragments = ''
      expect(schema, hit.id).toEqual(entry.args)
      expect(schema, hit.id).toBeDefined()
      expect(hit.returns, hit.id).toBeTruthy()
      expect(hit.shows).toBe(entry.shows)
      received.push(hit.id)
      expect(hit.tool === 'person', hit.id).toBe(Object.hasOwn(personOnly, hit.id))
      if (hit.tool === 'person') continue
      const call = entry.through ? settingCall(entry, hit.example) : { id: hit.id, args: hit.example }
      const target = all.get(call.id)!
      const parsed = validator(target)?.safeParse(call.args)
      if (!parsed?.success) errors.push(`${hit.id}: ${JSON.stringify(parsed?.error.issues[0])}`)
      if (entry.through && !equal(risksOf(entry, hit.example), risksOf(target, call.args)))
        errors.push(`${hit.id}: risks differ from ${call.id}`)
    }
    next = page.next
  }
  expect(received).toEqual(ids)
  expect(errors).toEqual([])
})

it.each([
  ['wheel', { wheel: 'pan' }, 'savePreferences'],
  ['effort', { agent: { effort: 'high' } }, 'savePreferences'],
  ['still.glide', { still: { glide: true } }, 'savePreferences'],
  ['size', { width: 512 }, 'saveSettings'],
  ['mirrors', { picks: { hub: 'near' } }, 'saveNetSettings'],
])('maps %s to the original call without inventing other fields', (row, patch, action) => {
  const call = settingCall(actions().get(`setting.${row}`)!, patch)
  expect(call).toEqual({ id: action, args: [patch] })
  expect(validator(actions().get(call.id)!)!.parse(call.args)).toEqual([patch])
})

it.each([
  ['wheel', { wheel: 'pan', budget: null }],
  ['effort', { agent: { effort: 'high', model: 'other' } }],
  ['effort', { 'agent.effort': 'high' }],
  ['size', {}],
  ['still.glide', { still: ['coast'] }],
  ['parallel', { parallel: 1, proxy: 'https://example.org/' }],
])('does not change fields outside the selected %s row', (row, patch) => {
  expect(() => settingCall(actions().get(`setting.${row}`)!, patch)).toThrow(/find_action/)
})
