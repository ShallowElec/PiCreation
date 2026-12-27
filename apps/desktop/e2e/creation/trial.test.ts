import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  for (const name of ['KEY', 'PROVIDER', 'AUTH', 'MODEL', 'KEEP_LOGIN']) vi.stubEnv(`PICREATION_EVAL_${name}`, undefined)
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
  vi.stubEnv('DISPLAY', ':trial')
  vi.stubEnv('XDG_STATE_HOME', fixture.home)
  for (const name of ['KEY', 'PROVIDER', 'AUTH', 'KEEP_LOGIN']) vi.stubEnv(`PICREATION_EVAL_${name}`, undefined)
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
  const firstTrial = new WorkerTrial()
  const data = join(firstTrial.home, 'user-data')
  const prefs = () => JSON.parse(readFileSync(join(data, 'prefs.json'), 'utf8'))
  let previous = ''
  await expect(
    firstTrial.run(async (t) => {
      previous = prefs().projects
      writeFileSync(join(data, 'machines.json'), JSON.stringify({ machines: [{ billed: true, confirmedStopped: true }] }))
      mkdirSync(join(data, 'ssh'))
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

  expect(existsSync(previous)).toBe(false)
  fixture.id = 'second'
  const providers = [{ id: 'studio', auth: ['oauth'], loggedIn: 'oauth', models: ['one'] }]
  fixture.start.mockResolvedValueOnce(
    windowWith({ evaluate: vi.fn().mockResolvedValueOnce({ providers }).mockResolvedValueOnce(undefined).mockResolvedValueOnce(session) }),
  )
  await new WorkerTrial().run(async (t) => {
    const current = prefs().projects
    expect(current).not.toBe(previous)
    const file = join(data, 'machines.json')
    expect(existsSync(file)).toBe(false)
    expect(existsSync(join(data, 'ssh'))).toBe(false)
    const rental = JSON.stringify({ machines: [{ billed: true, session: { startedAt: 1 } }] })
    writeFileSync(file, rental)
    fixture.start.mockResolvedValueOnce(windowWith({}))
    await t.reopen()
    expect(prefs().projects).toBe(current)
    expect(readFileSync(file, 'utf8')).toBe(rental)
    writeFileSync(file, JSON.stringify({ machines: [{ billed: true, confirmedStopped: true }] }))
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

it('signs in again with the supplied key in every fresh scenario without writing it to the report', async () => {
  vi.stubEnv('PICREATION_EVAL_KEY', 'offline-test-input')
  vi.resetModules()
  const { Trial: WorkerTrial } = await import('./trial')
  fixture.project.name = 'live'
  plan(['first', 'edit'], ['second', 'film'])
  const agent = { provider: 'deepseek', model: 'one' }
  const target = { ...agent, method: 'api_key' }
  fixture.signIn.mockResolvedValue(target)
  for (const id of ['first', 'second']) {
    fixture.id = id
    const session = { app: {}, preferences: { agent } }
    fixture.start.mockResolvedValueOnce(windowWith({ evaluate: vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(session) }))
    await new WorkerTrial().run(vi.fn())
    expect(JSON.stringify([summary(), evidence()])).not.toContain('offline-test-input')
  }
  expect(fixture.signIn).toHaveBeenCalledTimes(2)
  expect(fixture.signIn.mock.calls[1]?.slice(2)).toEqual([target, 'offline-test-input'])
})

it.each([
  [undefined, 'oauth'],
  ['../personal', 'oauth'],
  ['studio', undefined],
  ['studio', 'api_key'],
])('refuses to keep an evaluation login without a named OAuth destination: %s / %s', (provider, method) => {
  fixture.project.name = 'live'
  vi.stubEnv('PICREATION_EVAL_PROVIDER', provider)
  vi.stubEnv('PICREATION_EVAL_AUTH', method)
  vi.stubEnv('PICREATION_EVAL_KEEP_LOGIN', '1')
  expect(() => new Trial()).toThrow(/Saving a login/)
  expect(fixture.start).not.toHaveBeenCalled()
})

function keepLogin() {
  vi.stubEnv('XDG_STATE_HOME', fixture.home)
  vi.stubEnv('PICREATION_EVAL_PROVIDER', 'studio')
  vi.stubEnv('PICREATION_EVAL_AUTH', 'oauth')
  vi.stubEnv('PICREATION_EVAL_KEEP_LOGIN', '1')
}

it('refuses a concurrent evaluation without removing its active project or login', async () => {
  keepLogin()
  fixture.project.name = 'live'
  plan(['first', 'edit'])
  const trial = new Trial()
  mkdirSync(trial.home, { recursive: true })
  const current = join(trial.home, 'in-progress')
  writeFileSync(current, 'busy')
  await expect(trial.run(vi.fn())).rejects.toThrow(/active or interrupted/)
  expect(readFileSync(current, 'utf8')).toBe('busy')
  expect(fixture.start).not.toHaveBeenCalled()
})

it.each(['bin', 'keychain'])('carries only the separate OAuth %s vault into a fresh worker for the same provider', async (kind) => {
  keepLogin()
  fixture.project.name = 'live'
  const agent = { provider: 'studio', model: 'one' }
  const session = { app: {}, preferences: { agent } }
  const providers = [{ id: 'studio', auth: ['oauth'], loggedIn: 'oauth', models: ['one'], latest: 'one' }]
  const window = (available: typeof providers) =>
    windowWith({
      evaluate: vi.fn().mockResolvedValueOnce({ providers: available }).mockResolvedValueOnce(undefined).mockResolvedValueOnce(session),
    })
  plan(['first', 'edit'], ['second', 'edit again'])
  fixture.start.mockResolvedValueOnce(window([])).mockResolvedValueOnce(window(providers))
  fixture.signIn.mockResolvedValueOnce({ ...agent, method: 'oauth' })
  vi.resetModules()
  const first = new (await import('./trial')).Trial()
  const data = join(first.home, 'user-data')
  const vault = `evaluation-oauth.${kind}`
  const kept = kind === 'keychain' ? ['Local State', vault] : [vault]
  const projects = () => JSON.parse(readFileSync(join(data, 'prefs.json'), 'utf8')).projects
  let previous = ''
  await first.run(async () => {
    previous = projects()
    // The runner moves opaque files. The kernel tests exercise their contents through the encrypted stores.
    writeFileSync(join(data, vault), 'evaluation only')
    writeFileSync(join(data, 'Local State'), 'key material')
    for (const name of ['credentials.bin', 'credentials.keychain', 'servers.json']) writeFileSync(join(data, name), 'scenario only')
    mkdirSync(join(data, 'colab', 'records'), { recursive: true })
    writeFileSync(join(data, 'machines.json'), '{"machines":[]}')
  })
  expect(existsSync(previous)).toBe(false)
  expect(readdirSync(join(first.home, '..', 'saved')).sort()).toEqual(kept)
  fixture.id = 'second'
  vi.stubEnv('PICREATION_EVAL_KEEP_LOGIN', undefined)
  vi.stubEnv('DISPLAY', undefined)
  vi.stubEnv('WAYLAND_DISPLAY', undefined)
  vi.resetModules()
  const second = new (await import('./trial')).Trial()
  await second.run(async () => {
    expect(readFileSync(join(data, vault), 'utf8')).toBe('evaluation only')
    expect(readdirSync(data).sort()).toEqual([...kept, 'prefs.json'])
    expect(existsSync(join(data, 'colab'))).toBe(false)
    expect(projects()).not.toBe(previous)
    expect(existsSync(join(data, 'machines.json'))).toBe(false)
  })
  expect(fixture.signIn).toHaveBeenCalledTimes(1)
  expect(fixture.start.mock.calls[1]?.[2]).toBe(process.platform !== 'linux')
  expect(JSON.stringify([summary(), evidence()])).not.toContain(fixture.home)
})

it.runIf(process.platform === 'linux')(
  'stops before interactive authentication when the saved provider needs a new login without a desktop',
  async () => {
    keepLogin()
    vi.stubEnv('DISPLAY', undefined)
    vi.stubEnv('WAYLAND_DISPLAY', undefined)
    fixture.project.name = 'live'
    plan(['first', 'edit'])
    vi.resetModules()
    const trial = new (await import('./trial')).Trial()
    const saved = join(trial.home, '..', 'saved')
    mkdirSync(saved, { recursive: true })
    writeFileSync(join(saved, 'evaluation-oauth.bin'), 'evaluation only')
    fixture.start.mockResolvedValueOnce(
      windowWith({ evaluate: () => ({ providers: [{ id: 'studio', loggedIn: 'oauth', refused: true }] }) }),
    )
    await expect(trial.run(vi.fn())).rejects.toThrow('Interactive Pi login needs a desktop')
    expect(fixture.signIn).not.toHaveBeenCalled()
    expect(existsSync(trial.home)).toBe(false)
    expect(readdirSync(saved)).toEqual(['evaluation-oauth.bin'])
  },
)

it.each(['different provider', 'temporary login'])(
  'does not reuse a saved login after selecting a %s in the same worker',
  async (change) => {
    keepLogin()
    vi.resetModules()
    const { Trial: WorkerTrial } = await import('./trial')
    fixture.project.name = 'live'
    plan(['first', 'edit'], ['second', 'film'])
    for (const id of ['first', 'second']) {
      fixture.id = id
      if (id === 'second') {
        if (change === 'different provider') vi.stubEnv('PICREATION_EVAL_PROVIDER', 'other')
        else vi.stubEnv('PICREATION_EVAL_KEEP_LOGIN', '0')
      }
      const agent = { provider: process.env['PICREATION_EVAL_PROVIDER']!, model: 'one' }
      const session = { app: {}, preferences: { agent } }
      const evaluate = vi.fn()
      if (id === 'first' || change === 'different provider') evaluate.mockResolvedValueOnce({ providers: [] })
      fixture.start.mockResolvedValueOnce(
        windowWith({ evaluate: evaluate.mockResolvedValueOnce(undefined).mockResolvedValueOnce(session) }),
      )
      fixture.signIn.mockResolvedValueOnce({ ...agent, method: 'oauth' })
      await new WorkerTrial().run(vi.fn())
    }
    expect(fixture.signIn).toHaveBeenCalledTimes(2)
    expect(fixture.start.mock.calls[1]?.[0]).not.toBe(fixture.start.mock.calls[0]?.[0])
  },
)

it.each([
  ['a pending job', true, /still be billing/],
  ['an unreadable record directory', false, /isolate/],
] as const)('keeps the active profile and refuses another launch when Colab has %s', async (_, pending, reason) => {
  keepLogin()
  vi.resetModules()
  const { Trial: WorkerTrial } = await import('./trial')
  fixture.project.name = 'live'
  plan(['first', 'edit'], ['second', 'film'])
  const agent = { provider: 'studio', model: 'one' }
  fixture.signIn.mockResolvedValueOnce({ ...agent, method: 'oauth' })
  const session = { app: {}, preferences: { agent } }
  fixture.start.mockResolvedValueOnce(
    windowWith({
      evaluate: vi.fn().mockResolvedValueOnce({ providers: [] }).mockResolvedValueOnce(undefined).mockResolvedValueOnce(session),
    }),
  )
  const trial = new WorkerTrial()
  const colab = join(trial.home, 'user-data', 'colab')
  const records = join(colab, 'records')
  const record = pending ? join(records, 'job.json') : records
  const job = join(colab, 'jobs', 'job')
  const run = trial.run(async () => {
    mkdirSync(job, { recursive: true })
    if (pending) mkdirSync(records)
    writeFileSync(record, 'private damaged record')
  })
  await expect(run).rejects.toThrow(reason)
  await expect(run).rejects.not.toThrow(/private|trial-/)
  fixture.id = 'second'
  await expect(new WorkerTrial().run(vi.fn())).rejects.toThrow(/active or interrupted/)
  expect(fixture.start).toHaveBeenCalledTimes(1)
  expect(readFileSync(record, 'utf8')).toBe('private damaged record')
  expect(existsSync(job)).toBe(true)
  expect(JSON.stringify([summary(), evidence()])).not.toMatch(/private|trial-/)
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
