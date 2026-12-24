import type { Session } from '@picreation/kernel/shared/api'
import { afterEach, expect, it, vi } from 'vitest'
import { backgroundKey, DEFAULT_BACKGROUND, isBackgroundImage, saveBackground } from './background'
import { api } from './bridge'
import { Store } from './store'
import { toast } from './toast'

vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

vi.mock(import('./toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

afterEach(() => vi.unstubAllGlobals())

const page = (sky = false) =>
  new Store(
    {
      document: { nodes: {}, edges: {} },
      rev: 0,
      runs: [],
      project: { dir: '/a' },
      preferences: { sky },
      principal: { id: 'device-a', account: 'lin', scopes: [] },
    } as unknown as Session,
    { state: 'idle' },
  )

it('starts with a solid background before this device restores its saved choice', () => {
  expect([page(false).state.background, page(true).state.background]).toEqual([DEFAULT_BACKGROUND, DEFAULT_BACKGROUND])
})

it('uses the same local background key for one account across devices', () => {
  expect(backgroundKey({ account: 'lin', id: 'device-a' })).toBe(backgroundKey({ account: 'lin', id: 'device-b' }))
  expect(backgroundKey({ account: 'lin', id: 'device-a' })).not.toBe(backgroundKey({ account: 'rui', id: 'device-a' }))
  expect(backgroundKey({ account: '', id: 'device-a' })).toBe('device-a')
})

it('accepts only the raster image files a canvas background can use', () => {
  expect(isBackgroundImage(new Blob(['image'], { type: 'image/png' }))).toBe(true)
  expect(isBackgroundImage(new Blob(['image'], { type: 'image/jpeg' }))).toBe(true)
  expect(isBackgroundImage(new Blob(['image'], { type: 'image/webp' }))).toBe(true)
  expect(isBackgroundImage(new Blob(['image'], { type: 'image/avif' }))).toBe(false)
  expect(isBackgroundImage(new Blob(['image'], { type: 'text/plain' }))).toBe(false)
})

it('keeps a remembered image while another background mode is chosen', () => {
  const store = page()
  const image = new Blob(['image'], { type: 'image/png' })
  saveBackground(store, { kind: 'image', color: '#123456', brightness: 72, image })
  saveBackground(store, { kind: 'sky' })
  expect(store.state.background).toEqual({ kind: 'sky', color: '#123456', brightness: 72, image })
})

it('refuses invalid background values without replacing the current background', () => {
  const store = page()
  saveBackground(store, { color: 'navy' })
  saveBackground(store, { brightness: 201 })
  saveBackground(store, { image: new Blob(['text'], { type: 'text/plain' }) })
  saveBackground(store, { kind: 'image' })
  expect(store.state.background).toEqual(DEFAULT_BACKGROUND)
  expect(vi.mocked(toast)).toHaveBeenCalledTimes(4)
})

it('says that a background could not be saved, with the browser’s own words behind 详情', async () => {
  const open = () => {
    throw new Error('The operation is insecure.')
  }
  vi.stubGlobal('indexedDB', { open })
  saveBackground(page(), { kind: 'solid', color: '#102030' })
  await vi.waitFor(() =>
    expect(toast).toHaveBeenLastCalledWith('无法保存此设备的背景，请重试', 8000, undefined, 'The operation is insecure.'),
  )
})

it('does not let a later server preference update change this device background', () => {
  const store = page(true)
  saveBackground(store, { kind: 'solid', color: '#102030' })
  store.set({ preferences: { ...store.state.preferences, sky: true } })
  expect(store.state.background).toEqual({ ...DEFAULT_BACKGROUND, color: '#102030' })
})

it('resets a previous account background before restoring a different account', async () => {
  const store = page()
  store.set({ background: { kind: 'image', color: '#123456', brightness: 72, image: new Blob(['image'], { type: 'image/png' }) } })
  vi.spyOn(api, 'session').mockResolvedValue({
    document: { nodes: {}, edges: {} },
    rev: 0,
    runs: [],
    project: { dir: '/a' },
    preferences: { sky: false },
    principal: { id: 'device-b', account: 'rui', scopes: [] },
  } as unknown as Session)
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  await store.reload()
  expect(store.state.background).toEqual(DEFAULT_BACKGROUND)
  warn.mockRestore()
})
