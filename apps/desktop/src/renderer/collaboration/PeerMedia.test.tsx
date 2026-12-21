import type { PeerDocument, PeerUpdate } from '@picreation/kernel/shared/calls/collaboration'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { PeerLayout, PeerMedia } from './PeerMedia'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const asset = `${'a'.repeat(64)}.png`
const document: PeerDocument = {
  project: '海边灯塔',
  document: 'd71f8790-7d78-4b4d-bcd1-1d554789dbb7',
  rev: 1,
  name: '第一场',
  items: [],
  media: [{ asset, kind: 'image', name: '灯塔' }],
}

beforeEach(() => {
  vi.spyOn(api, 'peerMedia').mockResolvedValue(undefined)
})

it('confirms the local project before requesting media and keeps the request pending until an outcome', async () => {
  const shown = mount(
    <PeerMedia document={document} room="d71f8790-7d78-4b4d-bcd1-1d554789dbb7" projectName="本机短片" transfer={undefined} />,
  )

  await shown.click('获取图片')
  await shown.settle()
  expect(api.peerMedia).not.toHaveBeenCalled()
  expect(shown.text()).toContain('将存入本机项目「本机短片」')
  await shown.click('确认获取')
  expect(api.peerMedia).toHaveBeenCalledOnce()
  expect(shown.said()).toContain('已请求')

  await shown.click('已请求')
  expect(api.peerMedia).toHaveBeenCalledOnce()

  const transfer: PeerUpdate['transfer'] = { asset, state: 'ready', done: 1, total: 1 }
  shown.show(<PeerMedia document={document} room="d71f8790-7d78-4b4d-bcd1-1d554789dbb7" projectName="本机短片" transfer={transfer} />)
  await shown.settle()
  expect(shown.tagged('img')).toEqual([expect.objectContaining({ src: `assets/${asset}`, alt: '灯塔' })])
})

it('shows media already verified in the local project after remount', async () => {
  const shown = mount(
    <PeerMedia
      document={document}
      room="d71f8790-7d78-4b4d-bcd1-1d554789dbb7"
      projectName="本机短片"
      transfer={undefined}
      availableMedia={[asset]}
    />,
  )

  await shown.settle()

  expect(shown.tagged('img')).toEqual([expect.objectContaining({ src: `assets/${asset}`, alt: '灯塔' })])
  expect(shown.said()).not.toContain('获取图片')
})

it('makes a failed transfer retryable without hiding its short error', async () => {
  const failed: PeerUpdate['transfer'] = { asset, state: 'failed', done: 0, total: 1, error: '连接已断开' }
  const shown = mount(
    <PeerMedia document={document} room="d71f8790-7d78-4b4d-bcd1-1d554789dbb7" projectName="本机短片" transfer={failed} />,
  )

  await shown.settle()
  expect(shown.said()).toContain('重试')
  expect(shown.text()).toContain('连接已断开')
  await shown.click('重试')
  await shown.click('确认获取')
  expect(api.peerMedia).toHaveBeenCalledWith('d71f8790-7d78-4b4d-bcd1-1d554789dbb7', asset)
})

it('cancels the first media confirmation without sending a request', async () => {
  const shown = mount(
    <PeerMedia document={document} room="d71f8790-7d78-4b4d-bcd1-1d554789dbb7" projectName="本机短片" transfer={undefined} />,
  )

  await shown.click('获取图片')
  await shown.click('取消')

  expect(api.peerMedia).not.toHaveBeenCalled()
  expect(shown.said()).toContain('获取图片')
})

it('turns a canvas-card drag into one position update', async () => {
  const onMove = vi.fn()
  const shown = mount(
    <PeerLayout
      document={{ ...document, layout: [{ id: 'card', kind: 'text', x: 10, y: 20 }] }}
      ready={new Set()}
      editable
      onMove={onMove}
    />,
  )

  await shown.fire('pointerdown', 'peer-layout-card', { clientX: 100, clientY: 200, pointerId: 1 })
  await shown.fire('pointermove', 'peer-map', { clientX: 130, clientY: 240, pointerId: 1 })
  await shown.fire('pointerup', 'peer-map', { clientX: 130, clientY: 240, pointerId: 1 })

  expect(onMove).toHaveBeenCalledWith('card', 40, 60)
})

it('does not create a position draft for a click or a cancelled drag', async () => {
  const onMove = vi.fn()
  const shown = mount(
    <PeerLayout
      document={{ ...document, layout: [{ id: 'card', kind: 'text', x: 10, y: 20 }] }}
      ready={new Set()}
      editable
      onMove={onMove}
    />,
  )

  await shown.fire('pointerdown', 'peer-layout-card', { clientX: 100, clientY: 200, pointerId: 1 })
  await shown.fire('pointerup', 'peer-map', { clientX: 100, clientY: 200, pointerId: 1 })
  await shown.fire('pointerdown', 'peer-layout-card', { clientX: 100, clientY: 200, pointerId: 2 })
  await shown.fire('pointermove', 'peer-map', { clientX: 130, clientY: 240, pointerId: 2 })
  await shown.fire('pointercancel', 'peer-map', { clientX: 130, clientY: 240, pointerId: 2 })

  expect(onMove).not.toHaveBeenCalled()
})

it('keeps the last dragged coordinate as the next drag origin', async () => {
  const onMove = vi.fn()
  const shown = mount(
    <PeerLayout
      document={{ ...document, layout: [{ id: 'card', kind: 'text', x: 10, y: 20 }] }}
      ready={new Set()}
      editable
      onMove={onMove}
    />,
  )

  await shown.fire('pointerdown', 'peer-layout-card', { clientX: 100, clientY: 200, pointerId: 1 })
  await shown.fire('pointerup', 'peer-map', { clientX: 130, clientY: 240, pointerId: 1 })
  await shown.fire('pointerdown', 'peer-layout-card', { clientX: 130, clientY: 240, pointerId: 2 })
  await shown.fire('pointerup', 'peer-map', { clientX: 140, clientY: 250, pointerId: 2 })

  expect(onMove).toHaveBeenNthCalledWith(1, 'card', 40, 60)
  expect(onMove).toHaveBeenNthCalledWith(2, 'card', 50, 70)
})

it('uses a finite empty-canvas view box', () => {
  const shown = mount(<PeerLayout document={{ ...document, layout: [] }} ready={new Set()} />)

  expect(shown.tagged('svg')).toEqual([expect.objectContaining({ viewBox: '0 0 232 158' })])
})
