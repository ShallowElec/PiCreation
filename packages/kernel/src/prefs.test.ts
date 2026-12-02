import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { PrefsStore } from './prefs'
import { Workspace } from './workspace'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-prefs-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

it('update keeps other preferences and writes the file', async () => {
  const file = join(dir, 'prefs.json')
  await writeFile(file, JSON.stringify({ lastProject: '/a', disabledPlugins: ['a.b'] }))
  const prefs = new PrefsStore(new Workspace(dir, file))
  await prefs.load()
  await prefs.update({ lastProject: '/b' })
  const expected = { lastProject: '/b', disabledPlugins: ['a.b'] }
  expect(prefs.value).toEqual(expected)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(expected)
})
