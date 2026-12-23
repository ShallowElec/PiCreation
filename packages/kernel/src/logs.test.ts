import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Logs } from './logs'
import type { LogBatch } from './shared/api'

beforeEach(() => {
  // Every line also goes to the console, which would only fill the test output.
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('the log', () => {
  it('keeps only the newest lines', () => {
    const logs = new Logs(() => {}, { keep: 3 })
    for (const n of [1, 2, 3, 4, 5]) logs.add('kernel', 'info', `line ${n}`)
    expect(logs.state().entries.map((e) => [e.seq, e.message])).toEqual([
      [3, 'line 3'],
      [4, 'line 4'],
      [5, 'line 5'],
    ])
  })

  it('keeps a plugin’s lines as they may be shown, and the kernel’s own, which name the files they are about, whole', () => {
    const logs = new Logs(() => {}, { shown: (said) => said.replace('/home/ann/', '') })
    logs.add('a.plugin', 'warn', 'cannot open /home/ann/a.json')
    logs.add('kernel', 'warn', 'cannot open /home/ann/a.json')
    expect(logs.state().entries.map((e) => e.message)).toEqual(['cannot open a.json', 'cannot open /home/ann/a.json'])
  })

  it.each([
    ['whole', false, '[a.plugin] cannot open /home/ann/a.json'],
    ['as it keeps them where the console is a file', true, '[a.plugin] cannot open a.json'],
  ])('prints a plugin’s lines %s', (_, consoleKept, printed) => {
    const logs = new Logs(() => {}, { shown: (said) => said.replace('/home/ann/', ''), consoleKept })
    logs.add('a.plugin', 'warn', 'cannot open /home/ann/a.json')
    expect(console.warn).toHaveBeenCalledWith(printed)
  })

  it('pushes new lines in one batch a few times a second', () => {
    vi.useFakeTimers()
    const batches: LogBatch[] = []
    const logs = new Logs((b) => batches.push(b))
    logs.add('a.plugin', 'info', 'one')
    logs.add('a.plugin', 'warn', 'two')
    expect(batches).toEqual([])
    vi.advanceTimersByTime(250)
    expect(batches).toHaveLength(1)
    expect(batches[0]?.entries.map((e) => [e.source, e.level, e.message])).toEqual([
      ['a.plugin', 'info', 'one'],
      ['a.plugin', 'warn', 'two'],
    ])
  })

  it('counts the errors, not the warnings, until the user has seen them, and says so at once', () => {
    const batches: LogBatch[] = []
    const logs = new Logs((b) => batches.push(b))
    logs.add('kernel', 'info', 'fine')
    logs.add('a.plugin', 'debug', 'looked')
    logs.add('kernel', 'warn', 'odd')
    logs.add('kernel', 'error', 'bad')
    expect(logs.unseen).toBe(1)
    logs.markSeen()
    expect(logs.state().unseen).toBe(0)
    expect(batches.at(-1)?.unseen).toBe(0)
  })

  it('starts its file over past the size limit, keeping the one before', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-logs-'))
    const file = join(dir, 'logs', 'kernel.log')
    const logs = new Logs(() => {}, { file, fileBytes: 120 })
    for (const n of [1, 2, 3]) logs.add('kernel', 'info', `line ${n} ${'x'.repeat(40)}`)
    await logs.close()
    expect(await readFile(join(dir, 'logs', 'kernel.1.log'), 'utf8')).toContain('line 2')
    expect(await readFile(file, 'utf8')).toMatch(/^\S+ INFO {2}\[kernel\] line 3 x+\n$/)
    await rm(dir, { recursive: true, force: true })
  })

  it('leaves its file out while a line cannot be written, says so once, and goes on with it as soon as one can be', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-logs-'))
    const file = join(dir, 'logs', 'kernel.log')
    const logs = new Logs(() => {}, { file })
    // A file where the folder should be refuses every line.
    await writeFile(join(dir, 'logs'), '')
    logs.add('kernel', 'info', 'one')
    logs.add('kernel', 'info', 'two')
    await logs.close()
    expect(logs.state().file).toBeUndefined()
    expect(console.error).toHaveBeenCalledOnce()
    await rm(join(dir, 'logs'))
    logs.add('kernel', 'info', 'three')
    await logs.close()
    expect(logs.state().file).toBe(file)
    expect(await readFile(file, 'utf8')).toContain('three')
    await rm(dir, { recursive: true, force: true })
  })

  it('tells what fails again and again once a minute, with how often', () => {
    vi.useFakeTimers()
    const logs = new Logs(() => {})
    for (let n = 0; n < 4; n++) logs.failed('could not save the project', new Error('EACCES: permission denied'))
    vi.advanceTimersByTime(60_000)
    expect(logs.state().entries.map((e) => [e.level, e.message])).toEqual([
      ['error', 'could not save the project: EACCES: permission denied'],
      ['error', 'could not save the project: EACCES: permission denied (3 more times in the last minute)'],
    ])
  })

  it("puts a plugin's line in the app's file and in the plugin's own file beside it", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-logs-'))
    const logs = new Logs(() => {}, { file: join(dir, 'logs', 'kernel.log') })
    logs.add('kernel', 'info', 'started')
    logs.addForPlugin('test.ui', 'error', 'page: Broken: it failed')
    await logs.close()
    expect(await readFile(join(dir, 'logs', 'plugins', 'test.ui.log'), 'utf8')).toMatch(
      /^\S+ ERROR \[test\.ui\] page: Broken: it failed\n$/,
    )
    expect(await readFile(join(dir, 'logs', 'kernel.log'), 'utf8')).toContain('[test.ui] page: Broken: it failed')
    expect(logs.state().entries.at(-1)).toMatchObject({ source: 'test.ui', level: 'error' })
    await rm(dir, { recursive: true, force: true })
  })
})
