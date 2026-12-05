import { mkdtemp, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Uploads } from './uploads'

let root = ''
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-uploads-'))
})
afterEach(() => rm(root, { recursive: true, force: true }))

it('removes an upload whose last part came a day ago, and keeps one still being sent', async () => {
  const uploads = new Uploads(root, Date.now)
  await uploads.put('a', 'given-up', 0, Readable.from(['x']))
  await uploads.put('a', 'sending', 0, Readable.from(['y']))
  const dayAgo = new Date(Date.now() - 24 * 60 * 60_000)
  await utimes(join(root, 'uploads', 'a', 'given-up'), dayAgo, dayAgo)
  await uploads.sweep()
  expect([await uploads.received('a', 'given-up'), await uploads.received('a', 'sending')]).toEqual([[], [0]])
})
