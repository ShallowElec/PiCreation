import type { GpuDevice } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import type { GpuState } from '../shared/api'
import type { Timers } from './arbiter'
import { BUSY_POLL_MS, GpuMonitor, IDLE_POLL_MS } from './monitor'
import type { GpuProcess } from './probe'

const MiB = 2 ** 20
const GiB = 2 ** 30

/**
 * A monitor of one 16 GiB GPU with `used` bytes in use and these processes, where pid 100 is ComfyUI's program; it
 * records what it emits and the waits it schedules.
 */
function monitor(look: { used: number; processes: GpuProcess[] }, ours: { plugin: string; reported: number; busy: boolean }[] = []) {
  const emitted: GpuState[] = []
  const waits: number[] = []
  let busy = false
  const timers: Timers = {
    setTimeout: (_, ms) => waits.push(ms),
    clearTimeout: () => {},
  }
  const names: Record<string, string> = { 'picreation.comfyui': 'ComfyUI', 'picreation.diffusers': 'Diffusers' }
  const gpu = new GpuMonitor({
    devices: async (): Promise<GpuDevice[]> => [
      { index: 0, name: 'RTX 4090 Laptop', vendor: 'nvidia', totalBytes: 16 * GiB, usedBytes: look.used },
    ],
    processes: async () => look.processes,
    owners: () => new Map([[100, 'picreation.comfyui']]),
    holders: () => ours,
    busy: () => busy,
    name: (plugin) => names[plugin] ?? plugin,
    emit: (state) => emitted.push(state),
    warn: () => {},
    timers,
  })
  return { gpu, emitted, waits, setBusy: (value: boolean) => (busy = value) }
}

describe('GpuMonitor', () => {
  it('names our runtimes by their plugins and the other programs by their process names', async () => {
    const { gpu } = monitor(
      {
        used: 15 * GiB,
        processes: [
          { pid: 100, name: 'python', bytes: 6 * GiB },
          { pid: 7, name: 'blender', bytes: 8 * GiB },
        ],
      },
      [{ plugin: 'picreation.diffusers', reported: 0, busy: true }],
    )
    await gpu.measure()
    expect(gpu.state()).toEqual({
      devices: [{ index: 0, name: 'RTX 4090 Laptop', totalBytes: 16 * GiB, usedBytes: 15 * GiB }],
      holders: [
        { plugin: 'picreation.comfyui', name: 'ComfyUI', bytes: 6 * GiB, busy: false },
        { plugin: 'picreation.diffusers', name: 'Diffusers', bytes: 0, busy: true },
      ],
      others: [{ pid: 7, name: 'blender', bytes: 8 * GiB }],
      pressure: 'high',
    })
  })

  it.each([
    ['the driver says more', 6 * GiB, 2 * GiB, 6 * GiB],
    ['the runtime says more', 2 * GiB, 5 * GiB, 5 * GiB],
    ['only the runtime says, as under WDDM', undefined, 5 * GiB, 5 * GiB],
  ])(
    'counts what a runtime holds as the larger of its programs’ memory and its own word, when %s',
    async (_, driver, reported, expected) => {
      const { gpu } = monitor(
        { used: 8 * GiB, processes: [{ pid: 100, name: 'python', ...(driver !== undefined ? { bytes: driver } : {}) }] },
        [{ plugin: 'picreation.comfyui', reported, busy: false }],
      )
      const { held } = await gpu.measure()
      expect({ held: held.get('picreation.comfyui') ?? 0, shown: gpu.state().holders[0]!.bytes }).toEqual({
        held: driver ?? 0,
        shown: expected,
      })
    },
  )

  it('takes a request peak only from its own processes, even when a higher reported figure hides every change', async () => {
    const ours = { pid: 100, name: 'python', bytes: 6 * GiB }
    const { gpu } = monitor({ used: 14 * GiB, processes: [ours, { pid: 7, name: 'blender', bytes: 8 * GiB }] }, [
      { plugin: 'picreation.comfyui', reported: 10 * GiB, busy: true },
    ])
    await gpu.measure()
    const finish = gpu.track('picreation.comfyui')
    ours.bytes = 2 * GiB
    await gpu.measure()
    ours.bytes += 32 * MiB
    await gpu.measure()
    ours.bytes = GiB
    await gpu.measure()
    expect(finish()).toBe(2 * GiB + 32 * MiB)
  })

  it('does not count a look that was already in progress when the request started', async () => {
    const { gpu } = monitor({ used: 4 * GiB, processes: [{ pid: 100, name: 'python', bytes: 3 * GiB }] })
    const earlier = gpu.measure()
    const finish = gpu.track('picreation.comfyui')
    await earlier
    expect(finish()).toBeUndefined()
  })

  it('does not assign a shared process peak to either overlapping request, or carry it into the next one', async () => {
    const { gpu } = monitor({ used: 4 * GiB, processes: [{ pid: 100, name: 'python', bytes: 3 * GiB }] })
    const first = gpu.track('picreation.comfyui')
    const second = gpu.track('picreation.comfyui')
    await gpu.measure()
    expect(first()).toBeUndefined()
    expect(second()).toBeUndefined()
    const next = gpu.track('picreation.comfyui')
    await gpu.measure()
    expect(next()).toBe(3 * GiB)
  })

  it('tells the pages only when a figure moved by more than 64 MiB or someone came or went', async () => {
    const look = { used: 4 * GiB, processes: [{ pid: 7, name: 'blender', bytes: GiB }] }
    const { gpu, emitted } = monitor(look)
    await gpu.measure()
    look.used += 32 * MiB
    await gpu.measure()
    look.used += 40 * MiB
    await gpu.measure()
    look.processes = [...look.processes, { pid: 8, name: 'game', bytes: MiB }]
    await gpu.measure()
    expect(emitted.map((s) => [s.devices[0]!.usedBytes, s.others.length])).toEqual([
      [4 * GiB, 1],
      [4 * GiB + 72 * MiB, 1],
      [4 * GiB + 72 * MiB, 2],
    ])
  })

  it('looks every 2 s while a runtime has its turn and every 15 s otherwise', async () => {
    const { gpu, waits, setBusy } = monitor({ used: 0, processes: [] })
    await gpu.measure()
    setBusy(true)
    gpu.changed()
    await gpu.measure()
    setBusy(false)
    await gpu.measure()
    expect(waits).toEqual([IDLE_POLL_MS, BUSY_POLL_MS, BUSY_POLL_MS, IDLE_POLL_MS])
  })
})
