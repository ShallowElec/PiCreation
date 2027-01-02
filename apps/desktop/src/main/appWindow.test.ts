import { expect, it, vi } from 'vitest'
import { AppWindow } from './appWindow'
import { mayLeave, SAVE_MS } from './leaveGuard'
import type { Shown } from './senders'

const LOCAL: Shown = { page: 'local', origin: 'http://127.0.0.1:47620' }
const SERVER: Shown = { page: 'server', serverId: 'gpu', origin: 'https://gpu.example.com:47610' }

class FakeWindow {
  readonly webContents = {}
  #destroyed = false
  isDestroyed = () => this.#destroyed
  destroy = () => {
    if (this.#destroyed) throw new Error('Object has been destroyed')
    this.#destroyed = true
  }
}

const now = (shown: Shown) => () => Promise.resolve(shown)

/** A move's wait, such as a server's session being made, ended when the test says. */
function wait(shown: Shown) {
  let done!: () => void
  const promise = new Promise<Shown>((resolve) => (done = () => resolve(shown)))
  return { ready: () => promise, done }
}

it.each([
  ['the first move’s wait ends first', [0, 1]],
  ['the second move’s wait ends first', [1, 0]],
] as const)('leaves one live window, the last one asked for, when two moves overlap: %s', async (_, order) => {
  const app = new AppWindow<FakeWindow>()
  const first = await app.move(now(LOCAL), () => new FakeWindow())
  const made: FakeWindow[] = []
  const waits = [wait(SERVER), wait(LOCAL)]
  const moves = [
    app.move(waits[0]!.ready, () => (made[0] = new FakeWindow())),
    app.move(waits[1]!.ready, () => (made[1] = new FakeWindow())),
  ]
  for (const i of order) waits[i]!.done()
  await Promise.all(moves)

  const live = [first!, ...made].filter((w) => w !== undefined && !w.isDestroyed())
  expect(live).toEqual([made[1]])
  expect(app.pageOf(made[1]!.webContents, LOCAL.origin)).toBe('local')
  expect(app.pageOf(first!.webContents, LOCAL.origin)).toBeNull()
})

it.each([
  ['a server', SERVER],
  ['本机 after connecting failed', LOCAL],
] as const)('keeps the old window when a change made on the way to %s cannot be saved and the person cancels', async (_, target) => {
  const app = new AppWindow<FakeWindow>()
  const original = await app.move(now(LOCAL), () => new FakeWindow())
  const left: string[] = []
  const confirm = vi.fn(async () => false)
  const leave = () => mayLeave({ save: async () => left, confirm, log: () => undefined }, '继续')
  expect(await leave()).toBe(true)
  const destination = wait(target)
  const opening = app.move(destination.ready, () => new FakeWindow(), leave)
  left.push('剧本：未连接')
  destination.done()
  expect(await opening).toBeNull()
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ detail: '剧本：未连接', buttons: ['取消', '仍然继续'] }))
  expect(app.window).toBe(original)
  expect(app.pageOf(original!.webContents, LOCAL.origin)).toBe('local')
})

it('keeps the server window when the last save times out and the person cancels going back to 本机', async () => {
  vi.useFakeTimers()
  try {
    const app = new AppWindow<FakeWindow>()
    const original = await app.move(now(SERVER), () => new FakeWindow())
    const confirm = vi.fn(async () => false)
    const leave = () => mayLeave({ save: () => new Promise(() => {}), confirm, log: () => undefined }, '继续')
    const opening = app.move(now(LOCAL), () => new FakeWindow(), leave)
    await vi.advanceTimersByTimeAsync(SAVE_MS)
    expect(await opening).toBeNull()
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ message: '有修改可能没有保存' }))
    expect(app.window).toBe(original)
    expect(app.pageOf(original!.webContents, SERVER.origin)).toBe('server')
  } finally {
    vi.useRealTimers()
  }
})

it('replaces the old window only after the person agrees to give up the last unsaved edit', async () => {
  const app = new AppWindow<FakeWindow>()
  const original = await app.move(now(LOCAL), () => new FakeWindow())
  const confirm = vi.fn(async () => {
    expect(app.window).toBe(original)
    return true
  })
  const leave = () => mayLeave({ save: async () => ['选区：未连接'], confirm, log: () => undefined }, '继续')
  const opened = await app.move(now(SERVER), () => new FakeWindow(), leave)
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ detail: '选区：未连接' }))
  expect(original!.isDestroyed()).toBe(true)
  expect(app.pageOf(opened!.webContents, SERVER.origin)).toBe('server')
})

it('does not replace a newer window when the person finally agrees to give up the old page’s changes', async () => {
  const app = new AppWindow<FakeWindow>()
  await app.move(now(LOCAL), () => new FakeWindow())
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<boolean>()
  const opening = app.move(
    now(SERVER),
    () => new FakeWindow(),
    () => {
      asked.resolve()
      return answer.promise
    },
  )
  await asked.promise
  const newer = await app.move(now(LOCAL), () => new FakeWindow())
  answer.resolve(true)
  expect(await opening).toBeNull()
  expect(app.window).toBe(newer)
})

it('keeps the window where it is when told to stay after a move began', async () => {
  const app = new AppWindow<FakeWindow>()
  const first = await app.move(now(LOCAL), () => new FakeWindow())
  const server = wait(SERVER)
  const move = app.move(server.ready, () => new FakeWindow())
  app.stay()
  server.done()

  expect(await move).toBeNull()
  expect(app.window).toBe(first)
  expect(app.pageOf(first!.webContents, LOCAL.origin)).toBe('local')
})
