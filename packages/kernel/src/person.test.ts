import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { OWNER } from './auth'
import { PersonStore } from './person'
import { PrefsStore } from './prefs'
import { Workspace } from './workspace'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-person-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** The people kept in `dir`'s preferences file, as a kernel starting there reads them. */
async function load(): Promise<PersonStore> {
  const prefs = new PrefsStore(new Workspace(dir, join(dir, 'prefs.json')))
  await prefs.load()
  return new PersonStore(prefs)
}

it.each([OWNER, 'a'])('keeps both of two fields one person (%s) patched at once', async (account) => {
  const persons = await load()
  await Promise.all([persons.patch(account, { runsOn: { xl: 'comfyui' } }), persons.patch(account, { lastProject: '/p' })])
  expect((await load()).get(account)).toMatchObject({ runsOn: { xl: 'comfyui' }, lastProject: '/p' })
})

it('keeps each person’s fields apart from the others’', async () => {
  const persons = await load()
  await persons.patch('a', { recentProjects: ['/a'] })
  await persons.patch(OWNER, { recentProjects: ['/o'] })
  const kept = await load()
  expect([kept.get('a').recentProjects, kept.get('b').recentProjects, kept.get(OWNER).recentProjects]).toEqual([['/a'], undefined, ['/o']])
})
