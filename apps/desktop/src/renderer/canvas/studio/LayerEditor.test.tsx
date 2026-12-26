import { defineCommand, type NodeRecord } from '@picreation/core'
import { IMAGE, readImage, type ImageParams } from '@picreation/kernel/shared/image'
import type { Layer, StudioMedia } from '@picreation/kernel/shared/studio'
import { afterEach, expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { anyArgs, openProject } from '../../fakeProject'
import { LayerEditor } from './LayerEditor'

vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
afterEach(() => {
  vi.restoreAllMocks()
})

const png = (ch: string) => `${ch.repeat(64)}.png`
const source: StudioMedia = { kind: 'image', asset: png('a'), width: 800, height: 400 }
const back: Layer = { asset: png('b'), name: '背景', visible: true, opacity: 1, x: 0, y: 0, scale: 1 }
const front: Layer = { ...back, asset: png('c'), name: '风筝' }
const params: ImageParams = {
  name: '春天',
  recipe: null,
  size: 240,
  current: 0,
  steps: [],
  outputs: {},
  results: [{ ...source, layers: [back, front] }],
}
const paste = defineCommand({
  id: 'canvas.paste',
  title: '粘贴',
  effect: 'edit',
  about: { plumbing: 'a test' },
  args: anyArgs<{ nodes: [Omit<NodeRecord, 'id'>] }>(),
  run(tx, { nodes: [node] }) {
    tx.add('nodes', { ...node, id: 'new' })
    return { ids: ['new'] }
  },
})

async function editor() {
  const original = { id: 'old', type: IMAGE, params, position: { x: 0, y: 0 } }
  const material = { ...original, id: 'flower', params: { ...params, name: '花', results: [{ ...source, asset: png('d') }] } }
  const { store, nodes } = openProject(
    [paste],
    { nodes: { old: original, flower: material }, edges: {} },
    { principal: { scopes: ['view', 'edit'] } },
  )
  const compose = vi
    .spyOn(api, 'composeLayers')
    .mockImplementation(async ({ layers }) => ({ asset: png('e'), width: source.width, height: source.height, layers }))
  const split = vi.fn(),
    applied = vi.fn(),
    dirty = vi.fn()
  const page = mount(
    <LayerEditor
      store={store}
      id="old"
      resultIndex={0}
      source={source}
      layers={[back, front]}
      onSplit={split}
      onApplied={applied}
      onDirty={dirty}
      onBusy={vi.fn()}
    />,
  )
  await page.fire('load', '图层预览 1')
  await page.fire('load', '图层预览 2')
  const pointer = (type: string, clientX: number, clientY: number, at = '图层画布') =>
    page.fire(
      type,
      at,
      { pointerId: 1, isPrimary: true, button: 0, clientX, clientY },
      { getBoundingClientRect: () => ({ left: 20, top: 10, width: 400, height: 200 }) },
    )
  return { page, pointer, store, nodes, compose, split, applied, dirty }
}

it('pastes a separately editable stack in back-to-front order and leaves the source unchanged', async () => {
  const { page, store, nodes, applied } = await editor()
  await page.click('隐藏图层 1')
  await page.type('不透明度', '60')
  await page.type('缩放', '50')
  await page.click('替换素材')
  await page.click('选择素材：花')
  await page.fire('load', '图层预览 2')
  await page.click('下移一层')
  await page.click('应用为新卡片')
  expect(readImage(nodes().old)).toEqual(params)
  expect(readImage(nodes().new)).toMatchObject({
    recipe: null,
    results: [
      {
        asset: png('e'),
        layers: [
          { ...front, asset: png('d'), scale: 0.5, x: 0.25, y: 0.25, opacity: 0.6 },
          { ...back, visible: false },
        ],
      },
    ],
  })
  expect(store.state.showNode).toBe('new')
  expect(applied).toHaveBeenCalledOnce()
})

it('treats a drag as one edit, drops cancelled movement and moves just the selected source by image pixels on the keyboard', async () => {
  const { page, pointer, dirty, nodes } = await editor()
  await page.click('选择图层 1')
  await pointer('pointerdown', 220, 110)
  await pointer('pointermove', 120, 60)
  expect(page.styleOf('layer-frame')).toMatchObject({ left: '-25%', top: '-25%' })
  await pointer('pointercancel', 120, 60)
  expect(page.styleOf('layer-frame')).toMatchObject({ left: '0%', top: '0%' })
  await pointer('pointerdown', 220, 110)
  await pointer('pointermove', 320, 60)
  await pointer('pointerup', 320, 110)
  await page.click('撤销图层编辑')
  expect(dirty).toHaveBeenLastCalledWith(false)
  await page.click('重做图层编辑')
  await page.key('ArrowDown')
  await page.click('应用为新卡片')
  expect(readImage(nodes().new)?.results[0]?.layers).toEqual([{ ...back, x: 0.25, y: 1 / 400 }, front])
})

it('restores a removed layer at its old depth, keeping independent edits made after the removal', async () => {
  const { page, nodes } = await editor()
  await page.click('选择图层 1')
  await page.click('移除图层')
  await page.type('不透明度', '25')
  await page.click('恢复移除的图层')
  await page.click('应用为新卡片')
  expect(readImage(nodes().new)?.results[0]?.layers).toEqual([back, { ...front, opacity: 0.25 }])
})

it('recursively splits only the selected original even if hidden, and can add it as a plain material without closing the stack', async () => {
  const { page, split, applied, nodes } = await editor()
  await page.click('隐藏图层 2')
  await page.type('缩放', '175')
  await page.click('拆分选中层')
  expect(split).toHaveBeenCalledWith({ ...source, asset: front.asset })
  await page.click('转素材卡')
  expect(readImage(nodes().new)?.results).toEqual([{ asset: front.asset, width: 800, height: 400 }])
  expect(applied).not.toHaveBeenCalled()
})

it('enables parallax only for visible depth and keeps the editable stack after an export fails', async () => {
  const { page, nodes } = await editor()
  const button = () => page.tagged('button').find((b) => b['aria-label'] === '导出视差动图')
  await page.type('不透明度', '0')
  expect(button()).toHaveProperty('disabled')
  await page.type('不透明度', '60')
  await page.click('隐藏图层 1')
  expect(button()).toHaveProperty('disabled')
  await page.click('显示图层 1')
  expect(button()).not.toHaveProperty('disabled')
  const request = vi.spyOn(api, 'prepareLayers').mockRejectedValue(new Error('图层文件过大'))
  await page.click('导出视差动图')
  expect(request).toHaveBeenCalledWith(expect.objectContaining({ layers: [back, { ...front, opacity: 0.6 }] }), 'webp')
  expect(page.text()).toContain('图层文件过大')
  await page.click('应用为新卡片')
  expect(readImage(nodes().new)?.results[0]?.layers?.[1]?.opacity).toBe(0.6)
})

it('blocks a stale paste if the document changes while composing', async () => {
  const { page, store, nodes, compose, applied } = await editor()
  compose.mockImplementationOnce(async ({ layers }) => {
    store.set({ documentId: 'other', doc: { nodes: {}, edges: {} } })
    return { ...source, layers }
  })
  await page.click('应用为新卡片')
  expect(nodes().new).toBeUndefined()
  expect(page.text()).toContain('已更改')
  expect(applied).not.toHaveBeenCalled()
})
