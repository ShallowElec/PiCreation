import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { startMark } from './startMark'

let dir = ''
let file = ''

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-start-'))
  // A first launch has no user-data folder yet.
  file = join(dir, 'user-data', 'start-pending')
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('the launch after one that died before its window painted knows it failed', () => {
  expect(startMark(file).failed).toBe(false)
  expect(startMark(file).failed).toBe(true)
})

it('the launch after one that painted or quit finds nothing wrong', () => {
  startMark(file).done()
  expect(startMark(file).failed).toBe(false)
})
