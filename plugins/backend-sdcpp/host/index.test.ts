import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { localProcesses } from '@picreation/kernel/testing'
import type { Backend, PluginContext, ProcessSpec, Supervised } from '@picreation/plugin-api'
import { activate } from './index.ts'

const FAKE_SERVER = fileURLToPath(new URL('../test/fake-server.mjs', import.meta.url))

let root = ''
let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  await rm(root, { recursive: true, force: true })
})

it('leaves one sd-server running, of the build chosen last, when the build is changed twice in a row', async () => {
  root = await mkdtemp(join(tmpdir(), 'sdcpp-backend-'))
  const engine = join(root, 'engine')
  for (const build of ['cpu', 'vulkan']) {
    await mkdir(join(engine, `master-2-abc1234-${build}`), { recursive: true })
    await copyFile(FAKE_SERVER, join(engine, `master-2-abc1234-${build}`, 'sd-server'))
    await chmod(join(engine, `master-2-abc1234-${build}`, 'sd-server'), 0o755)
  }
  await writeFile(join(engine, 'engine.json'), JSON.stringify({ active: 'master-2-abc1234-cpu' }))
  const processes = localProcesses(() => {})
  close = () => processes.close()
  const programs = new Map<Supervised, string>()
  let registered: Backend | null = null
  activate({
    dataDir: root,
    log: () => {},
    backends: { register: (b: Backend) => (registered = b) },
    gpu: { devices: async () => [] },
    downloads: { list: () => [], onProgress: () => () => {} },
    process: {
      supervise: (spec: ProcessSpec) => {
        const program = processes.supervise(spec)
        programs.set(program, spec.command)
        return {
          ...program,
          dispose: async () => {
            programs.delete(program)
            await program.dispose()
          },
        }
      },
    },
  } as unknown as PluginContext)
  const backend = registered! as Backend
  const up = () =>
    new Promise<void>((resolve) => {
      const check = () => backend.catalog().engine && resolve()
      backend.onCatalog(check)
      check()
    })
  await up()

  const library = backend.library!
  await Promise.all([library.use!('engine:vulkan'), library.use!('engine:cpu')])

  expect([...programs.values()]).toEqual([join(engine, 'master-2-abc1234-cpu', 'sd-server')])
  expect(backend.catalog()).toMatchObject({ problem: '尚未支持生成', engine: { version: 'master-2-abc1234' } })
})
