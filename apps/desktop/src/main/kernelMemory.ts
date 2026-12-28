/** Memory left for a replacement kernel and its plugin processes, not a diagnosis of why the last one ended. */
import { readFile } from 'node:fs/promises'
import { join, posix } from 'node:path'

/** A missing or hidden cgroup is not evidence of pressure. */
async function read(path: string): Promise<string | undefined> {
  return readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'EACCES' || error.code === 'EPERM') return undefined
    throw error
  })
}

/**
 * On Linux an unlimited leaf can be inside a limited session, even when Node reports the host's available memory.
 * As in the diffusers plugin's placement.py, discount inactive file cache that can be reclaimed before a kill.
 */
export async function kernelMemory(linuxRoot = process.platform === 'linux' ? '/' : undefined): Promise<number | undefined> {
  if (!linuxRoot) return process.availableMemory?.() || undefined
  const [host, groups] = await Promise.all([read(join(linuxRoot, 'proc/meminfo')), read(join(linuxRoot, 'proc/self/cgroup'))])
  const kb = host?.match(/^MemAvailable:\s+(\d+) kB/m)?.[1]
  let left = kb === undefined ? process.availableMemory?.() || undefined : Number(kb) * 1024
  // On hybrid systems a v2 membership need not include the memory controller: v1 may own it instead.
  for (const [, controllers, path] of groups?.matchAll(/^\d+:([^:\n]*):(\/.*)$/gm) ?? []) {
    const v1 = controllers !== ''
    if (!path || (v1 && !controllers?.split(',').includes('memory'))) continue
    const mount = join(linuxRoot, 'sys/fs/cgroup', v1 ? 'memory' : '')
    const parts = posix.normalize(path).split('/').filter(Boolean)
    do {
      const folder = join(mount, ...parts)
      const limit = Number(await read(join(folder, v1 ? 'memory.limit_in_bytes' : 'memory.max')))
      // v2 says "max" and v1 uses the largest page-aligned signed 64-bit number for no limit.
      if (!Number.isFinite(limit) || limit >= 2 ** 60) continue
      const [charged, stat] = await Promise.all([
        read(join(folder, v1 ? 'memory.usage_in_bytes' : 'memory.current')),
        read(join(folder, 'memory.stat')),
      ])
      if (stat === undefined || !Number.isFinite(Number(charged))) continue
      const inactive = stat.match(v1 ? /^total_inactive_file (\d+)$/m : /^inactive_file (\d+)$/m)?.[1] ?? 0
      const used = Math.max(0, Number(charged) - Number(inactive))
      left = Math.min(left ?? Infinity, Math.max(0, limit - used))
    } while (parts.pop())
  }
  return left
}
