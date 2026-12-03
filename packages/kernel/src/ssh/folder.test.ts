import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { run } from './command'
import { privateFolder } from './folder'

it.skipIf(process.platform === 'win32')(
  'makes a folder only its user may enter, in /tmp when the runtime folder is too deep for a socket',
  async () => {
    const folder = await privateFolder({ XDG_RUNTIME_DIR: `/run/user/${'9'.repeat(80)}` })
    try {
      expect(folder.dir).toMatch(/^\/tmp\/pc-/)
      expect(Buffer.byteLength(folder.endpoint('agent'))).toBeLessThan(104)
      expect((await stat(folder.dir)).mode & 0o777).toBe(0o700)
    } finally {
      await folder.remove()
    }
  },
)

it.skipIf(process.platform === 'win32')(
  'removes the folders of kernels that ended a day ago or more, and keeps those of kernels that run and new ones',
  async () => {
    const base = await mkdtemp(join(tmpdir(), 'pcs-'))
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000)
    // A process that has exited: its pid names no process now.
    const ended = (await run('sh', ['-c', 'echo $$'])).stdout.trim()
    const left = async (name: string, owner: string | null, at: Date | null) => {
      await mkdir(join(base, name))
      if (owner !== null) await writeFile(join(base, name, 'pid'), owner)
      if (at) await utimes(join(base, name), at, at)
    }
    await left('pc-ended', ended, old)
    await left('pc-unowned', null, old)
    await left('pc-running', String(process.pid), old)
    await left('pc-new', null, null)
    await left('other', null, old)
    try {
      const folder = await privateFolder({ XDG_RUNTIME_DIR: base })
      await folder.remove()

      expect((await readdir(base)).sort()).toEqual(['other', 'pc-new', 'pc-running'])
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  },
)
