import { describe, expect, it } from 'vitest'
import { GpuArbiter, RECLAIM_TIMEOUT_MS, type Lease, type Measure, type Need, type Timers } from './arbiter'

const GiB = 2 ** 30

/** A clock that moves only when told. */
function fakeClock(): { timers: Timers; advance(ms: number): void } {
  let now = 0
  const pending = new Set<{ run: () => void; at: number }>()
  return {
    timers: {
      setTimeout: (run, ms) => {
        const timer = { run, at: now + ms }
        pending.add(timer)
        return timer
      },
      clearTimeout: (timer) => pending.delete(timer as { run: () => void; at: number }),
    },
    advance(ms) {
      now += ms
      for (const timer of [...pending].filter((t) => t.at <= now)) {
        pending.delete(timer)
        timer.run()
      }
    },
  }
}

/** Lets every promise that can settle settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve))

/**
 * An arbiter over a GPU with `free` bytes free (unknown when undefined), whose plugins free memory as `reclaim` says
 * (at once by default), recording whom it asked and whom it stopped.
 */
function arbiter({
  free = () => 24 * GiB,
  reclaim = async () => {},
}: { free?: () => number | undefined; reclaim?: (plugin: string) => Promise<void> } = {}) {
  const clock = fakeClock()
  const asked: [string, Need][] = []
  const stopped: string[] = []
  const logged: string[] = []
  const gpu = new GpuArbiter({
    measure: async (): Promise<Measure> => {
      const bytes = free()
      return { ...(bytes !== undefined ? { free: bytes } : {}), held: new Map() }
    },
    reclaim: (plugin, need) => {
      asked.push([plugin, need])
      return reclaim(plugin)
    },
    stop: async (plugin) => {
      stopped.push(plugin)
    },
    log: (_, message) => logged.push(message),
    changed: () => {},
    timers: clock.timers,
  })
  return { gpu, clock, asked, stopped, logged }
}

/** Has each plugin take a turn and end it, in this order, so the first is the least recently used. */
async function used(gpu: GpuArbiter, plugins: string[]): Promise<void> {
  for (const plugin of plugins) (await gpu.acquire(plugin, { bytes: 0, label: plugin })).release()
}

/** The plugins as their turns begin. */
function turns(gpu: GpuArbiter, plugins: string[]): { order: string[]; leases: Map<string, Lease> } {
  const order: string[] = []
  const leases = new Map<string, Lease>()
  for (const plugin of plugins)
    void gpu.acquire(plugin, { bytes: 0, label: plugin }).then((lease) => {
      order.push(plugin)
      leases.set(plugin, lease)
    })
  return { order, leases }
}

describe('GpuArbiter', () => {
  it('serves plugins in the order they asked, one turn at a time', async () => {
    const { gpu } = arbiter()
    const { order, leases } = turns(gpu, ['a', 'b', 'c'])
    await settle()
    expect(order).toEqual(['a'])
    leases.get('a')!.release()
    await settle()
    expect(order).toEqual(['a', 'b'])
    leases.get('b')!.release()
    await settle()
    expect(order).toEqual(['a', 'b', 'c'])
  })

  it('lets the plugin whose turn it is in again without waiting, and ends its turn with its last lease', async () => {
    const { gpu } = arbiter()
    const first = await gpu.acquire('a', { label: 'a', bytes: 0 })
    const { order } = turns(gpu, ['b'])
    const nested = await gpu.acquire('a', { label: 'a nested', bytes: 0 })
    first.release()
    await settle()
    expect(order).toEqual([])
    nested.release()
    await settle()
    expect(order).toEqual(['b'])
  })

  it('asks the other holders to free memory least recently used first when an estimate does not fit', async () => {
    const { gpu, asked } = arbiter({ free: () => 2 * GiB })
    await used(gpu, ['older', 'newer'])
    await gpu.acquire('c', { bytes: 8 * GiB, label: 'SDXL' })
    expect(asked).toEqual([
      ['older', { bytes: 8 * GiB, by: 'SDXL' }],
      ['newer', { bytes: 8 * GiB, by: 'SDXL' }],
    ])
  })

  it.each([
    ['an estimate that fits after the first frees', 8 * GiB, ['older']],
    ['an estimate that fits from the start', 1 * GiB, []],
    ['no estimate', undefined, ['older', 'newer']],
  ])('asks only as many holders as it takes, with %s', async (_, bytes, expected) => {
    let free = 4 * GiB
    const { gpu, asked } = arbiter({
      free: () => free,
      reclaim: async () => {
        free = 16 * GiB
      },
    })
    await used(gpu, ['older', 'newer'])
    await gpu.acquire('c', { ...(bytes !== undefined ? { bytes } : {}), label: 'run' })
    expect(asked.map(([plugin]) => plugin)).toEqual(expected)
  })

  it('stops the GPU programs of a holder that does not free its memory within 30 s, then grants the turn', async () => {
    const { gpu, clock, stopped, logged } = arbiter({ free: () => 0, reclaim: () => new Promise(() => {}) })
    await used(gpu, ['stuck'])
    let granted = false
    void gpu.acquire('c', { bytes: GiB, label: 'run' }).then(() => (granted = true))
    await settle()
    clock.advance(RECLAIM_TIMEOUT_MS - 1)
    await settle()
    expect(stopped).toEqual([])
    clock.advance(1)
    await settle()
    expect({ stopped, granted }).toEqual({ stopped: ['stuck'], granted: true })
    expect(logged).toEqual(['stuck did not free its GPU memory within 30 s for run, so its GPU programs were stopped'])
  })

  it('ends the turn of a plugin whose process exited, so the next one gets it', async () => {
    const { gpu } = arbiter()
    await gpu.acquire('crashed', { bytes: 0, label: 'run' })
    const { order } = turns(gpu, ['b'])
    gpu.exited('crashed')
    await settle()
    expect(order).toEqual(['b'])
    expect(gpu.holders().map((h) => h.plugin)).toEqual(['b'])
  })

  it('drops a wait that is called off, so the queue moves past it', async () => {
    const { gpu } = arbiter()
    const first = await gpu.acquire('a', { bytes: 0, label: 'a' })
    const abort = new AbortController()
    const waiting = gpu.acquire('b', { bytes: 0, label: 'b', signal: abort.signal })
    const { order } = turns(gpu, ['c'])
    abort.abort(new Error('cancelled'))
    await expect(waiting).rejects.toThrow('cancelled')
    first.release()
    await settle()
    expect(order).toEqual(['c'])
  })
})
