import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { GpuDevice } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { GpuMonitor } from './gpu/monitor'
import type { GpuProcess } from './gpu/probe'
import { RunHistory } from './performance'
import { defaultRecipe, NOTHING_OFFERED } from './shared/image'
import { workload } from './shared/performance'
import { defaultSettings } from './shared/prefs'

const GiB = 2 ** 30
const gpu: GpuDevice = { index: 0, name: 'RTX 4070', vendor: 'nvidia', totalBytes: 12 * GiB }
const model = { id: 'm', name: 'Model', file: '/private/model' }
const recipe = defaultRecipe(defaultSettings([]), NOTHING_OFFERED, 'private prompt')
const work = workload({ ...recipe, plugins: { engine: { key: 'private setting' } } }, [])
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-timings-'))
  vi.useFakeTimers({ toFake: ['Date', 'performance'] })
})
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

async function desktop(devices: GpuDevice[] = [gpu]) {
  const file = join(dir, 'performance.json')
  const changed = vi.fn()
  const warn = vi.fn()
  const process: GpuProcess = { pid: 11, name: 'engine' }
  const monitor = new GpuMonitor({
    devices: async () => devices,
    processes: async () => [process],
    owners: () => new Map([[process.pid, 'plugin']]),
    holders: () => [{ plugin: 'plugin', reported: 9 * GiB, busy: true }],
    busy: () => true,
    name: (id) => id,
    timers: { setTimeout: () => undefined, clearTimeout: () => {} },
    emit: () => {},
    warn,
  })
  await monitor.measure()
  const open = async () => {
    const history = new RunHistory({ file, monitor: () => monitor, changed, warn })
    await history.load()
    return history
  }
  return { history: await open(), open, file, changed, warn, monitor, process }
}

it('forgets cancelled requests and learns only the next request’s own time and observed memory', async () => {
  const { history, open, file, changed, monitor, process } = await desktop()
  const cancel = history.begin('engine', 'plugin', model, 'v1', work)
  process.bytes = 8 * GiB
  await monitor.measure()
  vi.advanceTimersByTime(500)
  cancel(false)
  const finish = history.begin('engine', 'plugin', model, 'v1', work)
  process.bytes = 3 * GiB
  await monitor.measure()
  vi.advanceTimersByTime(1250)
  finish(true)
  expect(changed).toHaveBeenCalledTimes(1)
  await history.saved()
  expect(await readFile(file, 'utf8')).not.toContain('private')
  expect((await open()).list('engine')).toEqual([
    {
      at: Date.now(),
      model: 'm',
      name: 'Model',
      build: 'v1',
      gpu: gpu.name,
      totalBytes: gpu.totalBytes,
      work,
      seconds: 1.25,
      peakBytes: 3 * GiB,
    },
  ])
})

it('does not substitute a holder’s estimate where the driver reports no process bytes', async () => {
  const { history, monitor } = await desktop()
  const finish = history.begin('engine', 'plugin', model, 'v1', work)
  await monitor.measure()
  vi.advanceTimersByTime(250)
  finish(true)
  await history.saved()
  expect(history.list('engine')[0]).toMatchObject({ seconds: 0.25 })
  expect(history.list('engine')[0]).not.toHaveProperty('peakBytes')
})

it.each<[string, GpuDevice[]]>([
  ['no GPU', []],
  ['only a vendor', [{ ...gpu, name: 'NVIDIA' }]],
  ['an uncertain capacity', [{ ...gpu, mostBytes: 16 * GiB }]],
  ['two GPUs', [gpu, { ...gpu, index: 1 }]],
])('does not record a request when the monitor sees %s', async (_, devices) => {
  const { history } = await desktop(devices)
  const finish = history.begin('engine', 'plugin', model, 'v1', work)
  vi.advanceTimersByTime(250)
  finish(true)
  await history.saved()
  expect(history.list('engine')).toEqual([])
})

it('retains the newest 32 requests of each engine independently after restarting', async () => {
  const { history, open } = await desktop()
  for (let i = 0; i < 35; i++) {
    const finish = history.begin(i ? 'busy' : 'other', 'plugin', { ...model, id: `m${i}` }, 'v1', work)
    vi.advanceTimersByTime(100)
    finish(true)
  }
  await history.saved()
  const again = await open()
  expect(again.list('busy').map((s) => s.model)).toEqual(Array.from({ length: 32 }, (_, i) => `m${34 - i}`))
  expect(again.list('other').map((s) => s.model)).toEqual(['m0'])
})

it('does not recover invalid timings or model paths alongside a good sample', async () => {
  const { history, file, open } = await desktop()
  const finish = history.begin('engine', 'plugin', model, 'v1', work)
  vi.advanceTimersByTime(250)
  finish(true)
  await history.saved()
  const [good] = history.list('engine')
  const invalid = [
    { ...good, seconds: -1 },
    { ...good, model: 'path:/private/model' },
    { ...good, build: '1 · /private/engine' },
  ]
  await writeFile(file, JSON.stringify({ engine: [...invalid, good] }))
  expect((await open()).list('engine')).toEqual([good])
})

it('still learns in memory when the timings file cannot be written', async () => {
  const { history, file, warn } = await desktop()
  await mkdir(file)
  const finish = history.begin('engine', 'plugin', model, 'v1', work)
  vi.advanceTimersByTime(500)
  finish(true)
  await history.saved()
  expect(warn).toHaveBeenCalledTimes(1)
  expect(history.list('engine')[0]?.seconds).toBe(0.5)
})
