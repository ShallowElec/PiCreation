import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import { beforeEach, expect, it } from 'vitest'
import { createKernel, type Kernel } from './kernel'
import type { Principal } from './shared/auth'
import type { TalkNews, TalkTurn } from './shared/talk'

let root: string
let kernels: Kernel[]
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-talk-'))
  kernels = []
  return async () => {
    await Promise.all(kernels.map((kernel) => kernel.close()))
    await rm(root, { recursive: true, force: true })
  }
})

async function start(responses: FauxResponseStep[] = []) {
  const kernel = await createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    version: '1.0',
    agentModels: () => fauxAgentModels(responses),
  })
  kernels.push(kernel)
  const { documentId, project } = await kernel.session()
  return { kernel, documentId, project }
}

const editor = (id: string, account = 'team'): Principal => ({
  ...{ id, account, kind: 'person', name: '导演', createdAt: 0, expiresAt: null },
  scopes: ['view', 'edit', 'own', 'run'],
})
const read = async (kernel: Kernel, documentId: string, principal?: Principal) =>
  (await kernel.dispatch('agentTalk', [documentId], principal ? { principal } : {})) as TalkTurn[]
const say = (kernel: Kernel, text: string, caller: { client?: string; principal?: Principal } = {}) =>
  kernel.dispatch('agentPrompt', [text, null, null], caller)
const ended = async (kernel: Kernel, documentId: string, turns: number, principal?: Principal) => {
  await expect.poll(async () => (await read(kernel, documentId, principal)).filter((t) => t.ended).length).toBe(turns)
  return read(kernel, documentId, principal)
}
const look = (text: string) => fauxAssistantMessage([{ type: 'text', text }, fauxToolCall('canvas_view', {})])

it('keeps every sentence as it was said, with the steps between them', async () => {
  const { kernel, documentId } = await start([look('我先看看画布。'), fauxAssistantMessage('画布是空的，先说说想画什么？')])
  await say(kernel, '接下来做什么')
  const [turn] = await ended(kernel, documentId, 1)
  expect(turn!.parts).toEqual([
    { is: 'asked', text: '接下来做什么' },
    { is: 'said', text: '我先看看画布。' },
    { is: 'did', title: '看画布' },
    { is: 'said', text: '画布是空的，先说说想画什么？' },
  ])
})

it('shows the words while they are being said', async () => {
  const { kernel, documentId } = await start([fauxAssistantMessage('一二三四五六七八九十'.repeat(20))])
  const lengths: number[] = []
  kernel.on('talk', (news: TalkNews) => {
    const last = news.turn?.parts.at(-1)
    if (last?.is === 'said') lengths.push(last.text.length)
  })
  await say(kernel, '数数')
  await ended(kernel, documentId, 1)
  expect(lengths.at(-1)).toBe(200)
})

it('goes on after a restart, and the model is told what was said before', async () => {
  const first = await start([fauxAssistantMessage('主角叫阿澈。')])
  await say(first.kernel, '主角叫什么好')
  const before = await ended(first.kernel, first.documentId, 1)
  await first.kernel.close()

  const heard: string[] = []
  const { kernel, documentId } = await start([
    ({ messages }) => {
      heard.push(JSON.stringify(messages))
      return fauxAssistantMessage('好')
    },
  ])
  expect(await read(kernel, documentId)).toEqual(before)
  await say(kernel, '换一个')
  await ended(kernel, documentId, 2)
  expect(heard[0]).toContain('主角叫阿澈。')
})

it('is one conversation from every page of a person', async () => {
  const seen: number[] = []
  const answer: FauxResponseStep = ({ messages }) => {
    seen.push(messages.filter((m) => m.role === 'user').length)
    return fauxAssistantMessage('好')
  }
  const { kernel, documentId } = await start([answer, answer])
  await say(kernel, '一', { client: 'canvas' })
  await ended(kernel, documentId, 1)
  await say(kernel, '二', { client: 'after-reload' })
  await ended(kernel, documentId, 2)
  expect(seen).toEqual([1, 2])
})

it('shows each member only their own, and an agent none', async () => {
  const { kernel, documentId } = await start([fauxAssistantMessage('给甲的话')])
  const [a, b] = [editor('a', 'a'), editor('b', 'b')]
  const news: TalkNews[] = []
  kernel.on('talk', (one) => news.push(one))
  await say(kernel, '甲的事', { client: 'a', principal: a })
  await ended(kernel, documentId, 1, a)
  expect(await read(kernel, documentId, b)).toEqual([])
  expect(new Set(news.map(({ account }) => account))).toEqual(new Set(['a']))
  await expect(read(kernel, documentId, { ...a, kind: 'agent' })).rejects.toMatchObject({ code: 'forbidden' })
})

it('keeps a turn that may read private memories on the device that asked', async () => {
  const { kernel, documentId } = await start([fauxAssistantMessage('按你喜欢的蓝调来。')])
  const [laptop, tablet] = [editor('laptop'), editor('tablet')]
  await kernel.dispatch('agentLearn', [documentId, 0, { op: 'enable', enabled: true }], { principal: laptop })
  await say(kernel, '配色', { client: 'l', principal: laptop })
  expect(await ended(kernel, documentId, 1, laptop)).toMatchObject([{ parts: [{ text: '配色' }, { text: '按你喜欢的蓝调来。' }] }])
  expect(await read(kernel, documentId, tablet)).toMatchObject([{ parts: [], hidden: true }])
})

it('neither writes a key down nor leaves the words readable on disk', async () => {
  const { kernel, documentId, project } = await start([fauxAssistantMessage('记住了')])
  const key = 'sk-proj-1234567890abcdef'
  await say(kernel, `我的密钥是 ${key}，灯塔要红色`)
  expect(JSON.stringify(await ended(kernel, documentId, 1))).not.toContain(key)
  await kernel.close()
  const folders = [join(root, 'data'), project.dir]
  const entries = (await Promise.all(folders.map((folder) => readdir(folder, { recursive: true, withFileTypes: true })))).flat()
  const files = entries.filter((entry) => entry.isFile() && entry.name !== 'activity.jsonl')
  const words = await Promise.all(files.map(({ parentPath, name }) => readFile(join(parentPath, name), 'utf8')))
  expect(files.filter((_, i) => words[i]!.includes('灯塔要红色'))).toEqual([])
})

it('clears for good', async () => {
  const first = await start([fauxAssistantMessage('好')])
  await say(first.kernel, '一')
  await ended(first.kernel, first.documentId, 1)
  await first.kernel.agentNew()
  expect(await read(first.kernel, first.documentId)).toEqual([])
  await first.kernel.close()
  const { kernel, documentId } = await start()
  expect(await read(kernel, documentId)).toEqual([])
})

it('keeps the newest of a very long turn and what was asked, and says that the rest is gone', async () => {
  const long = '长'.repeat(25_000)
  const { kernel, documentId } = await start([look(`一${long}`), look(`二${long}`), fauxAssistantMessage(`三${long}`)])
  await say(kernel, '讲个长故事')
  const [turn] = await ended(kernel, documentId, 1)
  const said = turn!.parts.flatMap((part) => (part.is === 'said' ? [part.text[0]] : []))
  expect({ said, first: turn!.parts[0], trimmed: turn!.trimmed }).toEqual({
    said: ['二', '三'],
    first: { is: 'asked', text: '讲个长故事' },
    trimmed: true,
  })
})
