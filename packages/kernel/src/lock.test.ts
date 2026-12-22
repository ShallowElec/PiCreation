import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir, uptime } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createKernel } from './kernel'
import { LOCK, lockDataFolder, lockProject } from './lock'
import { ModelLibrary } from './modelLibrary'

// Lets a test put the folder on a file system with no hard links, as a FAT or exFAT drive is.
const links = vi.hoisted(() => ({ failWith: undefined as string | undefined, tried: 0 }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      if (!links.failWith) return actual.link(...args)
      links.tried++
      throw Object.assign(new Error(`link: ${links.failWith}`), { code: links.failWith })
    },
  }
})

let dir = ''
/** This machine's id, as a lock it takes names it. */
let here = ''
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-lock-'))
  const unlock = await lockDataFolder(join(dir, 'probe'))
  here = (await readFile(join(dir, 'probe', LOCK), 'utf8')).split('\n')[1]!
  await unlock()
})
afterAll(() => rm(dir, { recursive: true, force: true }))

const booted = () => Math.round(Date.now() - uptime() * 1000)
/** A pid no process has: one that ran and ended. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid
/** Writes in `folder` a lock saying `text`. */
async function lockSaying(folder: string, text: string): Promise<string> {
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, LOCK), text)
  return folder
}
/** Writes a lock as process `pid` would on the machine of id `machine`, named `name`. */
const lockedBy = (folder: string, pid: number, machine = here, since = booted(), name = hostname()) =>
  lockSaying(folder, `${pid}\n${machine}\n${since}\n${name}\n`)
const holder = async (folder: string) => (await readFile(join(folder, LOCK), 'utf8')).split('\n')[0]

describe('the lock on a data folder', () => {
  it('refuses a second kernel while the first holds it, naming the lock, and lets the next one in once it lets go', async () => {
    const data = join(dir, 'data')
    const unlock = await lockDataFolder(data)
    await expect(lockDataFolder(data)).rejects.toThrow(
      `另一个 PiCreation 正在使用这个数据文件夹。确认没有别的 PiCreation 在运行后，删除 ${join(data, LOCK)} 再启动`,
    )
    await unlock()
    await (
      await lockDataFolder(data)
    )()
  })

  it.each(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'])(
    'is taken, and refuses a second kernel, on a file system whose links fail with %s',
    async (code) => {
      const data = join(dir, `no-links-${code}`)
      links.failWith = code
      links.tried = 0
      try {
        const unlock = await lockDataFolder(data)
        expect(await holder(data)).toBe(String(process.pid))
        await expect(lockDataFolder(data)).rejects.toThrow('另一个 PiCreation 正在使用这个数据文件夹')
        await unlock()
        await expect(readFile(join(data, LOCK))).rejects.toMatchObject({ code: 'ENOENT' })
        expect(links.tried).toBeGreaterThan(0)
      } finally {
        links.failWith = undefined
      }
    },
  )

  it.each([
    ['a process that ended', async (at: string) => lockedBy(at, deadPid())],
    ['this very process, which does not hold it, as after a container restarts', async (at: string) => lockedBy(at, process.pid)],
    [
      'a process still running under a pid it held before the machine last started',
      async (at: string) => lockedBy(at, process.ppid, here, booted() - 3_600_000),
    ],
    [
      'a process that ended in a container since made anew, under another machine id',
      async (at: string) => lockedBy(at, deadPid(), 'old-container', booted(), 'old-container'),
    ],
    ['a process whose pid it does not name', async (at: string) => lockSaying(at, `0\n${here}\n${booted()}\n${hostname()}\n`)],
    ['a process that went before writing it', async (at: string) => lockSaying(at, '')],
  ])('takes over a lock left by %s', async (name, write) => {
    const data = await write(join(dir, `stale ${name}`))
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
  it('refuses a project another machine has open, by its name and the lock to remove, whatever runs here under its pid', async () => {
    const project = await lockedBy(join(dir, 'on a share'), deadPid(), 'another-machine-id', booted(), 'studio-mac')
    await expect(lockProject(project)).rejects.toMatchObject({
      code: 'refused',
      message: `「studio-mac」正在使用这个项目。确认它已经关闭这个项目后，删除 ${join(project, LOCK)}`,
    })
  })

  it('takes over a lock this machine left under the name it had before it was renamed', async () => {
    const project = await lockedBy(join(dir, 'renamed'), deadPid(), here, booted(), 'old-name')
    const unlock = await lockProject(project)
    expect(await holder(project)).toBe(String(process.pid))
    await unlock()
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
      await mkdir(second)
      await kernel.openProject(second)
      await expect(readFile(join(first, LOCK))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await holder(second)).toBe(String(process.pid))
    } finally {
      await kernel.close()
    }
    await expect(readFile(join(second, LOCK))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('lets go of the project before a closing kernel waits for its model library, which may be on a slow drive', async () => {
    const projects = join(dir, 'closing')
    const project = join(projects, '未命名项目')
    const kernel = await createKernel({ dataDir: join(dir, 'closer'), projectsDir: projects, version: '1.0.0' })
    expect(await holder(project)).toBe(String(process.pid))
    const { close } = ModelLibrary.prototype
    const locked: boolean[] = []
    vi.spyOn(ModelLibrary.prototype, 'close').mockImplementationOnce(async function (this: ModelLibrary) {
      locked.push(existsSync(join(project, LOCK)))
      await close.call(this)
    })
    await kernel.close()
    expect(locked).toEqual([false])
  })
})
