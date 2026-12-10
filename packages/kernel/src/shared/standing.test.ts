import { expect, it } from 'vitest'
import type { BackendInfo, BackendSummary, EnvInfo } from './api'
import { placeBlocker, unreached } from './standing'

const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }

/** Model `m`, offered by backend `b` of plugin `p` alone, which is as `b` says. */
const offeredBy = (b: Partial<BackendSummary>): BackendInfo => ({
  models: [{ id: 'm', name: 'M', backend: 'b', tiers: [], capabilities: ['text-to-image'] }],
  backends: [{ id: 'b', name: '引擎', plugin: 'p', ready: true, offers, ...b }],
  runsOn: {},
})

const env = (state: EnvInfo['state']) => ({ plugin: 'p', state })

it.each<[string, Partial<BackendSummary>, Pick<EnvInfo, 'plugin' | 'state'>[], string | undefined, boolean]>([
  ['an engine whose Python environment is not installed', { ready: false }, [env('absent')], 'uninstalled', false],
  ['an engine installed on its Python environment and not running', { ready: false }, [env('ready')], 'stopped', false],
  ['a platform that refused its key', { cloud: true, key: { state: 'invalid', reason: '401' } }, [], 'key', false],
  ['a platform the last check did not reach', { cloud: true, key: { state: 'unknown', offline: true } }, [], undefined, true],
])('a model on %s stands as its engine or platform does', (_, backend, envs, state, away) => {
  const info = offeredBy(backend)
  expect({ state: placeBlocker(info, envs, 'm', 'b')?.state, away: !!unreached(info, 'b') }).toEqual({ state, away })
})
