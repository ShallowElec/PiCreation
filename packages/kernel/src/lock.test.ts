import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir, uptime } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createKernel } from './kernel'
import { LOCK, lockDataFolder, lockProject } from './lock'

let dir = ''
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-lock-'))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

const booted = () => Math.round(Date.now() - uptime() * 1000)
/** A pid no process has: one that ran and ended. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid
/** Writes a lock as process `pid` on `host` would. */
async function lockedBy(folder: string, pid: number, host = hostname(), since = booted()): Promise<string> {
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, LOCK), `${pid}\n${host}\n${since}`)
  return folder
}
const holder = async (folder: string) => (await readFile(join(folder, LOCK), 'utf8')).split('\n')[0]

describe('the lock on a data folder', () => {
  it('refuses a second kernel while the first holds it, and lets the next one in once it lets go', async () => {
    const data = join(dir, 'data')
    const unlock = await lockDataFolder(data)
    await expect(lockDataFolder(data)).rejects.toThrow('另一个 PiCreation 正在使用这个数据文件夹')
    await unlock()
    await (
      await lockDataFolder(data)
    )()
  })

  it.each([
    ['a process that ended', () => deadPid(), booted()],
    ['this very process, which does not hold it, as after a container restarts', () => process.pid, booted()],
    ['a process still running under a pid it held before the machine last started', () => process.ppid, booted() - 3_600_000],
  ])('takes over a lock left by %s', async (_, pid, since) => {
    const data = await lockedBy(join(dir, `stale-${pid()}-${since}`), pid(), hostname(), since)
    const unlock = await lockDataFolder(data)
    expect(await holder(data)).toBe(String(process.pid))
    await unlock()
  })

  it('leaves a lock of a process still running', async () => {
    const data = await lockedBy(join(dir, 'running'), process.ppid)
    await expect(lockDataFolder(data)).rejects.toThrow('另一个 PiCreation 正在使用这个数据文件夹')
    expect(await holder(data)).toBe(String(process.ppid))
  })
})

describe('the lock on a project', () => {
  it('refuses a project another machine has open, by its name, whatever runs here under its pid', async () => {
    const project = await lockedBy(join(dir, 'on a share'), deadPid(), 'studio-mac')
    await expect(lockProject(project)).rejects.toMatchObject({ code: 'refused', message: '「studio-mac」正在使用这个项目' })
  })

  it('keeps a kernel from opening, renaming or trashing a project another kernel has open', async () => {
    const projects = join(dir, 'projects')
    const busy = await lockedBy(join(projects, '忙'), process.ppid)
    await writeFile(join(busy, 'project.json'), '{}')
    const kernel = await createKernel({ dataDir: join(dir, 'kernel'), projectsDir: projects, version: '1.0.0' })
    try {
      const refused = { code: 'refused', message: '另一个 PiCreation 正在使用这个项目' }
      await expect(kernel.openProject(busy)).rejects.toMatchObject(refused)
      await expect(kernel.renameProject('新名字', busy)).rejects.toMatchObject(refused)
      await expect(kernel.trashProject(busy)).rejects.toMatchObject(refused)
      expect((await kernel.session()).project.name).toBe('未命名项目')
    } finally {
      await kernel.close()
    }
  })

  it('lets go of the project a kernel had open when it opens another, and when it closes', async () => {
    const projects = join(dir, 'switching')
    const kernel = await createKernel({ dataDir: join(dir, 'switcher'), projectsDir: projects, version: '1.0.0' })
    const first = join(projects, '未命名项目')
    const second = join(projects, '第二个')
    try {
      await kernel.openProject(second)
      await expect(readFile(join(first, LOCK))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await holder(second)).toBe(String(process.pid))
    } finally {
      await kernel.close()
    }
    await expect(readFile(join(second, LOCK))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
