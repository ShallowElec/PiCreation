import { expect, it } from 'vitest'
import { gpuClient } from './gpu.ts'

it('fails a reclaim it has no handler for, so the kernel stops its GPU programs rather than count the memory freed', async () => {
  const gpu = gpuClient({ request: async () => null, notify: () => {} })
  await expect(gpu.reclaim({ by: 'run' })).rejects.toThrow('插件没有登记释放显存的办法')
  const freed: string[] = []
  const stop = gpu.service.onReclaim(async ({ by }) => {
    freed.push(by)
  })
  await gpu.reclaim({ by: 'run' })
  stop()
  await expect(gpu.reclaim({ by: 'later' })).rejects.toThrow()
  expect(freed).toEqual(['run'])
})

it('rejects a wait called off at once with its reason, and tells the kernel to drop it', async () => {
  const told: unknown[][] = []
  const gpu = gpuClient({ request: () => new Promise(() => {}), notify: (...args) => told.push(args) })
  const abort = new AbortController()
  const waiting = gpu.service.acquire({ label: 'run', signal: abort.signal })
  abort.abort(new Error('cancelled'))
  await expect(waiting).rejects.toThrow('cancelled')
  expect(told).toEqual([['gpu.release', expect.any(String)]])
})
