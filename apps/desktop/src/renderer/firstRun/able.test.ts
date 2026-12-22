import type { BackendInfo, KeyCheck } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { ableNow } from './able'

// The page in a browser, which has no shell: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

/** One backend with a model that makes pictures from words. */
const running = (backend: object): BackendInfo =>
  ({
    models: [{ id: 'm', name: 'M', backend: 'b', tiers: [], capabilities: ['text-to-image'] }],
    backends: [{ id: 'b', name: '云', plugin: 'b', ready: true, ...backend }],
  }) as unknown as BackendInfo
const nothing = { models: [], backends: [] } as unknown as BackendInfo
const starting: BackendInfo = { ...nothing, starting: true }

it.each<[string, KeyCheck | undefined, boolean]>([
  ['the platform took', { state: 'valid' }, true],
  ['the platform refused', { state: 'invalid', reason: 'API 密钥无效或无权限' }, false],
  ['whose check could not reach the platform', { state: 'unknown', reason: '无法连接平台：检查网络或代理后重试', offline: true }, true],
  ['the platform has no way to tell of', { state: 'unknown' }, true],
  ['not asked about yet', undefined, false],
])('where nothing could make a picture, a key %s makes it %s', (_, key, able) => {
  expect(ableNow(running({ cloud: true, ...(key && { key }) }), false)).toBe(able)
})

it.each<[string, BackendInfo, boolean | undefined, boolean | undefined]>([
  ['nothing is said while the backends start', starting, undefined, undefined],
  ['what was said stays while they start again', starting, true, true],
  ['an engine of this machine can as soon as it runs a model', running({}), false, true],
  ['a key saved in an earlier run can at once, before it is asked about', running({ cloud: true }), undefined, true],
  ['nothing can once the last one goes', nothing, true, false],
])('%s', (_, info, before, able) => {
  expect(ableNow(info, before)).toBe(able)
})
