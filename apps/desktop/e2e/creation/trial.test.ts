import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FullConfig, Suite, TestCase, TestResult } from '@playwright/test/reporter'
import { afterAll, beforeEach, expect, it, vi } from 'vitest'
import type * as App from '../app'
import { writeEvidence } from './evidence'
import type * as Login from './login'
import CreationReport from './report'
import { prepareScenario, Trial } from './trial'

const fixture = vi.hoisted(() => {
  for (const name of ['KEY', 'PROVIDER', 'AUTH', 'MODEL']) vi.stubEnv(`PICREATION_EVAL_${name}`, undefined)
  vi.stubEnv('DISPLAY', ':trial')
  return { home: '', id: 'first', project: { name: 'replay' }, retry: 0, start: vi.fn(), signIn: vi.fn() }
})
vi.mock('./login', async (load) => ({ ...(await load<typeof Login>()), signIn: fixture.signIn }))
vi.mock('../app', async (load) => ({
  test: {
    info: () => ({
      config: { workers: 1 },
      project: { ...fixture.project, outputDir: fixture.home },
      testId: fixture.id,
      title: fixture.id,
      repeatEachIndex: 0,
      retry: fixture.retry,
      errors: [],
      attachments: [],
      outputPath: (name: string) => join(fixture.home, fixture.id, name),
      skip: (_condition: boolean, message: string) => {
        throw new Error(message)
      },
    }),
  },
  newHome: () => fixture.home,
  PROBING: [],
  start: fixture.start,
  openCurrentProject: async () => {},
  trackUntraced: (await load<typeof App>()).trackUntraced,
}))

beforeEach(({ onTestFinished }) => {
  fixture.home = mkdtempSync(join(tmpdir(), 'trial-'))
  fixture.id = 'first'
  fixture.project.name = 'replay'
  fixture.retry = 0
  fixture.start.mockReset()
  fixture.signIn.mockReset()
  onTestFinished(() => rmSync(fixture.home, { force: true, recursive: true }))
})

afterAll(() => {
  vi.unstubAllEnvs()
})

function plan(...selected: [id: string, title: string, repeatEachIndex?: number][]) {
  const reporter = new CreationReport()
  const tests = selected.map(([id, title, repeatEachIndex = 0]) => {
    mkdirSync(join(fixture.home, id))
    return { id, title, repeatEachIndex, parent: { project: () => fixture.project }, results: [] as TestResult[] } as TestCase
  })
  reporter.onBegin({ projects: [{ outputDir: fixture.home }] } as FullConfig, { allTests: () => tests } as Suite)
  return { reporter, tests }
}

const summary = () => JSON.parse(readFileSync(join(fixture.home, 'summary.json'), 'utf8'))
const evidence = () => JSON.parse(readFileSync(join(fixture.home, fixture.id, 'trial.json'), 'utf8'))

it('keeps the submitted turn and original failure when the window disappears during observation', async () => {
  plan(['first', 'board'], ['second', 'film'])
  const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: null, signalCode: null as string | null })
  const context = Object.assign(new EventEmitter(), { isClosed: () => false })
  const failure = new Error('agent state unavailable')
  const closed = new Error('Target page, context or browser has been closed')
  let inFlight
  let beforePress
  let beforeExit
  const press = vi.fn(() => {
    beforePress = summary()
  })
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
        beforeExit = summary()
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
  expect(beforePress).toMatchObject({ attempts: [{ submission: 'uncertain', submitted: 0 }, { status: 'not-started' }] })
  expect(beforeExit).toMatchObject({
    attempts: [
      { status: 'unfinished', submission: 'submitted', submitted: 1, evidence: join('first', 'trial.json') },
      { status: 'not-started', submission: 'none' },
    ],
  })
  expect(JSON.stringify(beforeExit)).not.toContain('paid-turn')
  expect(summary().attempts[0]).toMatchObject({ status: 'failed', submission: 'submitted' })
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

it('refuses an automatic retry of a live scenario before launching the app', async () => {
  fixture.project.name = 'live'
  fixture.retry = 1
  await expect(new Trial().run(vi.fn())).rejects.toThrow(/retry/)
  expect(fixture.start).not.toHaveBeenCalled()
})

function windowWith(props: object) {
  const page = Object.assign(new EventEmitter(), { isClosed: () => false, screenshot: vi.fn() }, props)
  return Object.assign(new EventEmitter(), {
    process: () => new EventEmitter(),
    context: () => Object.assign(new EventEmitter(), { isClosed: () => false }),
    windows: () => [page],
    firstWindow: () => page,
    evaluate: vi.fn(),
    close: vi.fn(),
  })
}

it('never presses Enter if the run cannot keep a pre-submission checkpoint', async () => {
  plan(['first', 'board'])
  const press = vi.fn()
  const fill = () => mkdirSync(join(fixture.home, 'summary.json.tmp'))
  fixture.start.mockResolvedValueOnce(
    windowWith({
      evaluate: () => ({ app: {}, preferences: {} }),
      locator: () => ({ getByRole: () => ({ isVisible: () => true, fill, press }) }),
      evaluateHandle: vi.fn(),
      waitForResponse: vi.fn(),
    }),
  )
  await expect(
    new Trial().run(async (t) => {
      await t.turn('board', 'brief', [])
    }),
  ).rejects.toThrow(/summary\.json\.tmp/)
  expect(press).not.toHaveBeenCalled()
  expect(summary()).toMatchObject({ attempts: [{ status: 'unfinished', submission: 'none' }], resume: [] })
})

it('does not offer an unconfirmed live send again and continues with a fresh project in the same signed-in worker', async () => {
  vi.resetModules()
  const { Trial: WorkerTrial } = await import('./trial')
  fixture.project.name = 'live'
  const { tests, reporter } = plan(['first', 'edit'], ['second', 'film (+)'], ['third', 'edit', 1], ['fourth', 'film (+)', 1])
  const agent = { provider: 'studio', model: 'one' }
  const session = { app: {}, preferences: { agent } }
  fixture.signIn.mockResolvedValueOnce({ ...agent, method: 'oauth' })
  const lost = new Error('No response after submission')
  const press = vi.fn()
  fixture.start.mockResolvedValueOnce(
    windowWith({
      evaluate: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(session),
      locator: () => ({ getByRole: () => ({ isVisible: () => true, fill: vi.fn(), press }) }),
      evaluateHandle: () => ({ evaluate: vi.fn(), dispose: vi.fn() }),
      waitForResponse: () => Promise.reject(lost),
    }),
  )
  await expect(
    new WorkerTrial().run(async (t) => {
      await t.turn('text', 'brief', [])
    }),
  ).rejects.toBe(lost)
  await expect(new WorkerTrial().run(vi.fn())).rejects.toThrow(/repeat/)
  expect(press).toHaveBeenCalledTimes(1)
  expect(summary().attempts[0]).toMatchObject({ status: 'failed', submission: 'uncertain', submitted: 0 })
  const [first, second] = summary().resume
  expect(first).toMatchObject({ mode: 'live', attempt: 1 })
  expect(second).toMatchObject({ mode: 'live', attempt: 2 })
  expect('live creation.e2e.ts edit').not.toMatch(new RegExp(first.grep))
  expect('live creation.e2e.ts film (+)').toMatch(new RegExp(first.grep))
  expect('replay creation.e2e.ts film (+)').not.toMatch(new RegExp(first.grep))
  expect('live creation.e2e.ts edit').toMatch(new RegExp(second.grep))
  expect('live creation.e2e.ts edits').not.toMatch(new RegExp(second.grep))

  const prefs = () => JSON.parse(readFileSync(join(fixture.home, 'user-data', 'prefs.json'), 'utf8'))
  const previous = prefs().projects
  const data = join(fixture.home, 'user-data')
  const vault = join(data, 'credentials.keychain')
  writeFileSync(vault, 'sealed')
  const login = statSync(vault).ino
  writeFileSync(join(data, 'machines.json'), JSON.stringify({ machines: [{ billed: true, confirmedStopped: true }] }))
  mkdirSync(join(data, 'ssh'))
  fixture.id = 'second'
  const providers = [{ id: 'studio', auth: ['oauth'], loggedIn: 'oauth', models: ['one'] }]
  fixture.start.mockResolvedValueOnce(
    windowWith({ evaluate: vi.fn().mockResolvedValueOnce({ providers }).mockResolvedValueOnce(undefined).mockResolvedValueOnce(session) }),
  )
  await new WorkerTrial().run(async (t) => {
    const current = prefs().projects
    expect(current).not.toBe(previous)
    expect(statSync(vault).ino).toBe(login)
    const file = join(data, 'machines.json')
    expect(existsSync(file)).toBe(false)
    expect(existsSync(join(data, 'ssh'))).toBe(false)
    const rental = JSON.stringify({ machines: [{ billed: true, session: { startedAt: 1 } }] })
    writeFileSync(file, rental)
    fixture.start.mockResolvedValueOnce(windowWith({}))
    await t.reopen()
    expect(prefs().projects).toBe(current)
    expect(readFileSync(file, 'utf8')).toBe(rental)
  })
  expect(fixture.signIn).toHaveBeenCalledTimes(1)
  expect(JSON.stringify([summary(), evidence()])).not.toContain(fixture.home)
  expect(summary().attempts[1].status).toBe('passed')
  tests[0]!.results.push({ status: 'failed', duration: 100 } as TestResult)
  tests[1]!.results.push({ status: 'timedOut', duration: 200 } as TestResult)
  reporter.onEnd()
  expect(summary().attempts[1]).toMatchObject({ status: 'timedOut', ms: 200 })
  expect(summary().scores[0]).toMatchObject({ passed: 0, attempts: 1, notStarted: 1, allPassed: false })
  expect(summary().resume).toEqual([second])
})

it('does not archive a previous rental whose release was never confirmed', () => {
  prepareScenario(fixture.home, true)
  const file = join(fixture.home, 'user-data', 'machines.json')
  const active = JSON.stringify({ machines: [{ billed: true, session: { startedAt: 0 } }] })
  writeFileSync(file, active)
  expect(() => prepareScenario(fixture.home, true)).toThrow(/still be billing/)
  expect(readFileSync(file, 'utf8')).toBe(active)
})

it('stops before reusing unreadable machine state without disclosing the temporary profile', () => {
  prepareScenario(fixture.home, true)
  writeFileSync(join(fixture.home, 'user-data', 'machines.json'), 'private worker address')
  const prepare = () => prepareScenario(fixture.home, true)
  expect(prepare).toThrow(/isolate/)
  expect(prepare).not.toThrow(/private|trial-/)
})

it('keeps later live trials unstarted after cancelled login, even when the next worker has no login state', async () => {
  fixture.project.name = 'live'
  const { reporter, tests } = plan(['first', 'edit'], ['second', 'film'])
  const privateMessage = 'Login cancelled for user@example.test at https://example.test/?code=private'
  fixture.signIn.mockRejectedValueOnce(new Error(privateMessage))
  fixture.start.mockResolvedValueOnce(windowWith({}))
  const failed = new Trial().run(vi.fn())
  await expect(failed).rejects.toThrow(/cancelled/)
  await expect(failed).rejects.not.toThrow(/example\.test|private/)
  expect(JSON.stringify([summary(), evidence()])).not.toMatch(/example\.test|private/)
  fixture.id = 'second'
  await expect(new Trial().run(vi.fn())).rejects.toThrow(/Not asking for login/)
  expect(fixture.start).toHaveBeenCalledTimes(1)
  tests[0]!.results.push({ status: 'failed', duration: 30 } as TestResult)
  tests[1]!.results.push({ status: 'skipped', duration: 0 } as TestResult)
  reporter.onEnd()
  expect(summary()).toMatchObject({
    attempts: [
      { status: 'setup-error', submission: 'none' },
      { status: 'not-started', submission: 'none' },
    ],
    scores: [
      { setupErrors: 1, attempts: 0 },
      { notStarted: 1, attempts: 0 },
    ],
  })
})

it('leaves a readable, redacted checkpoint when the next observation cannot be serialized', () => {
  const path = join(fixture.home, 'trial.json')
  const secret = 'fictional"key'
  writeEvidence(path, { turns: [{ lastStatus: `error with ${secret}` }] }, secret)
  const cyclic = {}
  Object.assign(cyclic, { cyclic })
  expect(() => writeEvidence(path, cyclic, secret)).toThrow()
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ turns: [{ lastStatus: 'error with [redacted]' }] })
})
