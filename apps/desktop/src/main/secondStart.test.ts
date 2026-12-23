import { mkdtemp, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FolderInUse, startingNotice, startOrLeave, takeStarts, toldTheFirst } from './secondStart'

let dir = ''
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), 'picreation-second-'))))
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

it.each([
  ['is told', `${hostname()}-104`, true],
  ['ended just now', null, false],
  ['is on another computer, or this one had another name', 'studio-mac-104', false],
  ['is on another computer whose name begins as this one’s does', `${hostname()}-mac-104`, false],
])('a start that Chromium refuses leaves only when the first %s', async (_, mark, told) => {
  if (mark) await symlink(mark, join(dir, 'SingletonLock'))
  expect(toldTheFirst(() => false, dir, 'linux')).toBe(told)
})

it('a start that Chromium refuses on Windows goes on when no first holds the file it could not make', async () => {
  expect(toldTheFirst(() => false, dir, 'win32')).toBe(false)
  await writeFile(join(dir, 'lockfile'), '')
  expect(toldTheFirst(() => false, dir, 'win32')).toBe(true)
})

it.each([
  ['another computer', 'studio-mac-104', false],
  ['another start of this one', `${hostname()}-105`, true],
])('an app that has the folder has later starts come to it, whatever was left behind by %s', async (_, mark, stays) => {
  await symlink(mark, join(dir, 'SingletonLock'))
  const request = vi.fn(() => true)
  takeStarts(request, dir)
  expect(request).toHaveBeenCalledOnce()
  expect(await readlink(join(dir, 'SingletonLock')).catch(() => null)).toBe(stays ? mark : null)
})

/** Starts with the folder held as `held` says, one start after another, the person pressing `presses`. */
async function starting(held: FolderInUse['held'][], ...presses: string[]) {
  const asked: Electron.MessageBoxOptions[] = []
  const start = vi.fn((_over?: number) => {
    const now = held.shift()
    return now ? Promise.reject(new FolderInUse('in use', now)) : Promise.resolve(47620)
  })
  const port = await startOrLeave(
    start,
    (question) => {
      asked.push(question)
      return Promise.resolve(question.buttons!.indexOf(presses.shift()!))
    },
    false,
  )
  return { port, asked, overs: start.mock.calls.map(([over]) => over) }
}

it('a start while a PiCreation certainly runs that takes the starts itself can only leave', async () => {
  const { port, asked, overs } = await starting([{ pid: 104, sure: true }], '退出')
  expect(asked).toMatchObject([{ message: 'PiCreation 已在运行', buttons: ['退出'] }])
  expect({ port, overs }).toEqual({ port: null, overs: [undefined] })
})

it('a start while something may have the folder goes on when the person says so, and asks again of another process', async () => {
  const held = [
    { pid: 104, sure: false },
    { pid: 105, sure: false, host: 'studio-mac' },
  ]
  const { port, asked, overs } = await starting(held, '仍要启动', '仍要启动')
  expect(asked.map((q) => q.message)).toEqual(['PiCreation 可能已在运行', '「studio-mac」可能正在运行 PiCreation'])
  // Enter and Escape leave.
  expect(asked.map((q) => [q.buttons![q.defaultId!], q.buttons![q.cancelId!]])).toEqual([
    ['退出', '退出'],
    ['退出', '退出'],
  ])
  expect({ port, overs }).toEqual({ port: 47620, overs: [undefined, 104, 105] })
})

it('a kernel that cannot start for another reason asks nothing', async () => {
  const ask = vi.fn()
  await expect(startOrLeave(() => Promise.reject(new Error('找不到 Node')), ask, true)).rejects.toThrow('找不到 Node')
  expect(ask).not.toHaveBeenCalled()
})

/**
 * Starts while the app before is closing, whose kernel lets go of the folder after `closes` ms, and of which it cannot be
 * told after `sure` ms that it has it. What is `asked` closes at its signal; `open` has what is still there, and `press`
 * answers it.
 */
function whileClosing(closes: number, sure = Infinity) {
  vi.useFakeTimers()
  const since = Date.now()
  const open: { message: string; press: (button: number) => void }[] = []
  const asked: string[] = []
  const start = (over?: number) => {
    const past = Date.now() - since
    if (past >= closes || over === 104) return new Promise<number>((resolve) => setTimeout(resolve, 100, 47620))
    return Promise.reject(new FolderInUse('in use', { pid: 104, sure: past < sure }))
  }
  const ask = (question: Electron.MessageBoxOptions) =>
    new Promise<number>((resolve) => {
      const shown = { message: question.message, press: resolve }
      open.push(shown)
      asked.push(shown.message)
      question.signal?.addEventListener('abort', () => {
        open.splice(open.indexOf(shown), 1)
        resolve(question.cancelId!)
      })
    })
  return { open, asked, port: startOrLeave(start, ask, true) }
}

describe.runIf(process.platform !== 'darwin')('a start while the app before it is closing', () => {
  it('opens by itself once that has gone, having said nothing when it took a moment', async () => {
    const { asked, port } = whileClosing(800)
    await vi.advanceTimersByTimeAsync(5000)
    expect(await port).toBe(47620)
    expect(asked).toEqual([])
  })

  it('says after two seconds what it waits for, in a message that goes by itself', async () => {
    const { open, port } = whileClosing(20_000)
    await vi.advanceTimersByTimeAsync(2100)
    expect(open.map((q) => q.message)).toEqual(['正在关闭上次打开的 PiCreation，稍后自动打开'])
    await vi.advanceTimersByTimeAsync(18_100)
    expect(await port).toBe(47620)
    expect(open).toEqual([])
  })

  it('leaves at once when the person would not wait', async () => {
    const { open, port } = whileClosing(20_000)
    await vi.advanceTimersByTimeAsync(2100)
    open[0]!.press(0)
    expect(await port).toBeNull()
  })

  it('asks once it can no longer be told who has the folder, and goes on when the person says so', async () => {
    const { open, port } = whileClosing(Infinity, 5000)
    await vi.advanceTimersByTimeAsync(5100)
    expect(open.map((q) => q.message)).toEqual(['PiCreation 可能已在运行'])
    open[0]!.press(1)
    await vi.advanceTimersByTimeAsync(200)
    expect(await port).toBe(47620)
  })

  it('can only leave when that has not gone after 40 seconds', async () => {
    const { open, port } = whileClosing(Infinity)
    await vi.advanceTimersByTimeAsync(41_000)
    expect(open.map((q) => q.message)).toEqual(['PiCreation 已在运行'])
    open[0]!.press(0)
    expect(await port).toBeNull()
  })
})

it.runIf(process.platform !== 'darwin')('says once that the app starts, to whoever starts it again before it has a window', async () => {
  const started = new AbortController()
  const asked: Electron.MessageBoxOptions[] = []
  const presses: ((button: number) => void)[] = []
  const openLogs = vi.fn()
  const say = startingNotice(
    (question) => {
      asked.push(question)
      return new Promise((resolve) => presses.push(resolve))
    },
    openLogs,
    started.signal,
  )
  const first = say()
  await say()
  expect(asked).toMatchObject([{ message: 'PiCreation 正在启动', signal: started.signal }])
  presses[0]!(asked[0]!.buttons!.indexOf('打开日志文件夹'))
  await first
  expect(openLogs).toHaveBeenCalledOnce()
  const second = say()
  expect(asked).toHaveLength(2)
  started.abort()
  presses[1]!(0)
  await second
  await say()
  expect(asked).toHaveLength(2)
})
