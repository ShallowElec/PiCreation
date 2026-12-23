import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { FolderInUse, startOrLeave, toldTheFirst } from './secondStart'

let dir = ''
beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), 'picreation-second-'))))
afterEach(() => rm(dir, { recursive: true, force: true }))

it.each([
  ['is told', `${hostname()}-104`, true],
  ['ended just now', null, false],
  ['is on another computer, or this one had another name', 'studio-mac-104', false],
])('a start that Chromium refuses leaves only when the first %s', async (_, mark, told) => {
  if (mark) await symlink(mark, join(dir, 'SingletonLock'))
  expect(toldTheFirst(() => false, dir)).toBe(told)
})

/** Starts with the folder held as `held` says, one start after another, the person pressing `presses`. */
async function starting(held: FolderInUse['held'][], ...presses: string[]) {
  const asked: Electron.MessageBoxOptions[] = []
  const start = vi.fn((_over?: number) => {
    const now = held.shift()
    return now ? Promise.reject(new FolderInUse('in use', now)) : Promise.resolve(47620)
  })
  const port = await startOrLeave(start, (question) => {
    asked.push(question)
    return Promise.resolve(question.buttons!.indexOf(presses.shift()!))
  })
  return { port, asked, overs: start.mock.calls.map(([over]) => over) }
}

it('a start while a PiCreation certainly runs can only leave', async () => {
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
  await expect(startOrLeave(() => Promise.reject(new Error('找不到 Node')), ask)).rejects.toThrow('找不到 Node')
  expect(ask).not.toHaveBeenCalled()
})
