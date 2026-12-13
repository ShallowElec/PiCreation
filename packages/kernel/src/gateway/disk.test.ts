import { expect, it } from 'vitest'
import { Disk } from './disk'

const GiB = 2 ** 30

it.each([
  [3 * GiB, false],
  [1.5 * GiB, true],
])('a 1.4 TB disk with %d bytes free is low: %s, as the floor is 2 GiB whatever the disk’s size', async (free, low) => {
  const disk = new Disk(
    '/srv',
    () => Promise.resolve({ free, total: 1.4e12 }),
    () => undefined,
  )
  expect((await disk.state()).low).toBe(low)
})
