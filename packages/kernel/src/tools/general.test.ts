import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { replying } from '../fixtures/decided'
import { dispatching, unused } from '../fixtures/dispatching'
import { agent } from '../mcp/testing'
import { ROLES, type Principal } from '../shared/auth'
import type { AgentMode } from '../shared/agentMode'
import type { Session } from '../session'
import { registerGeneral, type ActionAnswer, type Invoke } from './general'

let dir: string
let session: Session
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-general-'))
})
afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

async function setup(principal: Principal = agent([...ROLES.owner]), invoke: Invoke = unused) {
  const fixture = await dispatching(dir)
  session = fixture.session
  registerGeneral(fixture.registry, invoke)
  const caller = { actor: 'external:a1' as const, name: 'Codex', signal: new AbortController().signal, turn: 'task-one', progress: unused }
  const call = (lines: object[], options: object = {}, mode: AgentMode = 'auto') =>
    fixture.dispatcher.call('do_actions', { lines, ...options }, caller, {
      audience: 'mcp',
      tier: 'run',
      admin: principal.scopes.includes('admin'),
      principal,
      mode,
    })
  return { ...fixture, call }
}

const note = (name: string) => ({ id: 'node.create', args: { type: 'note', position: { x: 10, y: 20 }, params: { name } } })
const names = () => Object.values(session.bus.document.nodes).map((node) => node.params.name)
const rename = (id: unknown, name: string) => ({ id: 'node.setParams', args: { id, params: { name } } })

it('uses the first command’s result in a later command and undoes twelve renames in one step', async () => {
  const { call } = await setup()
  const original = names()
  const lines = Array.from({ length: 12 }, (_, i) => [
    { ...note('底稿'), as: `card${i}` },
    rename({ $: `card${i}.id` }, `镜头 ${i + 1}`),
  ]).flat()
  const result = await call(lines)
  expect(result.isError, result.text).toBeUndefined()
  expect(names()).toEqual([...original, ...Array.from({ length: 12 }, (_, i) => `镜头 ${i + 1}`)])
  expect(session.bus.undoTurn('task-one', { actor: 'user' }).ok).toBe(true)
  expect(names()).toEqual(original)
})

it.each([false, true])('stops at a failed line and rolls back only this batch when all is %s', async (all) => {
  const { call } = await setup()
  await call([note('先前的工作')])
  const before = names()
  const result = await call([note('第一项'), { id: 'execute', args: [] }, note('跳过')], all ? { all } : {})
  expect(result.isError).toBe(true)
  expect((JSON.parse(result.text) as ActionAnswer[]).map(({ status }) => status)).toEqual([all ? 'undone' : 'done', 'failed', 'skipped'])
  expect(names()).toEqual(all ? before : [...before, '第一项'])
})

it('previews changes, risks and decisions without writing or opening a question', async () => {
  const { call } = await setup()
  const rev = session.bus.rev
  const result = await call([note('新便签'), { id: 'savePreferences', args: [{ budget: null }] }], { check: true })
  expect(JSON.parse(result.text)).toMatchObject([
    { status: 'check', result: { asks: false, changes: expect.any(Array) } },
    { status: 'check', result: { asks: true, risks: ['rights'] } },
  ])
  expect([session.bus.rev, session.questions!.pending()]).toEqual([rev, []])
})

it('previews a reference against the earlier draft without adding its temporary card to the project', async () => {
  const { call } = await setup()
  const before = session.bus.document
  const dry = await call([{ ...note('草稿'), as: 'one' }, rename({ $: 'one.id' }, '终稿')], { check: true }, 'review')
  expect(JSON.parse(dry.text)).toMatchObject([
    { status: 'check', result: { asks: true } },
    { status: 'check', result: { asks: true, changes: expect.any(Array) } },
  ])
  expect(dry.text).toContain('终稿')
  expect(session.bus.document).toBe(before)
  expect(session.questions!.pending()).toEqual([])
})

it('asks once for independent risky lines while applying what does not wait', async () => {
  const { call } = await setup()
  const result = await call([
    { id: 'savePreferences', args: [{ budget: null }] },
    note('继续'),
    { id: 'saveCredential', args: ['example.platform', 'token', 'dummy-value'] },
  ])
  expect((JSON.parse(result.text) as ActionAnswer[]).map(({ status }) => status)).toEqual(['waiting', 'done', 'waiting'])
  expect(names()).toContain('继续')
  expect(session.questions!.pending().map((q) => q.lines.map((l) => l.title))).toEqual([['更改偏好设置', '给 example.platform 存一个密钥']])
})

it('executes only the lines the person approved and never lets the tool answer its own question', async () => {
  const { call } = await setup()
  const lines = [note('要'), note('不要')]
  await call(lines, {}, 'review')
  const [question] = session.questions!.pending()
  expect(question!.lines).toHaveLength(2)
  const yes = replying(question!.lines, true)
  expect((await call([{ id: 'answerQuestion', args: [question!.id, yes] }], {}, 'bypass')).isError).toBe(true)
  const selected = replying(question!.lines, ({ id }) => id === question!.lines[0]!.id)
  await session.questions!.answer(question!.id, selected, { account: 'owner', admin: true })
  await call(lines, {}, 'review')
  expect(names().slice(2)).toEqual(['要'])
})

it('does not expose an offered credential in the question, the tool result, activity or any persisted record', async () => {
  const { call } = await setup()
  const key = 'dummy-private-value-for-this-test'
  const lines = [{ id: 'saveCredential', args: ['example.platform', 'key', key] }]
  const result = await call(lines)
  const [question] = session.questions!.pending()
  expect(question!.lines[0]?.title).toContain('存一个密钥')
  expect(JSON.stringify({ result, question, preview: await call(lines, { check: true }) })).not.toContain(key)
  await session.activity!.saved()
  const files = await readdir(dir, { recursive: true, withFileTypes: true })
  for (const entry of files.filter((one) => one.isFile()))
    expect(await readFile(join(entry.parentPath, entry.name), 'utf8')).not.toContain(key)
})

it.each(['review', 'auto', 'bypass'] as const)('denies an out-of-reach action even in %s, before asking anyone', async (mode) => {
  const { call } = await setup(agent(['view', 'edit']))
  const result = await call([{ id: 'savePreferences', args: [{ wheel: 'pan' }] }], {}, mode)
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining('全部 (own)') })
  expect(session.questions!.pending()).toEqual([])
})

it('uses the new global mode for later lines even when the token used to bypass review', async () => {
  const { live, dispatcher } = await setup()
  const caller = {
    actor: 'external:a1' as const,
    signal: new AbortController().signal,
    progress: unused,
    turn: 'task',
    standing: { is: 'bypass' as const },
  }
  const off = session.bus.subscribe(() => live.modeSet('external:a1', { is: 'review' }))
  const result = await dispatcher
    .call('do_actions', { lines: [note('先做'), note('再问')] }, caller, {
      audience: 'mcp',
      tier: 'run',
      admin: true,
      principal: agent([...ROLES.owner]),
      mode: 'bypass',
    })
    .finally(off)
  expect(JSON.parse(result.text)).toMatchObject([{ status: 'done' }, { status: 'waiting' }])
  expect(names().slice(2)).toEqual(['先做'])
})

it('keeps two identical lines separate in a question, including after a retry', async () => {
  const { call } = await setup()
  const lines = ['left', 'right'].map((as) => ({ ...note('副本'), as }))
  await call(lines, {}, 'review')
  await call(lines, {}, 'review')
  const [question] = session.questions!.pending()
  expect(question!.lines.map(({ nth }) => nth)).toEqual([1, 2])
  await session.questions!.answer(question!.id, replying(question!.lines, true), { account: 'owner', admin: true })
  await call(lines, {}, 'review')
  expect(names().slice(2)).toEqual(['副本', '副本'])
  expect(session.questions!.pending()).toEqual([])
})

it('asks an administrator before changing a machine preference and keeps notifications separate from JSON', async () => {
  const { call, dispatcher } = await setup()
  await call([{ id: 'savePreferences', args: [{ pluginsNoticed: true }] }])
  const [q] = session.questions!.pending()
  expect(q?.scope).toBe('admin')
  const reply = replying(q!.lines, false)
  await expect(session.questions!.answer(q!.id, reply, { account: 'owner', admin: false })).rejects.toMatchObject({ code: 'refused' })
  await session.questions!.answer(q!.id, reply, { account: 'owner', admin: true })
  const answer = await dispatcher.call(
    'find_action',
    { ids: ['savePreferences'] },
    {
      actor: 'external:a1',
      signal: new AbortController().signal,
      progress: unused,
    },
    { audience: 'mcp', tier: 'read' },
  )
  expect(JSON.parse(answer.text)).toMatchObject({ total: 1 })
  expect(answer.news).toContain('said no')
})

it.each([{ planned: [] }, { grant: 'page-grant' }])('does not accept page budget credentials in a run (%j)', async (options) => {
  const { call, a, started } = await setup()
  const result = await call([{ id: 'run', args: [[a], options], once: 'one' }], {}, 'bypass')
  expect(result).toMatchObject({ isError: true, text: expect.stringContaining('Page grants') })
  expect(started).toEqual([])
})

it('does not count previews as settings that were applied', async () => {
  const { call } = await setup()
  await call([{ id: 'savePreferences', args: [{ wheel: 'pan' }] }], { check: true })
  const entries = session.activity!.list(10).entries.filter(({ tool }) => tool === 'do_actions')
  expect(entries.map(({ title, effect, outside }) => [title, effect, outside])).toEqual([['预览操作', 'read', undefined]])
})

it('previews which plugin setting will change without showing a credential', async () => {
  const { call } = await setup()
  const lines = [
    ['theme', 'indigo'],
    ['apiKey', 'short-440'],
  ].map(([key, value]) => ({
    id: 'savePluginSetting',
    args: ['palette', key, value],
  }))
  const result = await call(lines, { check: true })
  expect(result.text).toContain('palette')
  expect(result.text).toContain('indigo')
  expect(result.text).not.toContain('short-440')
})

it('stops at a new price for a mask and takes back the earlier edit', async () => {
  const { call } = await setup(undefined, async () => ({ why: 'dearer', price: { amount: 3, currency: 'USD' } }))
  const before = names()
  const result = await call(
    [note('草稿'), { id: 'selectObject', args: ['picture', []], once: 'mask' }, note('下一张')],
    { all: true },
    'bypass',
  )
  expect(JSON.parse(result.text)).toMatchObject([
    { status: 'undone' },
    { status: 'failed', reason: expect.stringContaining('USD') },
    { status: 'skipped' },
  ])
  expect(names()).toEqual(before)
})

it('leaves a page hint to the person rather than claiming that a credential was saved', async () => {
  const { call } = await setup(undefined, async () => ({ status: 'hint', message: 'Finish this on your page.' }))
  const result = await call([{ id: 'saveCredential', args: ['demo', 'key', 'short-440'] }], {}, 'bypass')
  expect(JSON.parse(result.text)).toMatchObject([{ status: 'waiting', result: { status: 'hint' } }])
  expect(session.activity!.newest(10).find((e) => e.title.includes('存一个密钥'))?.outcome).toBe('unanswered')
})

it('does not interrupt the person before sending a local project to the trash', async () => {
  const { call } = await setup()
  const result = await call([{ id: 'trashProject', args: [dir] }], { check: true })
  expect(JSON.parse(result.text)).toMatchObject([{ status: 'check', result: { asks: false } }])
})

it('never starts a paid line twice when the first answer was lost or two retries arrive together', async () => {
  const { call, a, started } = await setup()
  const lines = [{ id: 'run', args: [[a]], once: 'generate-1' }]
  await call(lines)
  const [question] = session.questions!.pending()
  expect(started).toEqual([])
  await session.questions!.answer(question!.id, replying(question!.lines, true), { account: 'owner', admin: true })
  await Promise.all([call(lines), call(lines)])
  await call(lines)
  expect(started.map(({ nodes }) => nodes)).toEqual([[a]])
  expect(session.questions!.pending()).toEqual([])
})
