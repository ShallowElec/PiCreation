import type { PeerDocument, PeerUpdate } from '@picreation/kernel/shared/calls/collaboration'
import { beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { PeerMedia } from './PeerMedia'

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

it('keeps a requested download pending until the transfer reports an outcome', async () => {
  const shown = mount(<PeerMedia document={document} room="d71f8790-7d78-4b4d-bcd1-1d554789dbb7" transfer={undefined} />)

  await shown.click('获取图片')
  await shown.settle()
  expect(api.peerMedia).toHaveBeenCalledOnce()
  expect(shown.said()).toContain('已请求')

  await shown.click('已请求')
  expect(api.peerMedia).toHaveBeenCalledOnce()

  const transfer: PeerUpdate['transfer'] = { asset, state: 'ready', done: 1, total: 1 }
  shown.show(<PeerMedia document={document} room="d71f8790-7d78-4b4d-bcd1-1d554789dbb7" transfer={transfer} />)
  await shown.settle()
  expect(shown.tagged('img')).toEqual([expect.objectContaining({ src: `assets/${asset}`, alt: '灯塔' })])
})

it('shows media already verified in the local project after remount', async () => {
  const shown = mount(
    <PeerMedia document={document} room="d71f8790-7d78-4b4d-bcd1-1d554789dbb7" transfer={undefined} availableMedia={[asset]} />,
  )

  await shown.settle()

  expect(shown.tagged('img')).toEqual([expect.objectContaining({ src: `assets/${asset}`, alt: '灯塔' })])
  expect(shown.said()).not.toContain('获取图片')
})

it('makes a failed transfer retryable without hiding its short error', async () => {
  const failed: PeerUpdate['transfer'] = { asset, state: 'failed', done: 0, total: 1, error: '连接已断开' }
  const shown = mount(<PeerMedia document={document} room="d71f8790-7d78-4b4d-bcd1-1d554789dbb7" transfer={failed} />)

  await shown.settle()
  expect(shown.said()).toContain('重试')
  expect(shown.text()).toContain('连接已断开')
  await shown.click('重试')
  expect(api.peerMedia).toHaveBeenCalledWith('d71f8790-7d78-4b4d-bcd1-1d554789dbb7', asset)
})
