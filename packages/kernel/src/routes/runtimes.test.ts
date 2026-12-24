import { describe, expect, it, vi } from 'vitest'
import type { Outcome } from '@picreation/core'
import type { Manifest } from '@picreation/plugin-api'
import { APP_MANIFEST } from '../appManifest'
import { Contributions } from '../contributions'
import type { Fix } from '../gpu/fixes'
import type { Request } from '../shared/api'
import type { Principal } from '../shared/auth'
import { runtimesCalls } from '../shared/calls/runtimes'
import { bindCalls } from '.'
import { runtimesRoutes } from './runtimes'

const ENV = { id: 'diffusers', name: 'Diffusers 运行环境', project: 'python/', python: '3.12', torch: true }

/** What node `n`'s failed run offers: freeing ComfyUI's memory, the diffusers plugin's lower-memory mode, a smaller size. */
const FIXES: Fix[] = [
  { label: '释放「ComfyUI」占用的 1.0 GB 并重试', action: { kind: 'free', plugin: 'picreation.comfyui' } },
  { label: '改用省显存模式（较慢）后重试', action: { kind: 'setting', plugin: 'picreation.diffusers', setting: 'vram', value: 'low' } },
  { label: '改为 1728×1728 后重试', action: { kind: 'recipe', recipe: { width: 1728, height: 1728 } } },
  { label: '连接并下载', action: { kind: 'machineDownload', machine: 'm-aaaaaaaaaa', model: 'sha256:abc', size: 1 } },
]

/**
 * The calls over a fake PythonEnvs that lists plugin `picreation.a`'s one environment, the plugin turned on or off,
 * and a session whose node `n` failed with FIXES, and node `s` on its edit steps, run up to `s1`, with the same.
 */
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
  const session = {
    runs: {
      fix: (node: string, index: number) => {
        const kind = node === 'n' ? ('generate' as const) : node === 's' ? ('steps' as const) : undefined
        const fix = FIXES[index]
        return kind && fix && { kind, ...(kind === 'steps' ? { until: 's1' } : {}), fix }
      },
    },
    execute: vi.fn((_request: Request, _principal: Principal | undefined): Outcome => ({ ok: true, result: undefined, rev: 1 })),
  }
  const plugins = { saveSetting: vi.fn(async () => {}) }
  const spend = { run: vi.fn(async () => ({})) }
  const machineModels = { download: vi.fn(async () => 'd1') }
  const { dispatch } = bindCalls(
    runtimesCalls,
    runtimesRoutes({ envs, contributions, gpuArbiter, gpuMonitor, current: () => session, plugins, spend, machineModels }),
  )
  return {
    machineModels,
    envs,
    gpuArbiter,
    session,
    plugins,
    spend,
    call: (name: keyof typeof runtimesCalls, ...args: unknown[]) => dispatch(name, args, {}),
    as: (principal: Principal, name: keyof typeof runtimesCalls, ...args: unknown[]) => dispatch(name, args, { principal, client: 'page' }),
  }
}

/** A person the owner shared the project with, who may do what `scopes` say. */
const person = (...scopes: Principal['scopes']): Principal => ({
  id: 'p1',
  name: '小林',
  kind: 'person',
  scopes,
  createdAt: 0,
  expiresAt: null,
})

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

  it('applyFix makes the fix the kernel stored for that place, then starts the picture again through the budget', async () => {
    const { gpuArbiter, plugins, session, spend, as } = serve()
    const owner: Principal = { ...person('view', 'edit', 'run', 'own', 'admin'), kind: 'owner' }
    for (const index of [0, 1, 2]) await as(owner, 'applyFix', 'n', index)
    expect(gpuArbiter.free.mock.calls).toEqual([['picreation.comfyui']])
    expect(plugins.saveSetting.mock.calls).toEqual([['picreation.diffusers', 'vram', 'low']])
    // One command, so one undo takes the new size back.
    expect(session.execute.mock.calls).toEqual([
      [{ command: 'image.setRecipe', args: { id: 'n', recipe: { width: 1728, height: 1728 } } }, owner],
    ])
    expect(spend.run.mock.calls).toEqual(
      [0, 1, 2].map(() => [{ actor: 'user', account: 'owner', kind: 'generate', nodes: ['n'], client: 'page' }]),
    )
  })

  it('applyFix holds the run to what its button said that the picture and its edit steps cost', async () => {
    const { spend, call } = serve()
    const price = { cost: { amount: 0.04, currency: 'USD' } }
    const steps = { s1: { places: {}, cost: [{ amount: 0.1, currency: 'USD' }] } }
    await call('applyFix', 'n', 0, { price, steps })
    expect(spend.run.mock.calls).toMatchObject([[{ nodes: ['n'], prices: { n: price }, shown: { n: steps } }]])
  })

  it('applyFix starts the edit steps again, not the picture, up to the one that was asked for, when it was they that failed', async () => {
    const { spend, call } = serve()
    await call('applyFix', 's', 0)
    // Nothing the page showed goes with it, so a step that costs money stops with its price.
    expect(spend.run.mock.calls).toEqual([[{ actor: 'user', account: 'owner', kind: 'steps', nodes: ['s'], until: 's1' }]])
  })

  it("applyFix lets a person who may edit and run change the recipe, as their own step, but not free another runtime's memory", async () => {
    const { gpuArbiter, session, spend, as } = serve()
    const guest = person('view', 'edit', 'run')
    await expect(as(guest, 'applyFix', 'n', 0)).rejects.toMatchObject({ code: 'forbidden' })
    expect(gpuArbiter.free).not.toHaveBeenCalled()
    await as(guest, 'applyFix', 'n', 2)
    expect(session.execute.mock.calls.map(([, principal]) => principal)).toEqual([guest])
    expect(spend.run).toHaveBeenCalledOnce()
  })

  it('applyFix of a machine that lacks the model starts its download there and does not run the picture yet', async () => {
    const { machineModels, spend, call } = serve()
    await call('applyFix', 'n', 3)
    expect(machineModels.download.mock.calls).toEqual([['m-aaaaaaaaaa', 'sha256:abc', { id: 'owner', name: '所有者' }]])
    expect(spend.run).not.toHaveBeenCalled()
  })

  it('applyFix refuses a fix the run no longer offers as not found, and starts nothing', async () => {
    const { spend, call } = serve()
    await expect(call('applyFix', 'n', FIXES.length)).rejects.toMatchObject({ code: 'not-found' })
    await expect(call('applyFix', 'm', 0)).rejects.toMatchObject({ code: 'not-found' })
    expect(spend.run).not.toHaveBeenCalled()
  })

  it('gpuFree refuses a plugin that holds nothing as not found, before anything is stopped', async () => {
    const { gpuArbiter, call } = serve()
    await expect(call('gpuFree', 'picreation.a')).rejects.toMatchObject({ code: 'not-found' })
    expect(gpuArbiter.free).not.toHaveBeenCalled()
  })
})
