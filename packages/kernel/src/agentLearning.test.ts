import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AgentLearning } from './agentLearning'
import { dispatching, unused } from './fixtures/dispatching'
import { learningText } from './learningEvidence'
import { PROJECT_FILE } from './project'
import { moveProjectFiles, privateProjectFolder } from './projectFiles'
import { machineVault } from './secrets'
import type { Session } from './session'
import type { Principal } from './shared/auth'
import { learningChangeSchema, learningItemSchema, type LearningChange, type LearningItem } from './shared/learning'

// A disk that fills up only after the wider scope is durable. All successful writes still reach the real vault.
const disk = vi.hoisted(() => ({ personal: '', committed: false, fail: '' }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof FsPromises>()
  return {
    ...fs,
    rename: async (...args: Parameters<typeof fs.rename>) => {
      const file = String(args[1])
      const personal = dirname(file) === disk.personal
      if (disk.committed && file.endsWith('.bin') && disk.fail === (personal ? 'personal' : 'project')) throw new Error('full')
      await fs.rename(...args)
      if (personal && file.endsWith('.bin')) disk.committed = true
    },
  }
})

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
const vote = (n: number, id = 'aspect-portrait') => ({ id, text: learningText(id)!, sample: n.toString(16).padStart(64, '0') })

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
  return { root, data, session, open, file, store: new AgentLearning(data) }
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
    await expect(store.remember(session, caller, memory.text)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(store.observe(session, caller, vote(1))).rejects.toMatchObject({ code: 'forbidden' })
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

it('remembers an explicit preference without opting in or promoting old notes and skills on a project move', async () => {
  const { root, data, session, open, store } = await setup()
  const local = await store.change(session, page, 0, save(memory), 'user')
  const project = await store.change(session, page, local.revision, save(skill), 'user')
  const text = '我不要紫色调'
  const saved = await store.remember(session, page, text)
  expect(saved.enabled).toBe(false)
  expect(saved.entries).toEqual([
    ...project.entries,
    expect.objectContaining({ kind: 'memory', text, scope: 'personal', source: 'user', via: 'chat' }),
  ])
  expect(await store.remember(session, page, text)).toEqual(saved)
  const folder = join(data, 'agent-learning')
  expect((await readFile(join(folder, (await readdir(folder))[0]!))).includes(text)).toBe(false)
  await session.close()
  const moved = join(root, 'moved')
  await rename(session.project.dir, moved)
  await moveProjectFiles(data, session.project.dir, moved)
  const fresh = new AgentLearning(data)
  expect(await fresh.read(await open('moved'), page)).toEqual(saved)
  const other = await open('project')
  expect(await fresh.read(other, page)).toMatchObject({ enabled: false, entries: [saved.entries[2]] })
  for (const different of [{ account: 'two' }, { id: 'another' }, { device: { id: 'phone', name: '手机', kind: 'browser' } }] as const)
    expect((await fresh.read(other, { principal: { ...person, ...different } })).entries).toEqual([])
})

it('moves a memory in either direction and invalidates an older edit in another project without losing the winner', async () => {
  const { data, session, open, store } = await setup()
  const other = await open('other')
  const first = await store.change(session, page, 0, save(memory), 'user')
  const id = first.entries[0]!.id
  const across = await store.change(session, page, first.revision, save({ ...memory, scope: 'personal' }, id), 'user')
  const fresh = new AgentLearning(data)
  const there = await fresh.read(other, page)
  expect(there.entries).toEqual(across.entries)
  const edited = { ...memory, text: '字幕只用浅灰色', scope: 'project' } as const
  const moved = fresh.change(other, page, there.revision, save(edited, id), 'user')
  await expect(store.change(session, page, across.revision, { op: 'forget', id }, 'user')).rejects.toMatchObject({ code: 'conflict' })
  expect((await moved).entries).toMatchObject([{ ...edited, id }])
  expect((await store.read(session, page)).entries).toEqual([])
  expect(await new AgentLearning(data).read(other, page)).toEqual(await moved)
})

it('keeps model writes in the enabled project and rejects private material in direct requests', async () => {
  const { session, store } = await setup()
  const active = await store.change(session, page, 0, enable, 'user')
  const across = save({ ...memory, scope: 'personal' })
  await expect(store.change(session, page, active.revision, across, 'agent')).rejects.toMatchObject({ code: 'forbidden' })
  await expect(store.remember(session, page, 'token=not-a-real-key')).rejects.toMatchObject({ code: 'invalid' })
  await expect(store.remember(session, page, '第一行\n第二行')).rejects.toMatchObject({ code: 'invalid' })
  const stop = new AbortController()
  const cancelled = store.remember(session, page, memory.text, stop.signal)
  stop.abort()
  await expect(cancelled).rejects.toMatchObject({ code: 'refused' })
  expect(await store.read(session, page)).toEqual(active)
})

it('counts independent choices across enabled projects and saves only the suggestion the person accepted', async () => {
  const { data, session, open, store } = await setup()
  const other = await open('other')
  await store.observe(session, page, vote(0))
  const active = await store.change(session, page, 0, enable, 'user')
  await store.change(other, page, 0, enable, 'user')
  await expect(store.observe(session, page, { ...vote(5), text: '随意填写的文字' })).rejects.toMatchObject({ code: 'invalid' })
  await Promise.all([1, 2, 3, 4, 4].map((n) => store.observe(session, page, vote(n))))
  const fresh = new AgentLearning(data)
  await fresh.observe(other, page, vote(1))
  expect(await fresh.read(other, page)).toEqual(active)
  await fresh.observe(other, page, vote(1, 'aspect-landscape'))
  await fresh.observe(other, page, vote(5))
  expect(await store.read(session, page)).toEqual(active)
  await fresh.observe(other, page, vote(6))
  const suggested = await store.read(session, page)
  const { id, text } = vote(1)
  expect(suggested.suggestions).toEqual([{ id, text, count: 5 }])
  expect(suggested.entries).toEqual([])
  const accept = { op: 'accept', id, scope: 'project' } as const
  await expect(store.change(session, page, suggested.revision, accept, 'agent')).rejects.toMatchObject({ code: 'forbidden' })
  const saved = await store.change(session, page, suggested.revision, accept, 'user')
  expect(saved.suggestions).toBeUndefined()
  expect(saved.entries).toMatchObject([{ kind: 'memory', text, scope: 'project', source: 'user', via: 'suggestion' }])
  await expect(store.change(session, page, suggested.revision, accept, 'user')).rejects.toMatchObject({ code: 'conflict' })
  const elsewhere = await fresh.read(other, page)
  expect(elsewhere.entries).toEqual([])
  expect(elsewhere.suggestions).toBeUndefined()
  expect(await new AgentLearning(data).read(session, page)).toEqual(saved)
})

it.each(['dismiss', 'accept'] as const)('keeps the personal decision to %s after a lost reply and a restart', async (op) => {
  const { data, session, open, store } = await setup()
  const { id, text } = vote(1)
  await store.change(session, page, 0, enable, 'user')
  for (let n = 0; n < 5; n++) await store.observe(session, page, vote(n))
  const suggested = await store.read(session, page)
  const decision = op === 'accept' ? ({ op, id, scope: 'personal' } as const) : { op, id }
  await store.change(session, page, suggested.revision, decision, 'user')
  const fresh = new AgentLearning(data)
  await expect(fresh.change(session, page, suggested.revision, decision, 'user')).rejects.toMatchObject({ code: 'conflict' })
  const other = await open('other')
  const off = await fresh.read(other, page)
  await fresh.change(other, page, off.revision, enable, 'user')
  for (let n = 5; n < 10; n++) await fresh.observe(other, page, vote(n))
  const result = await fresh.read(other, page)
  expect(result.suggestions).toBeUndefined()
  const accepted = expect.objectContaining({ text, scope: 'personal', via: 'suggestion' })
  expect(result.entries).toEqual(op === 'accept' ? [accepted] : [])
})

it('never replaces a lost key needed only by a different holder’s personal notebook', async () => {
  const { data, session, store } = await setup()
  const saved = await store.remember(session, page, memory.text)
  const key = join(data, 'agent-learning.key')
  await rename(key, key + '.backup')
  const fresh = new AgentLearning(data)
  await expect(fresh.read(session, page)).rejects.toMatchObject({ code: 'unavailable' })
  const other = { principal: { ...person, id: 'second' } }
  await expect(fresh.remember(session, other, '只用蓝色')).rejects.toMatchObject({ code: 'unavailable' })
  await expect(readFile(key)).rejects.toMatchObject({ code: 'ENOENT' })
  await rename(key + '.backup', key)
  expect(await fresh.read(session, page)).toEqual(saved)
})

it('keeps the old learning grant project-only until the person approves cross-project learning', async () => {
  const { session, file, store } = await setup()
  const local = await store.change(session, page, 0, save(memory), 'user')
  const path = await file()
  await machineVault(path).save({ [basename(path, '.bin')]: { state: JSON.stringify({ ...local, enabled: true }) } })
  const personal = await store.remember(session, page, '不要紫色调')
  expect(personal).toMatchObject({ enabled: true, projectOnly: true })
  expect(personal.entries).toHaveLength(2)
  const old = await store.start(session, page, 'old')
  expect(old.entries).toEqual(local.entries)
  const method = await store.change(session, page, old.revision, save(skill), 'agent')
  expect(method.entries).toMatchObject([memory, skill])
  for (let n = 1; n <= 5; n++) await store.observe(session, page, vote(n))
  const renewed = await store.change(session, page, method.revision, enable, 'user')
  expect(renewed.projectOnly).toBeUndefined()
  expect(renewed.suggestions).toBeUndefined()
  expect((await store.start(session, page, 'new')).entries).toMatchObject([memory, skill, { text: '不要紫色调', via: 'chat' }])
})

it('finishes a successful observation during close without invalidating model context for a suggestion or a dismissal', async () => {
  const { session, store, open, data } = await setup()
  const active = await store.change(session, page, 0, enable, 'user')
  for (let n = 1; n <= 4; n++) await store.observe(session, page, vote(n))
  const last = store.observe(session, page, vote(5))
  await Promise.all([session.close(true), last])
  const reopened = await open()
  const fresh = new AgentLearning(data)
  const candidate = await fresh.read(reopened, page)
  expect(candidate.suggestions).toEqual([{ id: vote(1).id, text: vote(1).text, count: 5 }])
  expect(candidate.revision).toBeGreaterThan(active.revision)
  const turn = await fresh.start(reopened, page, 'before')
  expect(turn.suggestions).toBeUndefined()
  expect(turn.contextRevision ?? turn.revision).toBe(active.revision)
  const dismissed = await fresh.change(reopened, page, candidate.revision, { op: 'dismiss', id: vote(1).id }, 'user')
  expect(dismissed.revision).toBeGreaterThan(candidate.revision)
  expect(dismissed.contextRevision ?? dismissed.revision).toBe(active.revision)
})

it.each(['project', 'personal'])('reports a committed scope change even if cleaning the %s record fails', async (fail) => {
  const { session, store, open, data } = await setup()
  const local = await store.change(session, page, 0, save(memory), 'user')
  const id = local.entries[0]!.id
  const change = save({ ...memory, scope: 'personal' }, id)
  disk.personal = join(data, 'agent-learning')
  disk.fail = fail
  onTestFinished(() => {
    disk.personal = ''
    disk.committed = false
    disk.fail = ''
  })
  const moved = await store.change(session, page, local.revision, change, 'user')
  expect(moved.warning).toContain('已保存')
  expect(moved.entries).toMatchObject([{ ...memory, scope: 'personal', id }])
  expect((await store.read(await open('elsewhere'), page)).entries).toEqual(moved.entries)
  disk.fail = ''
  const recovered = await new AgentLearning(data).read(session, page)
  expect(recovered.warning).toBeUndefined()
  expect(recovered.entries).toEqual(moved.entries)
  expect(recovered.revision).toBe(moved.revision)
  await expect(store.change(session, page, local.revision, change, 'user')).rejects.toMatchObject({ code: 'conflict' })
})

it('retains the source of an approved suggestion through a scope-only move, without changing another project’s context on approval', async () => {
  const { session, store, open } = await setup()
  const other = await open('elsewhere')
  await store.change(session, page, 0, enable, 'user')
  const active = await store.change(other, page, 0, enable, 'user')
  for (let n = 1; n <= 5; n++) await store.observe(session, page, vote(n))
  const { revision } = await store.read(session, page)
  const approved = await store.change(session, page, revision, { op: 'accept', id: vote(1).id, scope: 'project' }, 'user')
  const unchanged = await store.start(other, page, 'still-local')
  expect(unchanged.contextRevision ?? unchanged.revision).toBe(active.revision)
  const id = approved.entries[0]!.id
  const move = save({ kind: 'memory', text: vote(1).text, scope: 'personal' }, id)
  const across = await store.change(session, page, approved.revision, move, 'user')
  expect(across.entries).toMatchObject([{ id, via: 'suggestion', scope: 'personal' }])
  const current = await store.start(other, page, 'now-personal')
  expect(current.contextRevision ?? current.revision).toBeGreaterThan(active.revision)
  expect(current.entries).toEqual(across.entries)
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
