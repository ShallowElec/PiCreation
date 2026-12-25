import { ChildProcess, spawnSync } from 'node:child_process'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { catchFaults, hearKernel, type FaultSink } from './faults'

/** What `catchFaults` has the process do for each kind of fault, called here as Node would: Vitest hears the real ones. */
let caught: Record<string, (error: unknown) => void>
let said: string[]
beforeEach(() => {
  vi.useFakeTimers()
  caught = {}
  said = []
  vi.spyOn(process, 'on').mockImplementation(((event: string, hear: (error: unknown) => void) => {
    caught[event] = hear
    return process
  }) as never)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each([
  { order: ['exit', 'failed', 'disconnect'], result: ['项目被占用'] },
  { order: ['exit', 'ready', 'disconnect'], result: ['SIGKILL'] },
  { order: ['ready', 'disconnect', 'exit'], result: ['ready'] },
  { order: ['disconnect', 'exit'], result: ['SIGKILL'] },
  { order: ['proxy', 'exit', 'disconnect'], result: ['proxy', 'SIGKILL'] },
])('reports the startup failure or a live port when the shell hears $order', ({ order, result }) => {
  const child = new ChildProcess()
  const hear = (report: { type: string; message?: string }) => said.push(report.message ?? report.type)
  hearKernel(child, hear, (status) => said.push(status))
  for (const event of order) {
    if (event === 'exit') child.emit('exit', null, 'SIGKILL')
    else if (event === 'disconnect') child.emit('disconnect')
    else child.emit('message', event === 'failed' ? { type: event, message: '项目被占用' } : { type: event })
  }
  expect(said).toEqual(result)
})

function start(sink: Partial<FaultSink> = {}, exit = vi.fn()) {
  catchFaults({ log: (message) => said.push(message), ...sink }, exit)
  return exit
}

it('goes on after a rejection that nothing handled, having told it with its stack', () => {
  const code = `import { catchFaults } from ${JSON.stringify(new URL('./faults.ts', import.meta.url).href)}
catchFaults({ log: (message) => console.log(message) })
async function hashAll() { throw new Error('the disk is full') }
void hashAll()
setTimeout(() => console.log('still here'), 10)`
  const { stdout, status } = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', code], { encoding: 'utf8' })
  expect(stdout).toMatch(/Error: the disk is full\n\s+at hashAll [^]*still here\n$/)
  expect(status).toBe(0)
})

it('tells the rejections of one place once a minute, with how often they came, and those of another at once', () => {
  start()
  const loop = (name: string) => caught['unhandledRejection']!(new Error(`could not write ${name}.tmp`))
  for (const name of ['a', 'b', 'c']) loop(name)
  caught['unhandledRejection']!(new Error('elsewhere'))
  expect(said.map((line) => /could not write|elsewhere/.exec(line)?.[0])).toEqual(['could not write', 'elsewhere'])
  vi.advanceTimersByTime(60_000)
  expect(said).toHaveLength(3)
  expect(said[2]).toContain('2 more times in the last minute')
  // A minute without one ends the count.
  vi.advanceTimersByTime(60_000)
  loop('d')
  expect(said).toHaveLength(4)
  expect(said[3]).not.toContain('more times')
})

it.each([
  ['as soon as the last save is made', () => Promise.resolve(), 0],
  ['though the last save fails', () => Promise.reject(new Error('no room')), 0],
  [
    'though the last save cannot even begin',
    () => {
      throw new Error('no project')
    },
    0,
  ],
  ['without a last save that takes longer than 5 s', () => new Promise(() => undefined), 5_000],
])('ends the process with 1 after an exception that nothing caught, %s', async (_, last, ms) => {
  const exit = start({ last })
  caught['uncaughtException']!(new Error('broken'))
  expect(exit).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(ms)
  expect(exit.mock.calls).toEqual([[1]])
  expect(said[0]).toContain('Error: broken')
})
