import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { OWNER } from './auth'
import type { ShellMessage } from './cli'
import { GatewayLink } from './gatewayLink'
import { GatewayPersons, PrefsPersons } from './person'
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
async function load(): Promise<PrefsPersons> {
  const prefs = new PrefsStore(new Workspace(dir, join(dir, 'prefs.json')))
  await prefs.load()
  return new PrefsPersons(prefs)
}

it.each([OWNER, 'a'])('keeps both of two preferences one person (%s) changed on two pages, and tells of each', async (account) => {
  const persons = await load()
  const heard: unknown[] = []
  persons.on((whose) => heard.push([whose, persons.get(whose).preferences]))
  await Promise.all([
    persons.patch(account, { preferences: { taskModels: {} } }),
    persons.patch(account, { preferences: { sky: true } }),
    persons.patch(account, { lastProject: '/p' }),
  ])
  const both = { taskModels: {}, sky: true }
  expect([heard, (await load()).get(account).preferences]).toEqual([
    [
      [account, { taskModels: {} }],
      [account, both],
    ],
    both,
  ])
})

it.each([OWNER, 'a'])(
  'leaves a yes one person (%s) took back on one page taken back when another says yes for another tool',
  async (account) => {
    const persons = await load()
    const yes = { on: 'fal', model: 'cloud:fal:sam', prices: [] }
    await persons.patch(account, { preferences: { taskModels: { segment: yes, erase: yes } } })
    await Promise.all([
      persons.patch(account, { preferences: { taskModels: { segment: null } } }),
      persons.patch(account, { preferences: { taskModels: { cutout: yes } } }),
    ])
    expect((await load()).get(account).preferences).toEqual({ taskModels: { erase: yes, cutout: yes } })
  },
)

it.each([OWNER, 'a'])('keeps what one person (%s) had, and tells their pages so, when a change cannot be written', async (account) => {
  const persons = await load()
  await persons.patch(account, { preferences: { sky: true } })
  // A folder where the file goes, which no write can replace.
  await rm(join(dir, 'prefs.json'))
  await mkdir(join(dir, 'prefs.json'))
  const heard: unknown[] = []
  persons.on((whose) => heard.push(persons.get(whose).preferences))
  await expect(persons.patch(account, { preferences: { sky: false } })).rejects.toThrow()
  expect([heard.at(-1), persons.get(account).preferences]).toEqual([{ sky: true }, { sky: true }])
})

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

it('shows a patch sent to the gateway at once, over what the gateway says of a change before it', async () => {
  const listeners: ((message: ShellMessage) => void)[] = []
  const tell = (message: ShellMessage) => listeners.forEach((listener) => listener(message))
  const answers: (() => void)[] = []
  const gateway = new GatewayLink(
    (report) => {
      if (report.type !== 'ask') return
      if (report.ask.op === 'person') return queueMicrotask(() => tell({ type: 'answer', id: report.id, value: {} }))
      answers.push(() => tell({ type: 'answer', id: report.id, value: { lastProject: '/b', recentProjects: ['/a'] } }))
    },
    (listener) => listeners.push(listener),
  )
  const persons = new GatewayPersons(await load(), gateway)
  await persons.load('a')
  const patched = persons.patch('a', { lastProject: '/b' })
  // Another kernel's patch, which the gateway applied before this one.
  tell({ type: 'person', account: 'a', person: { recentProjects: ['/a'] } })
  expect(persons.get('a')).toEqual({ lastProject: '/b', recentProjects: ['/a'] })
  answers.shift()?.()
  await patched
  expect(persons.get('a')).toEqual({ lastProject: '/b', recentProjects: ['/a'] })
})

it('tells the pages what the gateway keeps when it could not save a patch', async () => {
  const listeners: ((message: ShellMessage) => void)[] = []
  const gateway = new GatewayLink(
    (report) => {
      if (report.type !== 'ask') return
      const answer =
        report.ask.op === 'person'
          ? { value: { preferences: { sky: true } } }
          : { error: { code: 'unavailable' as const, message: '磁盘已满' } }
      queueMicrotask(() => listeners.forEach((listener) => listener({ type: 'answer', id: report.id, ...answer })))
    },
    (listener) => listeners.push(listener),
  )
  const persons = new GatewayPersons(await load(), gateway)
  await persons.load('a')
  const heard: unknown[] = []
  persons.on((whose) => heard.push(persons.get(whose).preferences))
  await expect(persons.patch('a', { preferences: { sky: false } })).rejects.toThrow('磁盘已满')
  expect(heard).toEqual([{ sky: true }])
})
