import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir, uptime } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createKernel } from './kernel'
import { LOCK, lockDataFolder, lockProject } from './lock'
import { ModelLibrary } from './modelLibrary'
import { system, type Processes } from './processMark'

// Lets a test put the folder on a file system with no hard links, as a FAT or exFAT drive is,
const links = vi.hoisted(() => ({ failWith: undefined as string | undefined, tried: 0 }))
// and run in a container, which has no id of its own.
const container = vi.hoisted(() => ({ is: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    link: async (...args: Parameters<typeof actual.link>) => {
      if (!links.failWith) return actual.link(...args)
      links.tried++
      throw Object.assign(new Error(`link: ${links.failWith}`), { code: links.failWith })
    },
    readFile: (async (...args: Parameters<typeof actual.readFile>) => {
      if (container.is && String(args[0]).endsWith('/machine-id')) throw Object.assign(new Error('no id'), { code: 'ENOENT' })
      return actual.readFile(...args)
    }) as typeof actual.readFile,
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
const lockedBy = (folder: string, pid: number, machine = here, since: number | string = booted(), name = hostname()) =>
  lockSaying(folder, `${pid}\n${machine}\n${since}\n${name}\n`)
const holder = async (folder: string) => (await readFile(join(folder, LOCK), 'utf8')).split('\n')[0]

describe('the lock on a data folder', () => {
  it('refuses a second kernel while the first holds it, and lets the next one in once it lets go', async () => {
    const data = join(dir, 'data')
    const unlock = await lockDataFolder(data)
    await expect(lockDataFolder(data)).rejects.toMatchObject({ sure: true, message: '另一个 PiCreation 正在使用这个数据文件夹' })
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
    await expect(lockDataFolder(data)).rejects.toMatchObject({ sure: false, message: '另一个 PiCreation 可能正在使用这个数据文件夹' })
    expect(await holder(data)).toBe(String(process.ppid))
  })
})

/** Processes by pid, each with its mark, empty where the system does not say; `sameStart` is what it says of any mark. */
const made = (running: Record<number, string>, sameStart: boolean | null = null): Processes => ({
  alive: (pid) => pid in running,
  mark: (pid) => Promise.resolve(running[pid] ?? ''),
  is: (pid, mark) => Promise.resolve(running[pid] ? running[pid] === mark : null),
  sameStart: () => Promise.resolve(sameStart),
})

describe('the process a lock on a data folder names by pid and mark', () => {
  const PID = 104
  const HOUR = 3_600_000

  it('no longer holds it once another program has its pid', async () => {
    const data = await lockedBy(join(dir, 'reused'), PID, here, `${booted()} kernel`)
    const unlock = await lockDataFolder(data, 'home', { processes: made({ [PID]: 'browser' }) })
    expect(await holder(data)).toBe(String(process.pid))
    await unlock()
  })

  it.each([
    ['', booted()],
    [' after the clock was set', booted() - HOUR],
  ])('holds it for certain while it runs%s, whatever the person says', async (when, since) => {
    const data = await lockedBy(join(dir, `same${when}`), PID, here, `${since} kernel`)
    await expect(lockDataFolder(data, 'home', { processes: made({ [PID]: 'kernel' }), over: PID })).rejects.toMatchObject({ sure: true })
  })

  it('no longer holds it when it ran before the computer last started, whatever has its pid', async () => {
    const data = await lockedBy(join(dir, 'earlier start'), PID, here, `${booted()} kernel`)
    const unlock = await lockDataFolder(data, 'home', { processes: made({ [PID]: '' }, false) })
    expect(await holder(data)).toBe(String(process.pid))
    await unlock()
  })

  it.each([
    ['a lock from before the marks', booted(), '', 'browser'],
    ['a system that says nothing of it', booted(), ' kernel', ''],
    ['a system that says nothing of it, though the clock was set since', booted() - HOUR, ' kernel', ''],
  ])('may hold it with %s, until the person says that this very process does not', async (name, since, mark, now) => {
    const data = await lockedBy(join(dir, name), PID, here, `${since}${mark}`)
    const processes = made({ [PID]: now })
    await expect(lockDataFolder(data, 'home', { processes })).rejects.toMatchObject({ sure: false })
    await expect(lockDataFolder(data, 'home', { processes, over: PID + 1 })).rejects.toMatchObject({ sure: false })
    await (
      await lockDataFolder(data, 'home', { processes, over: PID })
    )()
  })

  it('may hold it on another computer, whose processes cannot be seen, but not in a folder a server keeps', async () => {
    const write = () => lockedBy(join(dir, 'network home'), PID, 'another-machine-id', booted(), 'studio-mac')
    const data = await write()
    const said = { sure: false, message: '「studio-mac」可能正在使用这个数据文件夹' }
    await expect(lockDataFolder(data, 'home', { processes: made({}) })).rejects.toMatchObject(said)
    await (
      await lockDataFolder(data, 'home', { processes: made({}), over: PID })
    )()
    await (
      await lockDataFolder(await write(), 'machine', { processes: made({}) })
    )()
  })

  it.each([
    ['a container', 'sandbox', 'sandbox', 'home'],
    ['a container', 'sandbox', 'sandbox', 'machine'],
    ['a container given an id', 'its-own-id', 'sandbox', 'machine'],
  ] as const)('may hold it in %s on this very computer, out of sight from here (%s, %s, %s)', async (_, id, name, folder) => {
    const data = await lockedBy(join(dir, `${id} ${folder}`), 1, id, `${booted()} kernel`, name)
    await expect(lockDataFolder(data, folder, { processes: made({ 1: 'init' }, true) })).rejects.toMatchObject({ sure: false })
  })

  it.runIf(process.platform === 'linux')('no longer holds it once its container was made anew, as neither has an id', async () => {
    const data = await lockedBy(join(dir, 'made anew'), 1, 'sandbox', `${booted()} kernel`, 'sandbox')
    container.is = true
    vi.resetModules()
    try {
      const { lockDataFolder: lockInContainer } = await import('./lock')
      const unlock = await lockInContainer(data, 'machine', { processes: made({ 1: 'init' }, true) })
      expect(await holder(data)).toBe(String(process.pid))
      await unlock()
    } finally {
      container.is = false
    }
  })

  it('is asked about once where another computer went while taking over the lock of a third', async () => {
    const data = await lockedBy(join(dir, 'two computers'), PID, 'first-id', booted(), 'studio-mac')
    await writeFile(join(data, `${LOCK}.takeover-${PID}`), `${PID + 1}\nsecond-id\n${booted()}\nlaptop\n`)
    const unlock = await lockDataFolder(data, 'home', { processes: made({}), over: PID })
    expect(await holder(data)).toBe(String(process.pid))
    await unlock()
  })
})

describe('the mark of a process', () => {
  it('is in the lock it takes, on the line versions from before the marks leave unread', async () => {
    const data = join(dir, 'marked')
    const unlock = await lockDataFolder(data)
    const lines = (await readFile(join(data, LOCK), 'utf8')).split('\n')
    await unlock()
    expect(lines).toHaveLength(5)
    expect(await system.is(process.pid, lines[2]!.split(' ').slice(1).join(' '))).toBe(true)
  })

  it.runIf(process.platform !== 'win32')(
    'tells it from others whatever its name, and is gone once it ended, though its parent has not heard',
    async () => {
      // Reads as an ended process to whoever takes the name's first bracket for its last.
      const name = join(dir, 'a) Z 1 (b')
      await symlink('/bin/sh', name)
      // The inner shell ends as its input does; `cat`, its parent by then, never asks what became of it.
      const parent = spawn(name, ['-c', '"$0" -c "read _; exit" <&3 & echo $!; exec cat', name], {
        stdio: ['pipe', 'pipe', 'inherit', 'pipe'],
      })
      try {
        const pid = Number(await new Promise((resolve) => parent.stdout!.once('data', resolve)))
        const data = await lockedBy(join(dir, 'real'), pid, here, `${booted()} ${await system.mark(pid)}`)
        await expect(lockDataFolder(data)).rejects.toMatchObject({ sure: true })
        const other = await lockedBy(join(dir, 'other'), pid, here, `${booted()} ${await system.mark(process.ppid)}`)
        await (
          await lockDataFolder(other)
        )()
        ;(parent.stdio[3] as NodeJS.WritableStream).end()
        await vi.waitFor(async () => (await lockDataFolder(data))())
        expect(system.alive(pid)).toBe(true)
      } finally {
        parent.stdin!.end()
        await new Promise((resolve) => parent.once('exit', resolve))
      }
    },
  )
})

describe('the lock on a project', () => {
  it('refuses a project another machine may have open, by its name and the lock to remove, whatever runs here under its pid', async () => {
    const project = await lockedBy(join(dir, 'on a share'), deadPid(), 'another-machine-id', booted(), 'studio-mac')
    await expect(lockProject(project)).rejects.toMatchObject({
      code: 'refused',
      message: `「studio-mac」可能正在使用这个项目。确认它已经关闭这个项目后，删除 ${join(project, LOCK)}`,
    })
  })

  it('refuses one a server keeps the same way, with the lock to remove apart from what its members read', async () => {
    const project = await lockedBy(join(dir, 'on a server'), deadPid(), 'another-machine-id', booted(), 'laptop')
    await expect(lockProject(project, 'home')).rejects.toMatchObject({
      message: '「laptop」可能正在使用这个项目',
      remedy: `确认它已经关闭这个项目后，删除 ${join(project, LOCK)}`,
    })
    expect(await holder(project)).not.toBe(String(process.pid))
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
      const remedy = `确认没有别的 PiCreation 在使用它后，删除 ${join(busy, LOCK)}`
      const refused = { code: 'refused', message: `另一个 PiCreation 可能正在使用这个项目。${remedy}` }
      await expect(kernel.openProject(busy)).rejects.toMatchObject(refused)
      await expect(kernel.renameProject('新名字', busy)).rejects.toMatchObject(refused)
      await expect(kernel.trashProject(busy)).rejects.toMatchObject(refused)
      expect((await kernel.session()).project.name).toBe('未命名项目')
    } finally {
      await kernel.close()
    }
  })

  it('is the person’s to discount with the one on the data folder, where a kernel that crashed left both', async () => {
    const options = { dataDir: join(dir, 'crashed'), projectsDir: join(dir, 'crashed projects'), version: '1.0.0' }
    const project = join(options.projectsDir, '海边')
    await mkdir(project, { recursive: true })
    const before = await createKernel(options)
    await before.openProject(project)
    await before.close()
    // Both as the version before the marks wrote them, whose pid another program has by now. No other test's lock says
    // the same, as what the person said of a process counts for as long as this one runs.
    const since = booted() - 5000
    for (const folder of [options.dataDir, project]) await lockedBy(folder, process.ppid, here, since)
    await expect(lockDataFolder(options.dataDir)).rejects.toMatchObject({ sure: false })
    const unlock = await lockDataFolder(options.dataDir, 'home', { over: process.ppid })
    const kernel = await createKernel(options)
    try {
      expect((await kernel.session()).project.dir).toBe(project)
      expect(await holder(project)).toBe(String(process.pid))
    } finally {
      await kernel.close()
      await unlock()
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
