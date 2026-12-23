import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { lies, photo, UPRIGHT } from './fakePhoto'
import { thumbnails } from './thumbs'

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-thumbs-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it.each([1, 6])('still shows a photo tagged %i small as it was shown when its file is away', async (orientation) => {
  const path = join(dir, '灯塔.png')
  await photo(orientation).png().toFile(path)
  const small = thumbnails(join(dir, 'thumbs'))
  await small('a', path, 64)
  await rename(path, join(dir, '搬走.png'))
  expect(await lies((await small('a', path, 64))!)).toEqual(UPRIGHT)
  expect(await small('b', path, 64)).toBeNull()
})
