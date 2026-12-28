import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { kernelMemory } from './kernelMemory'

const MiB = 2 ** 20

async function linux(host: number, groups: string) {
  const root = await mkdtemp(join(tmpdir(), 'picreation-memory-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'proc/self'), { recursive: true })
  await writeFile(join(root, 'proc/meminfo'), `MemAvailable: ${host * 1024} kB\n`)
  await writeFile(join(root, 'proc/self/cgroup'), groups)
  return root
}

it.each<[string, string, number, number, number, number]>([
  ['an unlimited leaf under a nearly full parent', 'max', 4000, 0, 8192, 96],
  ['reclaimable file cache in that parent', 'max', 4000, 1200, 8192, 1296],
  ['a tighter limit at the leaf', '512', 3000, 0, 8192, 112],
  ['a parent temporarily over its limit', 'max', 4100, 0, 8192, 0],
  ['less memory on the host', 'max', 3000, 0, 128, 128],
])('uses the memory left to the kernel with %s', async (_, leaf, used, cache, host, room) => {
  const root = await linux(host, '0::/session/app\n')
  const parent = join(root, 'sys/fs/cgroup/session')
  const app = join(parent, 'app')
  await mkdir(app, { recursive: true })
  await writeFile(join(parent, 'memory.max'), String(4096 * MiB))
  await writeFile(join(parent, 'memory.current'), String(used * MiB))
  await writeFile(join(parent, 'memory.stat'), `anon 123456\ninactive_file ${cache * MiB}\n`)
  await writeFile(join(app, 'memory.max'), leaf === 'max' ? leaf : String(Number(leaf) * MiB))
  await writeFile(join(app, 'memory.current'), String(400 * MiB))
  await writeFile(join(app, 'memory.stat'), 'inactive_file 0\n')
  expect(await kernelMemory(root)).toBe(room * MiB)
})

it.each([
  ['v1', '5:memory,cpu:/session/app\n', 0, 96],
  ['a hybrid hierarchy', '0::/unified/app\n5:memory:/session/app\n', 1200, 1296],
])('counts the parent memory limit and its reclaimable cache on %s', async (_, groups, cache, room) => {
  const root = await linux(8192, groups)
  const parent = join(root, 'sys/fs/cgroup/memory/session')
  const app = join(parent, 'app')
  await mkdir(app, { recursive: true })
  await writeFile(join(parent, 'memory.limit_in_bytes'), String(4096 * MiB))
  await writeFile(join(parent, 'memory.usage_in_bytes'), String(4000 * MiB))
  await writeFile(join(parent, 'memory.stat'), `inactive_file 0\ntotal_inactive_file ${cache * MiB}\n`)
  await writeFile(join(app, 'memory.limit_in_bytes'), '9223372036854771712')
  await writeFile(join(app, 'memory.usage_in_bytes'), String(400 * MiB))
  await writeFile(join(app, 'memory.stat'), 'total_inactive_file 0\n')
  expect(await kernelMemory(root)).toBe(room * MiB)
})
