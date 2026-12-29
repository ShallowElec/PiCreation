import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { AgentLearning } from './agentLearning'
import { dispatching, unused } from './fixtures/dispatching'
import { PROJECT_FILE } from './project'
import { privateProjectFolder } from './projectFiles'
import type { Session } from './session'
import type { Principal } from './shared/auth'
import { learningChangeSchema, learningItemSchema, type LearningChange, type LearningItem } from './shared/learning'

const person: Principal = {
  account: 'one',
  id: 'first',
  name: '导演',
  kind: 'person',
  scopes: ['view', 'edit'],
  createdAt: 0,
  expiresAt: null,
}
const page = { client: 'tab', principal: person }
const memory = { kind: 'memory', text: '字幕优先用暖白色' } as const
const skill = { kind: 'skill', name: 'tools', description: '画雨景时', text: '先画远景\n再画雨丝' } as const
const enable = { op: 'enable', enabled: true } as const
const disable = { op: 'enable', enabled: false } as const
const save = (item: LearningItem, id?: string): LearningChange => ({ op: 'save', item, id })

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'picreation-learning-'))
  const data = join(root, 'data')
  const sessions: Session[] = []
  onTestFinished(async () => {
    for (const session of sessions) if (!session.closed) await session.close()
    await rm(root, { recursive: true, force: true })
  })
  const open = async (name = 'project') => {
    const { session, a, b } = await dispatching(join(root, name))
    sessions.push(session)
    // The fixture seeds the same two node ids every time it opens a project.
    session.execute({ command: 'node.delete', args: { ids: [a, b] } }, undefined)
    return session
  }
  const session = await open()
  const file = async () => {
    const folder = join(await privateProjectFolder(data, session.project.dir), 'agent-learning')
    const [name] = await readdir(folder)
    return join(folder, name!)
  }
  return { data, session, open, file, store: new AgentLearning(data) }
}

it('creates nothing before opt-in and refuses agent attempts to enable or save', async () => {
  const { data, session, store } = await setup()
  const state = await store.read(session, page)
  expect(state).toEqual({ revision: 0, enabled: false, entries: [] })
  await expect(store.change(session, page, 0, disable, 'user')).resolves.toEqual(state)
  for (const change of [enable, save(memory)])
    await expect(store.change(session, page, 0, change, 'agent')).rejects.toMatchObject({ code: 'forbidden' })
  await expect(readdir(data)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('reopens the sealed notebook only for the same project, account and token holder, not just the same page', async () => {
  const { data, session, open, store, file } = await setup()
  await store.change(session, page, 0, enable, 'user')
  await store.change(session, page, 1, save(memory), 'agent')
  const saved = await store.change(session, page, 2, save(skill), 'user')
  await session.close()
  for (const path of [await file(), join(session.project.dir, PROJECT_FILE)]) {
    const content = await readFile(path)
    for (const text of [memory.text, skill.description, skill.text]) expect(content.includes(text)).toBe(false)
  }
  const reopened = await open()
  const fresh = new AgentLearning(data)
  expect(await fresh.read(reopened, { ...page, client: 'another' })).toEqual(saved)
  for (const other of [{ account: 'two' }, { id: 'second' }, { kind: 'device' }] as const) {
    const state = await fresh.read(reopened, { ...page, principal: { ...person, ...other } })
    expect(state).toMatchObject({ enabled: false, entries: [] })
  }
  expect((await fresh.read(await open('another'), page)).entries).toEqual([])
})

it('denies external agents and tools acting for the token holder even with edit rights', async () => {
  const { session, store } = await setup()
  const actor = 'agent:builtin'
  for (const caller of [
    { principal: { ...person, kind: 'agent' } },
    { principal: { ...person, acting: { actor } } },
    { ...page, agent: { actor, grant: unused, spend: unused } },
  ] as const) {
    await expect(store.read(session, caller)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(store.change(session, caller, 0, enable, 'user')).rejects.toMatchObject({ code: 'forbidden' })
  }
})

it('orders concurrent reads with writes and rejects stale and cancelled changes without losing the winner', async () => {
  const { session, store } = await setup()
  const stop = new AbortController()
  const first = store.change(session, page, 0, enable, 'user')
  const stale = store.change(session, page, 0, save(memory), 'user')
  const cancelled = store.change(session, page, 1, save(skill), 'agent', stop.signal)
  const last = store.read(session, page)
  stop.abort(new Error('private reason'))
  await Promise.all([
    expect(stale).rejects.toMatchObject({ code: 'conflict' }),
    expect(cancelled).rejects.toMatchObject({ message: expect.stringMatching(/取消/) }),
  ])
  expect(await last).toEqual(await first)
  expect((await store.change(session, page, 1, save(memory), 'agent')).entries).toMatchObject([memory])
})

it('keeps manual edits authoritative and lets the person manage the notebook while learning is off', async () => {
  const { session, store } = await setup()
  await store.change(session, page, 0, enable, 'user')
  const learned = await store.change(session, page, 1, save(skill), 'agent')
  const id = learned.entries[0]!.id
  const forget = { op: 'forget', id } as const
  for (const change of [disable, forget])
    await expect(store.change(session, page, 2, change, 'agent')).rejects.toMatchObject({ code: 'forbidden' })
  const off = await store.change(session, page, 2, disable, 'user')
  expect(off.entries).toEqual(learned.entries)
  await expect(store.change(session, page, 3, save(skill, id), 'agent')).rejects.toMatchObject({ code: 'forbidden' })
  const manual = { ...skill, text: '改画近景' }
  const edited = await store.change(session, page, 3, save(manual, id), 'user')
  expect(edited.entries).toMatchObject([{ ...manual, id, source: 'user' }])
  await store.change(session, page, 4, enable, 'user')
  await expect(store.change(session, page, 5, save(skill, id), 'agent')).rejects.toMatchObject({ code: 'forbidden' })
  await store.change(session, page, 5, disable, 'user')
  expect((await store.change(session, page, 6, forget, 'user')).entries).toEqual([])
  await expect(store.change(session, page, 7, save(skill, id), 'user')).rejects.toMatchObject({ code: 'conflict' })
})

it('deduplicates repeated saves without replacing a skill by name or changing its kind', async () => {
  const { session, store } = await setup()
  await store.change(session, page, 0, enable, 'user')
  const one = await store.change(session, page, 1, save(memory), 'user')
  expect(await store.change(session, page, 2, save({ ...memory, text: ` ${memory.text} ` }), 'agent')).toEqual(one)
  const two = await store.change(session, page, 2, save(skill), 'agent')
  expect(await store.change(session, page, 3, save(skill), 'agent')).toEqual(two)
  const other = { ...skill, name: 'Tools', text: '换一种方法' }
  await expect(store.change(session, page, 3, save(other), 'agent')).rejects.toMatchObject({ code: 'conflict' })
  await expect(store.change(session, page, 3, save(memory, two.entries[1]!.id), 'agent')).rejects.toMatchObject({ code: 'invalid' })
  expect(await store.read(session, page)).toEqual(two)
})

it('never evicts existing entries to make room and counts the two kinds separately', async () => {
  const { session, store } = await setup()
  for (let i = 0; i < 12; i++) await store.change(session, page, i, save({ ...memory, text: `偏好 ${i}` }), 'user')
  await expect(store.change(session, page, 12, save(memory), 'user')).rejects.toMatchObject({ code: 'refused' })
  const { entries } = await store.change(session, page, 12, save(skill), 'user')
  expect(entries[0]?.text).toBe('偏好 0')
  expect(entries[12]).toMatchObject(skill)
})

it('refuses corrupt records without resetting or disclosing them', async () => {
  const { session, store, file } = await setup()
  await store.change(session, page, 0, enable, 'user')
  const path = await file()
  await writeFile(path, memory.text)
  const error = { code: 'unavailable', message: expect.not.stringContaining(memory.text) }
  const damaged = store.read(session, page)
  await expect(damaged).rejects.toMatchObject(error)
  await expect(damaged).rejects.not.toHaveProperty('cause')
  await expect(store.change(session, page, 0, enable, 'user')).rejects.toMatchObject(error)
  expect(await readFile(path, 'utf8')).toBe(memory.text)
})

it('rejects credentials, media and chat transcripts in every field without echoing the input', async () => {
  const { session, store } = await setup()
  for (const item of [
    { ...memory, text: 'token=not-a-real-key' },
    { ...skill, name: 'sk-notarealkey' },
    { ...skill, description: '密码：示例值' },
    { ...skill, text: '-----BEGIN PRIVATE KEY-----' },
    { ...memory, text: 'data:image/png;base64,AA==' },
    { ...memory, text: 'https://example.invalid/private.png' },
    { ...skill, text: 'aBC01d+/'.repeat(12) },
    { ...skill, text: '![示例](file:///preview.png)' },
    { ...skill, text: '用户：请调色\n助手：好的' },
    { ...skill, text: 'User: hi\nAssistant: hello' },
    { ...memory, text: JSON.stringify({ role: 'user', content: '不要存原文' }) },
  ]) {
    await expect(store.change(session, page, 0, save(item), 'user')).rejects.toMatchObject({
      code: 'invalid',
      message: expect.not.stringContaining(item.text),
    })
  }
  expect((await store.read(session, page)).entries).toEqual([])
})

it('allows only the bounded, plain learning fields and reserves private skill names for lookup', () => {
  const max = { ...skill, name: '内景_1-复核', description: '场'.repeat(120), text: '稿'.repeat(3000) }
  expect(learningItemSchema.parse(max)).toEqual(max)
  for (const item of [
    { ...memory, text: ' ' },
    { ...memory, text: '偏好\n第二行' },
    { ...memory, text: '好'.repeat(161) },
    { ...memory, image: 'preview' },
    { ...skill, name: 'private:tools' },
    { ...skill, name: '../tools' },
    { ...skill, name: '名'.repeat(41) },
    { ...skill, description: '第一行\u2028第二行' },
    { ...max, description: max.description + '景' },
    { ...max, text: max.text + '末' },
  ])
    expect(learningItemSchema.safeParse(item).success).toBe(false)
  expect(learningChangeSchema.safeParse({ ...save(skill), source: 'user' }).success).toBe(false)
})
