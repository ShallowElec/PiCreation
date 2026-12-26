import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type * as App from '../app'
import { writeEvidence } from './evidence'
import { Trial } from './trial'

const fixture = vi.hoisted(() => ({ home: '', project: { name: 'replay' }, retry: 0, start: vi.fn() }))
vi.mock('../app', async (load) => ({
  test: {
    info: () => ({
      project: fixture.project,
      repeatEachIndex: 0,
      retry: fixture.retry,
      errors: [],
      attachments: [],
      outputPath: (name: string) => join(fixture.home, name),
    }),
  },
  newHome: () => fixture.home,
  PROBING: [],
  start: fixture.start,
  openCurrentProject: async () => {},
  trackUntraced: (await load<typeof App>()).trackUntraced,
}))

it('keeps the submitted turn and original failure when the window disappears during observation', async ({ onTestFinished }) => {
  fixture.home = mkdtempSync(join(tmpdir(), 'trial-'))
  onTestFinished(() => rmSync(fixture.home, { force: true, recursive: true }))
  const evidence = () => JSON.parse(readFileSync(join(fixture.home, 'trial.json'), 'utf8'))
  const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null as string | null })
  const context = Object.assign(new EventEmitter(), { isClosed: () => false })
  const failure = new Error('agent state unavailable')
  const closed = new Error('Target page, context or browser has been closed')
  let inFlight
  const press = vi.fn()
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => false,
    locator: () => ({ getByRole: () => ({ isVisible: () => true, fill: vi.fn(), press }) }),
    waitForResponse: () => ({ ok: () => true, json: () => ({ turn: 'paid-turn' }) }),
    evaluateHandle: () => ({ evaluate: vi.fn().mockRejectedValue(closed), dispose: vi.fn() }),
    evaluate: vi
      .fn()
      .mockResolvedValueOnce({ app: {}, preferences: {} })
      .mockImplementationOnce(() => {
        inFlight = evidence()
        throw failure
      })
      .mockRejectedValue(closed),
    screenshot: vi.fn().mockRejectedValue(closed),
  })
  fixture.start.mockResolvedValueOnce(
    Object.assign(new EventEmitter(), {
      process: () => child,
      context: () => context,
      windows: () => [page],
      firstWindow: () => page,
      evaluate: vi.fn(),
      close: async () => {
        page.emit('close')
        child.signalCode = 'SIGTERM'
        child.emit('exit', null, 'SIGTERM')
        throw closed
      },
    }),
  )
  const trial = new Trial()
  await expect(
    trial.run(async (t) => {
      await t.turn('board', 'brief', [])
    }),
  ).rejects.toBe(failure)
  expect(inFlight).toMatchObject({ ready: true, finished: false, turns: [{ turn: 'paid-turn' }] })
  expect(press).toHaveBeenCalledTimes(1)
  expect(evidence().lifecycle).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ event: 'close-requested', pid: 123 }),
      expect.objectContaining({ event: 'window-closed', pid: 123 }),
      expect.objectContaining({ event: 'process-exit', exitCode: null, signalCode: 'SIGTERM' }),
    ]),
  )
  expect(evidence().failures[0]).toMatchObject({ step: 'turn', message: failure.message })
})

it('refuses an automatic retry of a live scenario before launching the app', async ({ onTestFinished }) => {
  fixture.home = mkdtempSync(join(tmpdir(), 'trial-'))
  fixture.start.mockClear()
  fixture.project.name = 'live'
  fixture.retry = 1
  onTestFinished(() => {
    fixture.project.name = 'replay'
    fixture.retry = 0
    rmSync(fixture.home, { force: true, recursive: true })
  })
  await expect(new Trial().run(vi.fn())).rejects.toThrow(/retry/)
  expect(fixture.start).not.toHaveBeenCalled()
})

it('leaves a readable, redacted checkpoint when the next observation cannot be serialized', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'trial-'))
  onTestFinished(() => rmSync(dir, { force: true, recursive: true }))
  const path = join(dir, 'trial.json')
  const secret = 'fictional"key'
  writeEvidence(path, { turns: [{ lastStatus: `error with ${secret}` }] }, secret)
  const cyclic = {}
  Object.assign(cyclic, { cyclic })
  expect(() => writeEvidence(path, cyclic, secret)).toThrow()
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ turns: [{ lastStatus: 'error with [redacted]' }] })
})
