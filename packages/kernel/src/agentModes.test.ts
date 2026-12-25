import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AgentModes } from './agentModes'
import { modeNow } from './shared/agentMode'

let dir = ''
let file = ''
const warned: string[] = []
const open = () => AgentModes.open(file, (message) => warned.push(message))

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-modes-'))
  file = join(dir, 'modes.json')
  warned.length = 0
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('keeps what two pages set at once of two agents past a restart, and nothing of one put back to its own', async () => {
  const modes = await open()
  await Promise.all([modes.set('external:a', { is: 'review' }), modes.set('agent:owner', { is: 'bypass', until: 9 })])
  const again = await open()
  expect([again.of('external:a'), again.of('agent:owner')]).toEqual([{ is: 'review' }, { is: 'bypass', until: 9 }])
  await again.set('external:a', null)
  expect((await open()).of('external:a')).toBeUndefined()
})

it('holds every agent to 全部审核 while what was kept of them cannot be read, and says so', async () => {
  await writeFile(file, '{"modes":')
  const modes = await open()
  expect(modes.of('external:a')).toEqual({ is: 'review' })
  expect(warned).toHaveLength(1)
  await modes.set('external:a', { is: 'auto' })
  expect(modes.of('external:a')).toEqual({ is: 'auto' })
})

it('has 限时 go back to the mode set for good before, also where one 限时 follows another', async () => {
  const modes = await open()
  await modes.set('external:a', { is: 'review' })
  await modes.set('external:a', { is: 'bypass', until: 9 })
  await modes.set('external:a', { is: 'auto', until: 99 })
  const { of } = { of: (await open()).of('external:a') }
  expect([modeNow(of, 98), modeNow(of, 99)]).toEqual(['auto', 'review'])
})

it('is over once its time was, though the clock is set back since', () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 9e15 })
  const timed = { is: 'bypass' as const, until: 9e15 + 60, then: 'review' as const }
  expect(modeNow(timed)).toBe('bypass')
  vi.setSystemTime(9e15 + 60)
  expect(modeNow(timed)).toBe('review')
  vi.setSystemTime(9e15)
  expect(modeNow(timed)).toBe('review')
  vi.useRealTimers()
})

it('goes by the mode from before when a new one cannot be saved', async () => {
  const modes = await open()
  await modes.set('external:a', { is: 'review' })
  const kept = await readFile(file, 'utf8')
  await rm(dir, { recursive: true })
  await expect(modes.set('external:a', { is: 'bypass' })).rejects.toThrow()
  expect(modes.of('external:a')).toEqual({ is: 'review' })
  expect(kept).toContain('review')
})
