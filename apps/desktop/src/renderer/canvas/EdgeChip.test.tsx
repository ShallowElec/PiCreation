import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { TEXT, type TextMode } from '@picreation/kernel/shared/text'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { EdgeChip, RoleItems } from './EdgeChip'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('断开 in a wire’s menu names the key that deletes as the user bound it', async () => {
  const picture = (id: string) => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe: null, results: [], current: 0, size: 320 },
  })
  const app = { plugin: APP, version: '1.0.0', enabled: true, builtIn: true }
  const store = new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: {
        nodes: { a: picture('a'), b: picture('b') },
        edges: { e: { id: 'e', from: { node: 'a', port: 'image' }, to: { node: 'b', port: 'reference' } } },
      },
      runs: [],
      // The app's 删除 as its index lists it, bound to Delete, and moved to Backspace in 设置 › 快捷键.
      contributions: {
        entries: [
          { ...app, kind: 'commands', id: 'remove', data: { title: '删除所选项', effect: 'destructive' } },
          { ...app, kind: 'keybindings', id: '0', data: { command: 'remove', keys: ['Delete'], when: 'canvas' } },
        ],
      },
      downloads: { downloads: [] },
      preferences: { keys: { remove: ['Backspace'] } },
      principal: { scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(<EdgeChip store={store} id="e" x={0} y={0} />)
  await page.click('参考')
  expect(page.said().filter((name) => name.startsWith('断开'))).toEqual(['断开Backspace'])
})

/** A page on which snippet `t` feeds picture `b` along line `e`, joined as `textMode` says, or drawn before lines chose. */
function textLine(textMode?: TextMode, text = '水彩'): Store {
  const picture = {
    id: 'b',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: 'b', recipe: null, results: [], current: 0, size: 320, ...(textMode && { textMode }) },
  }
  const words = { id: 't', type: TEXT, position: { x: -400, y: 0 }, params: { name: '提示词片段 1', text } }
  return new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: {
        nodes: { b: picture, t: words },
        edges: { e: { id: 'e', from: { node: 't', port: 'text' }, to: { node: 'b', port: 'prompt' } } },
      },
      runs: [],
      contributions: { entries: [] },
      downloads: { downloads: [] },
      preferences: {},
      principal: { scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
}

it('a text’s line offers where its words go in the picture’s prompt, marks the one they go to, and moves them', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  const page = mount(<EdgeChip store={textLine('after')} id="e" x={0} y={0} />)
  await page.click('文本')
  // After the line's own tag, the three joins, the one its words go to marked, then 断开.
  const said = page.said().slice(1, 4)
  await page.click('加在前面')
  expect({ said, sent: execute.mock.calls.at(-1)?.[0] }).toMatchObject({
    said: ['加在前面', '加在后面✓', '替换'],
    sent: { command: 'node.setParams', args: { id: 'b', params: { textMode: 'before' } } },
  })
})

it('a placeholder fixes where the prompt goes, so the wire offers no ineffective ordering options', async () => {
  const page = mount(<EdgeChip store={textLine('after', '一幅{prompt}的水彩画')} id="e" x={0} y={0} />)
  await page.click('文本')
  expect(page.text()).toContain('按 {prompt} 插入')
  expect(page.text()).toContain('断开')
  expect(page.text()).not.toMatch(/加在前面|加在后面|替换/)
})

it('替换 picked on a text’s line drawn before lines chose is stored, so `{prompt}` in its words fills in from then on', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  execute.mockClear()
  const page = mount(<EdgeChip store={textLine(undefined, '{prompt}')} id="e" x={0} y={0} />)
  await page.click('文本')
  await page.click('替换✓')
  expect(execute.mock.calls.map(([call]) => call)).toMatchObject([
    { command: 'node.setParams', args: { id: 'b', params: { textMode: 'replace' } } },
  ])
})

it('a changed model names a legacy alias by the input it actually receives without rewriting it', async () => {
  const backend = {
    models: [
      {
        id: 'reference-only',
        name: 'Reference only',
        backend: 'b',
        tiers: [''],
        capabilities: ['text-to-image', 'image-to-image', 'references'],
        imageInputs: { mode: 'references', strength: false },
      },
    ],
    backends: [
      { id: 'b', name: '本机', plugin: 'p', ready: true, offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] } },
    ],
    runsOn: {},
  } as unknown as BackendInfo
  const target = {
    id: 'b',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: {
      name: 'b',
      recipe: { ...defaultRecipe({ model: 'reference-only', tier: '', width: 512, height: 512, count: 1 }, backend), strength: 0.7 },
      results: [],
      current: 0,
      size: 320,
    },
  }
  const source = {
    id: 'a',
    type: IMAGE,
    position: { x: -400, y: 0 },
    params: { name: 'a', recipe: null, results: [], current: 0, size: 320 },
  }
  const store = new Store(
    {
      document: {
        nodes: { a: source, b: target },
        edges: { e: { id: 'e', from: { node: 'a', port: 'image' }, to: { node: 'b', port: 'init' } } },
      },
      backend,
      runs: [],
      contributions: { entries: [] },
      downloads: { downloads: [] },
      preferences: {},
      principal: { scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(<RoleItems store={store} edge="e" to="b" role="init" roles={['reference']} close={() => undefined} />)
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  await page.click('参考图取内容和风格')
  expect({ said: page.said(), calls: execute.mock.calls }).toEqual({ said: ['参考图取内容和风格✓'], calls: [] })
})

it('does not replace an occupied single-frame input when changing a wire role', () => {
  const picture = (id: string, recipe: object | null) => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe, results: [], current: 0, size: 320 },
  })
  const backend = {
    models: [{ id: 'frames', name: 'Frames', backend: 'b', tiers: [''], capabilities: ['text-to-video', 'image-to-video', 'last-frame'] }],
    backends: [
      { id: 'b', name: '本机', plugin: 'p', ready: true, offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] } },
    ],
    runsOn: {},
  } as unknown as BackendInfo
  const recipe = {
    ...defaultRecipe({ model: 'frames', tier: '', width: 512, height: 512, count: 1 }, backend),
    output: 'video' as const,
  }
  const store = new Store(
    {
      document: {
        nodes: {
          source: picture('source', null),
          target: picture('target', recipe),
        },
        edges: {
          first: { id: 'first', from: { node: 'source', port: 'image' }, to: { node: 'target', port: 'first' } },
          last: { id: 'last', from: { node: 'source', port: 'image' }, to: { node: 'target', port: 'last' } },
        },
      },
      backend,
      runs: [],
      contributions: { entries: [] },
      downloads: { downloads: [] },
      preferences: {},
      principal: { scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(<RoleItems store={store} edge="last" to="target" role="last" roles={['first', 'last']} close={() => undefined} />)
  expect({
    disabled: page.tagged('button').some((button) => button['aria-disabled'] === 'true'),
    said: page.text().includes('首帧已连接'),
  }).toEqual({
    disabled: true,
    said: true,
  })
})

it('does not show a redraw strength the chosen model does not submit', () => {
  const image = (id: string, recipe: object | null) => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe, results: [], current: 0, size: 320, steps: [], outputs: {} },
  })
  const backend = {
    models: [
      {
        id: 'reference-only',
        name: 'Reference only',
        backend: 'b',
        tiers: [''],
        capabilities: ['text-to-image', 'image-to-image', 'references'],
        imageInputs: { mode: 'references', strength: false },
      },
    ],
    backends: [
      { id: 'b', name: '本机', plugin: 'p', ready: true, offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] } },
    ],
    runsOn: {},
  } as unknown as BackendInfo
  const recipe = { ...defaultRecipe({ model: 'reference-only', tier: '', width: 512, height: 512, count: 1 }, backend), strength: 0.7 }
  const store = new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: {
        nodes: { source: image('source', null), target: image('target', recipe) },
        edges: { e: { id: 'e', from: { node: 'source', port: 'image' }, to: { node: 'target', port: 'init' } } },
      },
      backend,
      runs: [],
      contributions: { entries: [] },
      downloads: { downloads: [] },
      preferences: {},
      principal: { scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const page = mount(<EdgeChip store={store} id="e" x={0} y={0} />)
  expect(page.tagged('span').filter((element) => element.class === 'edge-strength')).toEqual([])
})
