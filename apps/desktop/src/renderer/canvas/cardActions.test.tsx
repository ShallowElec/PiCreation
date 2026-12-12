import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import shellCss from '../shell.css?raw'
import { mount } from '../fakeDom'
import { canDragOut, dragOut } from '../shell'
import { Store } from '../store'
import type { MenuEntry } from './AddPanel'
import { useAdding } from './hooks/useAdding'
import { incoming } from './incoming'
import { SelectionBar } from './SelectionBar'
import { CardTools } from './SelectionToolbar'

// The page in a browser: the page's modules read the window and location at import. React checks the window for a
// focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux', clipboard: { writeText: vi.fn(() => Promise.resolve()) } })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Where a menu opens is measured against the window.
  vi.stubGlobal('innerWidth', 1920)
  vi.stubGlobal('innerHeight', 1080)
})

// The page as the desktop app's would be once a picture's file can be handed to the system, which a test turns on.
vi.mock(import('../shell'), async (original) => ({
  ...(await original()),
  canDragOut: vi.fn(() => false),
  dragOut: vi.fn(() => Promise.resolve()),
}))

const none = () => undefined
const backend = { models: [], backends: [], runsOn: {} }

/** Picture `p` alone in the project, liked, with a recipe or imported, on a page whose token holds `scopes`. */
function page(scopes: string[], recipe: boolean) {
  const params = {
    name: '灯塔',
    recipe: recipe ? defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, backend as never, '灯塔') : null,
    results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3, liked: true }],
    current: 0,
    size: 320,
  }
  return new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
      runs: [],
      backend,
      contributions: { entries: [] },
      downloads: { downloads: [] },
      preferences: { keys: {} },
      principal: { scopes },
    } as unknown as Session,
    { state: 'idle' },
  )
}

it.each([
  ['a page that may edit and run, on a picture it can edit', ['view', 'edit', 'run'], true, true],
  ['a page that may only look', ['view'], true, true],
  ['an imported picture no step can edit', ['view', 'edit', 'run'], false, false],
])('the toolbar and the right-click menu of the one picture selected offer the same actions: %s', async (_, scopes, recipe, editable) => {
  const store = page(scopes, recipe)
  const verbs = { variant: none, draw: none, focus: none, ...(editable && { edit: none }) }
  const got: { menu?: (MenuEntry | 'line')[] } = {}
  function Menu() {
    const adding = useAdding({ store, scene: { selected: new Set(['p']) }, verbs: () => verbs } as unknown as Parameters<
      typeof useAdding
    >[0])
    got.menu = adding.cardEntries('p')
    return null
  }
  await mount(<Menu />).settle()
  const toolbar = mount(<CardTools store={store} id="p" verbs={verbs} />)
  await toolbar.click('更多')
  // The toolbar names an action first, then what it does or its key; only the menu has 粘贴.
  const offered = toolbar.said().filter((name) => name !== '更多')
  const listed = (got.menu ?? []).flatMap((e) => (e === 'line' || e.label === '粘贴' ? [] : [e.label]))
  expect({ count: offered.length, all: listed.every((label) => offered.some((name) => name.startsWith(label))) }).toEqual({
    count: listed.length,
    all: true,
  })
})

it('复制参数 in the toolbar’s ⋯ copies the picture’s recipe as a file a paste takes back in', async () => {
  const toolbar = mount(<CardTools store={page(['view', 'edit', 'run'], true)} id="p" verbs={{ variant: none, draw: none }} />)
  await toolbar.click('更多')
  await toolbar.click(toolbar.said().find((name) => name.startsWith('复制参数')) ?? '')
  const text = String(vi.mocked(navigator.clipboard.writeText).mock.calls[0]?.[0])
  const pasted = incoming([], (type) => (type === 'text/plain' ? text : ''))
  const names = pasted?.kind === 'recipes' && (JSON.parse(pasted.text) as { pictures: { name: string }[] }).pictures.map((p) => p.name)
  expect(names).toEqual(['灯塔'])
})

it('参数网格… in the toolbar’s ⋯ opens the folded inspector at 对比与网格, with the picture’s grid form open', async () => {
  const store = page(['view', 'edit', 'run'], true)
  store.set({ inspectorFolded: true, foldedSections: ['提示词', '对比与网格'] })
  const toolbar = mount(<CardTools store={store} id="p" verbs={{ variant: none, draw: none }} />)
  await toolbar.click('更多')
  await toolbar.click(toolbar.said().find((name) => name.startsWith('参数网格…')) ?? '')
  const { inspectorFolded, foldedSections, sweeping } = store.state
  expect({ inspectorFolded, foldedSections, sweeping }).toEqual({ inspectorFolded: false, foldedSections: ['提示词'], sweeping: 'p' })
})

it.each([
  ['置于顶层', 'front'],
  ['置于底层', 'back'],
])('%s in the toolbar’s ⋯ sends node.reorder to the %s for the picture', async (label, to) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: undefined, rev: 1 })
  const toolbar = mount(<CardTools store={page(['view', 'edit', 'run'], true)} id="p" verbs={{ variant: none, draw: none }} />)
  await toolbar.click('更多')
  await toolbar.click(label)
  expect(execute.mock.calls.map(([request]) => request)).toEqual([{ command: 'node.reorder', args: { ids: ['p'], to } }])
})

/** The right-click menu of the first of `selected`, all of them selected, as the canvas lists it. */
async function menuOf(store: Store, selected: string[], extra: object = {}): Promise<(MenuEntry | 'line')[]> {
  const got: { menu?: (MenuEntry | 'line')[] } = {}
  function Menu() {
    const verbs = () => ({ variant: none, draw: none })
    const adding = useAdding({ store, scene: { selected: new Set(selected) }, verbs, ...extra } as unknown as Parameters<
      typeof useAdding
    >[0])
    got.menu = adding.cardEntries(selected[0] ?? '')
    return null
  }
  await mount(<Menu />).settle()
  return got.menu ?? []
}
const entry = (menu: (MenuEntry | 'line')[], label: string) => menu.find((e): e is MenuEntry => e !== 'line' && e.label === label)

it('the right-click menu of several pictures offers 对比, 编组 and what the selection bar’s 导出 does', async () => {
  const store = page(['view', 'edit', 'run', 'own'], true)
  const p = store.state.doc.nodes.p!
  store.set({ doc: { ...store.state.doc, nodes: { p, q: { ...p, id: 'q', position: { x: 400, y: 0 } } } } })
  const compare = vi.fn()
  const menu = await menuOf(store, ['p', 'q'], { several: { compare, group: none } })
  entry(menu, '对比')?.run()
  const offered = ['对比', '编组', '导出图片', '拼图', '分享链接', '导出参数'].filter((label) => entry(menu, label))
  expect({ offered, compared: compare.mock.calls.length }).toEqual({
    offered: ['对比', '编组', '导出图片', '拼图', '分享链接', '导出参数'],
    compared: 1,
  })
})

it('the right-click menu of a picture the desktop app can hand out offers 拖出到其他应用, whose drag hands over its file', async () => {
  vi.mocked(canDragOut).mockReturnValue(true)
  const menu = await menuOf(page(['view', 'edit', 'run'], true), ['p'])
  entry(menu, '拖出到其他应用')?.drag?.()
  expect(vi.mocked(dragOut)).toHaveBeenCalledWith('/projects/sea', `${'a'.repeat(64)}.png`, '灯塔')
})

it.each([
  ['a page that owns the project', ['view', 'edit', 'run', 'own']],
  ['a page that may not share', ['view', 'edit', 'run']],
])('the selection bar’s 导出 offers what the right-click menu of the pictures does: %s', async (_, scopes) => {
  const store = page(scopes, true)
  const p = store.state.doc.nodes.p!
  store.set({ doc: { ...store.state.doc, nodes: { p, q: { ...p, id: 'q', position: { x: 400, y: 0 } } } } })
  const several = { compare: none, group: none }
  const menu = await menuOf(store, ['p', 'q'], { several })
  const items = ['p', 'q'].map((id) => ({ id, rect: { x: 0, y: 0, w: 1, h: 1 } }))
  const bar = mount(<SelectionBar store={store} ids={['p', 'q']} items={items} label="已选 2 张" several={several} onTidy={none} />)
  const before = bar.said()
  await bar.click('导出')
  // A row reads out as its label, then its key.
  const rows = bar.said().filter((name) => !before.includes(name))
  const delivered = ['导出图片', '拼图', '分享链接', '导出参数'].flatMap((label) => {
    const e = entry(menu, label)
    return e ? [`${e.label}${e.hint ?? ''}`] : []
  })
  expect(rows).toEqual(delivered)
})

it('one picture selected offers what 导出 holds for several, with 拼图 greyed in place, saying why', async () => {
  const menu = await menuOf(page(['view', 'edit', 'run', 'own'], true), ['p'])
  const rows = ['导出图片', '拼图', '分享链接', '导出参数'].map((label) => {
    const e = entry(menu, label)
    return [label, e ? (e.disabled ?? 'offered') : 'missing']
  })
  expect(rows).toEqual([
    ['导出图片', 'offered'],
    ['拼图', '再选一张图片才能拼图'],
    ['分享链接', 'offered'],
    ['导出参数', 'offered'],
  ])
})

/** The side shell.css puts the tip of an element of classes `classes` on: beside it where a rule naming one says so. */
function tipSide(classes: string) {
  const named = new Set(classes.split(' ').map((name) => `.${name}`))
  const rules = shellCss.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^}]*)\}/g)
  const beside = [...rules].some(
    ([, selectors = '', body = '']) => selectors.split(',').some((s) => named.has(s.trim())) && /--tip-side:\s*right/.test(body),
  )
  return beside ? 'right' : 'above'
}

it('拼图 greyed in the toolbar’s ⋯ of one picture says what to do in a tip beside the menu, not over the row above', async () => {
  const toolbar = mount(<CardTools store={page(['view', 'edit', 'run', 'own'], true)} id="p" verbs={{ variant: none, draw: none }} />)
  await toolbar.click('更多')
  const row = toolbar.tagged('button').find((b) => b['aria-disabled'] === 'true' && b['data-tip']?.includes('拼图'))
  expect({ tip: row?.['data-tip'], side: tipSide(row?.class ?? '') }).toEqual({ tip: '再选一张图片才能拼图', side: 'right' })
})

it('the right-click menu of a picture sets 删除 and the plugins’ entries apart by a line', async () => {
  const store = page(['view', 'edit', 'run', 'own'], true)
  const plugin = { plugin: 'test.flip', version: '1.0.0', enabled: true, builtIn: false }
  store.set({
    contributions: {
      entries: [
        { ...plugin, kind: 'commands', id: 'flip', data: { title: '水平翻转', effect: 'edit' } },
        { ...plugin, kind: 'menus', id: '0', data: { menu: 'context', command: 'flip' } },
      ],
    } as never,
  })
  const menu = await menuOf(store, ['p'])
  const before = (label: string) => menu[menu.findIndex((e) => e !== 'line' && e.label === label) - 1]
  expect([before('删除'), before('水平翻转')]).toEqual(['line', 'line'])
})

it.each([
  ['one video says 视频', ['v'], ['以此新建视频', '导出视频']],
  ['a video and a picture together say neither', ['v', 'p'], ['导出']],
])('the right-click menu of %s', async (_, selected, labels) => {
  const store = page(['view', 'edit', 'run'], true)
  const p = store.state.doc.nodes.p!
  const params = p.params as { results: object[] }
  const clip = { asset: `${'b'.repeat(64)}.mp4`, kind: 'video', width: 4, height: 3 }
  const v = { ...p, id: 'v', position: { x: 400, y: 0 }, params: { ...params, results: [clip] } }
  store.set({ doc: { ...store.state.doc, nodes: { p, v } } })
  const menu = await menuOf(store, selected, { several: { compare: none, group: none } })
  const said = menu.flatMap((e) => (e === 'line' ? [] : [e.label]))
  expect(said.filter((label) => /^(以此新建|导出(图片|视频)?$)/.test(label))).toEqual(labels)
})

const clipModel = {
  models: [{ id: 'clip', name: 'Clip', backend: 'local', tiers: [], capabilities: ['text-to-video'] }],
  backends: [{ id: 'local', name: '本机', plugin: 'p', ready: true, offers: {} }],
  runsOn: {},
}

it.each([
  ['can run offers it', clipModel, undefined],
  ['cannot run greys it, as the add panel’s 新建视频 is', backend, '未安装：没有能生成视频的模型'],
])('以此新建视频 on a video while a model that makes videos %s', async (_, info, disabled) => {
  const store = page(['view', 'edit', 'run'], true)
  const p = store.state.doc.nodes.p!
  const params = p.params as { results: object[] }
  const clip = { asset: `${'b'.repeat(64)}.mp4`, kind: 'video', width: 4, height: 3 }
  store.set({ backend: info as never, doc: { ...store.state.doc, nodes: { p: { ...p, params: { ...params, results: [clip] } } } } })
  expect(entry(await menuOf(store, ['p']), '以此新建视频')?.disabled).toBe(disabled)
})
