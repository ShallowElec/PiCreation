import { describe, expect, it, vi } from 'vitest'
import type { Manifest } from '@picreation/plugin-api'
import { APP_MANIFEST } from '../appManifest'
import { Contributions } from '../contributions'
import { runtimesCalls } from '../shared/calls/runtimes'
import { bindCalls } from '.'
import { runtimesRoutes } from './runtimes'

const ENV = { id: 'diffusers', name: 'Diffusers 运行环境', project: 'python/', python: '3.12', torch: true }

/** The calls over a fake PythonEnvs that lists plugin `picreation.a`'s one environment, the plugin turned on or off. */
function serve(enabled = true) {
  const contributions = new Contributions(APP_MANIFEST, () => {})
  const manifest: Manifest = {
    schemaVersion: 2,
    id: 'picreation.a',
    version: '1.0.0',
    name: 'A',
    engines: { '@picreation/plugin-api': '^0.1.0' },
    contributes: { pythonEnvs: [ENV] },
  }
  contributions.rebuild([{ manifest, builtIn: false, enabled }])
  const envs = {
    list: () => [{ plugin: 'picreation.a', id: 'diffusers', name: ENV.name, state: 'absent' as const, previous: false }],
    install: vi.fn(async () => {}),
    cancel: vi.fn(() => {}),
    remove: vi.fn(async () => {}),
    repair: vi.fn(async () => {}),
    rollback: vi.fn(async () => {}),
  }
  // ComfyUI holds memory on the GPU; nothing else of ours does.
  const gpuArbiter = { free: vi.fn(async () => {}) }
  const gpuMonitor = {
    state: () => ({
      devices: [],
      holders: [{ plugin: 'picreation.comfyui', name: 'ComfyUI', bytes: 2 ** 30, busy: false }],
      others: [],
      pressure: 'ok' as const,
    }),
  }
  const { dispatch } = bindCalls(runtimesCalls, runtimesRoutes({ envs, contributions, gpuArbiter, gpuMonitor }))
  return { envs, gpuArbiter, call: (name: keyof typeof runtimesCalls, ...args: unknown[]) => dispatch(name, args, {}) }
}

describe('runtimes routes', () => {
  it.each(['envInstall', 'envCancel', 'envRemove', 'envRepair', 'envRollback'] as const)(
    '%s acts on the environment it names',
    async (name) => {
      const { envs, call } = serve()
      await call(name, 'picreation.a', 'diffusers')
      const method = {
        envInstall: 'install',
        envCancel: 'cancel',
        envRemove: 'remove',
        envRepair: 'repair',
        envRollback: 'rollback',
      } as const
      expect(envs[method[name]].mock.calls).toEqual([['picreation.a', 'diffusers']])
    },
  )

  it.each([
    ['an unknown plugin', 'picreation.b', 'diffusers'],
    ['an unknown environment', 'picreation.a', 'comfyui'],
  ])('refuses %s as not found, before PythonEnvs hears of it', async (_, plugin, id) => {
    const { envs, call } = serve()
    await expect(call('envRepair', plugin, id)).rejects.toMatchObject({ code: 'not-found' })
    expect(envs.repair).not.toHaveBeenCalled()
  })

  it.each([
    ['envInstall', 'refused'],
    ['envRepair', 'refused'],
    ['envRemove', 'done'],
  ] as const)('%s of a turned-off plugin’s environment is %s: it can be removed, not built', async (name, outcome) => {
    const { call } = serve(false)
    const settled = await call(name, 'picreation.a', 'diffusers').then(
      () => 'done',
      (error: { code: string }) => error.code,
    )
    expect(settled).toBe(outcome)
  })

  it('gpuFree asks the holder it names to free its memory', async () => {
    const { gpuArbiter, call } = serve()
    await call('gpuFree', 'picreation.comfyui')
    expect(gpuArbiter.free.mock.calls).toEqual([['picreation.comfyui']])
  })

  it('gpuFree refuses a plugin that holds nothing as not found, before anything is stopped', async () => {
    const { gpuArbiter, call } = serve()
    await expect(call('gpuFree', 'picreation.a')).rejects.toMatchObject({ code: 'not-found' })
    expect(gpuArbiter.free).not.toHaveBeenCalled()
  })
})
