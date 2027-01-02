import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type * as os from 'node:os'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import { beforeEach, expect, it, vi } from 'vitest'
import { replying } from './fixtures/decided'
import { createKernel, type Kernel } from './kernel'
import { BUILTIN } from './shared/agentMode'
import type { Principal } from './shared/auth'
import type { AgentQuestion } from './shared/question'
import type { TalkNews, TalkTurn } from './shared/talk'

const host = vi.hoisted(() => ({ name: 'first' }))
vi.mock('node:os', async (original) => ({ ...(await original<typeof os>()), hostname: () => host.name }))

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

async function start(responses: FauxResponseStep[] = [], models = fauxAgentModels(responses)) {
  const kernel = await createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    version: '1.0',
    agentModels: () => models,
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

it('keeps what the last question pointed at, to ask it again after a restart, but none with a key in it', async () => {
  const ask = (kernel: Kernel, text: string) => {
    const passage = { episodeId: 'episode-1', start: 0, end: text.length, text }
    const pointed = { page: 'script', passage, chips: ['剧本 4 字'] }
    return kernel.dispatch('agentPrompt', ['改短', null, null, pointed], {}).then(() => pointed)
  }
  const first = await start([fauxAssistantMessage('好'), fauxAssistantMessage('好')])
  await ask(first.kernel, '海面起雾')
  await ended(first.kernel, first.documentId, 1)
  const pointed = await ask(first.kernel, '灯塔亮起')
  await ended(first.kernel, first.documentId, 2)
  await first.kernel.close()
  const { kernel, documentId } = await start([fauxAssistantMessage('好'), fauxAssistantMessage('好')])
  expect((await read(kernel, documentId)).map((turn) => turn.pointed)).toEqual([undefined, pointed])
  await ask(kernel, `sk-ant-api03-${'a'.repeat(40)}`)
  expect((await ended(kernel, documentId, 3)).map((turn) => turn.pointed)).toEqual([undefined, undefined, undefined])
  const last = await ask(kernel, '风停了')
  await ended(kernel, documentId, 4)
  await kernel.close()
  // Asked before anything read the conversation, as the page is open again at once.
  const again = await start([fauxAssistantMessage('好')])
  await say(again.kernel, '再短些')
  expect((await ended(again.kernel, again.documentId, 5)).map((turn) => turn.pointed)).not.toContainEqual(last)
})

/** A reply that keeps the last message its request held, as a turn that is new to the model brings it. */
const hears =
  (into: string[], reply = '好'): FauxResponseStep =>
  ({ messages }) => {
    into.push(JSON.stringify(messages.at(-1)))
    return fauxAssistantMessage(reply)
  }

it('tells the model what was said before a restart once, and never what there was no room for', async () => {
  const first = await start([fauxAssistantMessage('最早说的。'), fauxAssistantMessage(`开头${'长'.repeat(7_000)}结尾`)])
  for (const [i, text] of ['一', '二'].entries()) {
    await say(first.kernel, text)
    await ended(first.kernel, first.documentId, i + 1)
  }
  await first.kernel.close()

  const heard: string[] = []
  const { kernel, documentId } = await start([hears(heard), hears(heard)])
  for (const [i, text] of ['三', '四'].entries()) {
    await say(kernel, text)
    await ended(kernel, documentId, i + 3)
  }
  expect(heard.map((words) => [words.includes('结尾'), words.includes('最早说的。')])).toEqual([
    [true, false],
    [false, false],
  ])
})

it('tells the model of a turn still running on another device again once that is over, and then no more', async () => {
  const [laptop, tablet] = [editor('laptop'), editor('tablet')]
  const heard: string[] = []
  const [asked, reply] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const slow: FauxResponseStep = async () => {
    asked.resolve()
    await reply.promise
    return fauxAssistantMessage('灯塔画好了。')
  }
  const { kernel, documentId } = await start([slow, hears(heard), hears(heard), hears(heard)])
  await say(kernel, '画灯塔', { client: 'l', principal: laptop })
  await asked.promise
  const ask = async (text: string, turns: number) => {
    await say(kernel, text, { client: 't', principal: tablet })
    await ended(kernel, documentId, turns, tablet)
  }
  await ask('一', 1)
  reply.resolve()
  await ended(kernel, documentId, 2, tablet)
  await ask('二', 3)
  await ask('三', 4)
  expect(heard.map((words) => [words.includes('画灯塔'), words.includes('灯塔画好了。')])).toEqual([
    [true, false],
    [true, true],
    [false, false],
  ])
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
  await kernel.agentPrompt(`我的密钥是 ${key}，灯塔要红色`, undefined, undefined, { page: 'canvas', chips: [`图 ${key}`] })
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

it('keeps one copy of a message the person adds to while it is being said', async () => {
  const models = fauxAgentModels([
    fauxAssistantMessage('我先画一座灯塔，再画海面和天空。'.repeat(3)),
    fauxAssistantMessage('好，改成黄昏。'),
  ])
  const stream = models.stream.bind(models)
  const added = Promise.withResolvers<void>()
  models.stream = async (...of) => {
    const events = await stream(...of)
    const all = events[Symbol.asyncIterator].bind(events)
    events[Symbol.asyncIterator] = async function* () {
      for await (const event of { [Symbol.asyncIterator]: all }) {
        yield event
        if (event.type === 'text_delta') await added.promise
      }
    }
    return events
  }
  const { kernel, documentId } = await start([], models)
  const begun = Promise.withResolvers<void>()
  kernel.on('talk', (news: TalkNews) => news.turn?.parts.some(({ is }) => is === 'said') && begun.resolve())
  await say(kernel, '画海边')
  await begun.promise
  await say(kernel, '要黄昏')
  added.resolve()
  const [turn] = await ended(kernel, documentId, 1)
  expect(turn!.parts).toEqual([
    { is: 'asked', text: '画海边' },
    { is: 'asked', text: '要黄昏' },
    { is: 'said', text: '我先画一座灯塔，再画海面和天空。'.repeat(3) },
    { is: 'said', text: '好，改成黄昏。' },
  ])
})

const asks = () => [
  fauxAssistantMessage(fauxToolCall('create_pictures', { pictures: [{ prompt: '雾中的港口' }] }), { stopReason: 'toolUse' }),
  fauxAssistantMessage('等你回答。'),
]

it('takes back the questions of all the devices whose conversation is cleared', async () => {
  const { kernel, documentId } = await start(asks())
  const [laptop, tablet] = [editor('laptop'), editor('tablet')]
  await kernel.dispatch('setAgentMode', [{ agent: BUILTIN, mode: 'review', here: false }], { principal: tablet })
  const waiting: number[] = []
  kernel.on('questions', (all) => waiting.push(all.length))
  await say(kernel, '画港口', { client: 't', principal: tablet })
  await ended(kernel, documentId, 1, tablet)
  expect(waiting.at(-1)).toBe(1)
  await kernel.dispatch('agentNew', [], { client: 'l', principal: laptop })
  await expect.poll(() => waiting.at(-1)).toBe(0)
})

it('goes on in the window that answers, as the one that asked may be gone', async () => {
  const { kernel, documentId } = await start([...asks(), fauxAssistantMessage('画好了。')])
  await kernel.setAgentMode({ agent: BUILTIN, mode: 'review', here: false })
  const asked = Promise.withResolvers<AgentQuestion>()
  kernel.on('questions', ([question]) => question && asked.resolve(question))
  await say(kernel, '画港口', { client: 'before-reload' })
  const { id, lines } = await asked.promise
  await ended(kernel, documentId, 1)
  await kernel.dispatch('answerQuestion', [id, replying(lines, true)], { client: 'after-reload' })
  await ended(kernel, documentId, 2)
  expect((await kernel.agentState()).receipts.map(({ client }) => client)).toEqual(['after-reload', 'before-reload'])
})

it('says of a question that waited when PiCreation closed that it lapsed, also after the next restart', async () => {
  const first = await start(asks())
  await first.kernel.setAgentMode({ agent: BUILTIN, mode: 'review', here: false })
  await say(first.kernel, '画港口')
  expect((await ended(first.kernel, first.documentId, 1))[0]).not.toHaveProperty('lapsed')
  await first.kernel.close()
  const second = await start([fauxAssistantMessage('好')])
  expect(await read(second.kernel, second.documentId)).toMatchObject([{ lapsed: true }])
  await say(second.kernel, '不用画了')
  await ended(second.kernel, second.documentId, 2)
  await second.kernel.close()
  const { kernel, documentId } = await start()
  expect((await read(kernel, documentId)).map(({ lapsed }) => lapsed)).toEqual([true, undefined])
})

const talkFile = async () => {
  const entries = await readdir(join(root, 'data', 'project-private'), { recursive: true, withFileTypes: true })
  const file = entries.find(({ parentPath, name }) => parentPath.endsWith('agent-talk') && name.endsWith('.bin'))!
  return join(file.parentPath, file.name)
}

it('confirms a revoked memory even when the conversation cannot be rewritten, and excludes it after a restart', async () => {
  const first = await start([fauxAssistantMessage('字幕用暖白色。')])
  const enabled = await first.kernel.agentLearn(first.documentId, 0, { op: 'enable', enabled: true })
  const note = await first.kernel.agentLearn(first.documentId, enabled.revision, {
    op: 'save',
    item: { kind: 'memory', text: '字幕用暖白色' },
  })
  await say(first.kernel, '片尾怎么做？')
  await ended(first.kernel, first.documentId, 1)
  await first.kernel.close()

  const second = await start()
  await read(second.kernel, second.documentId)
  const file = await talkFile()
  await rename(file, `${file}.original`)
  await mkdir(file)
  const state = await second.kernel.agentLearn(second.documentId, note.revision, { op: 'forget', id: note.entries[0]!.id })
  expect(state.entries).toEqual([])
  expect(state.warning).toContain('记忆已更新')
  await second.kernel.close()

  await rm(file, { recursive: true })
  await rename(`${file}.original`, file)
  let heard = ''
  const last = await start([
    ({ messages }) => {
      heard = JSON.stringify(messages)
      return fauxAssistantMessage('好。')
    },
  ])
  await say(last.kernel, '再说一次')
  await ended(last.kernel, last.documentId, 2)
  expect(heard).toContain('再说一次')
  expect(heard).not.toContain('暖白色')
})

it('sets a damaged conversation aside, says so, and keeps what is said from then on', async () => {
  const first = await start([fauxAssistantMessage('好')])
  await say(first.kernel, '一')
  await ended(first.kernel, first.documentId, 1)
  await first.kernel.close()
  const file = await talkFile()
  await writeFile(file, 'damaged')
  const second = await start([fauxAssistantMessage('好')])
  await expect(read(second.kernel, second.documentId)).rejects.toThrow('已损坏')
  await say(second.kernel, '二')
  await ended(second.kernel, second.documentId, 1)
  await second.kernel.close()
  const { kernel, documentId } = await start()
  expect(await read(kernel, documentId)).toMatchObject([{ parts: [{ text: '二' }, { text: '好' }] }])
  expect(await readFile(`${file}.damaged`, 'utf8')).toBe('damaged')
})

it('opens a conversation under another host name, as in a new container', async () => {
  const first = await start([fauxAssistantMessage('好')])
  await say(first.kernel, '一')
  const before = await ended(first.kernel, first.documentId, 1)
  await first.kernel.close()
  host.name = 'second'
  const { kernel, documentId } = await start()
  expect(await read(kernel, documentId)).toEqual(before)
})

it('tells the model how a last reply too long to repeat began and ended', async () => {
  const first = await start([fauxAssistantMessage(`开头${'长'.repeat(7_000)}结尾`)])
  await say(first.kernel, '写一段')
  await ended(first.kernel, first.documentId, 1)
  await first.kernel.close()
  let heard = ''
  const { kernel, documentId } = await start([
    ({ messages }) => {
      heard = JSON.stringify(messages)
      return fauxAssistantMessage('好')
    },
  ])
  await say(kernel, '接着写')
  await ended(kernel, documentId, 2)
  expect(heard).toMatch(/you: 开头长+…长+结尾/)
})

it.each([
  ['its own words before the call', '港口还缺一张，我先加上。', '港口还缺一张，我先加上。'],
  ['nothing where it said none', '', undefined],
])('a question of 小派 is explained with %s, never with the words of the person', async (_, text, task) => {
  const call = fauxToolCall('create_pictures', { pictures: [{ prompt: '雾中的港口' }] })
  const { kernel } = await start([
    fauxAssistantMessage([...(text ? [{ type: 'text' as const, text }] : []), call], { stopReason: 'toolUse' }),
    fauxAssistantMessage('等你回答。'),
  ])
  await kernel.setAgentMode({ agent: BUILTIN, mode: 'review', here: false })
  const asked = Promise.withResolvers<AgentQuestion>()
  kernel.on('questions', ([question]) => question && asked.resolve(question))
  await say(kernel, '画港口')
  expect((await asked.promise).task).toBe(task)
})

it.each([false, true])('persists the question and its visibility before the model call (private notes: %s)', async (privateNotes) => {
  const [laptop, tablet] = [editor('laptop'), editor('tablet')]
  const kept: Buffer[] = []
  const { kernel, documentId } = await start([
    async () => {
      kept.push(await readFile(await talkFile()))
      return fauxAssistantMessage('好')
    },
  ])
  if (privateNotes) await kernel.dispatch('agentLearn', [documentId, 0, { op: 'enable', enabled: true }], { principal: laptop })
  await say(kernel, '画港口', { client: 'l', principal: laptop })
  await ended(kernel, documentId, 1, laptop)
  expect(kept).toHaveLength(1)
  await kernel.close()

  // Reopen exactly what a crash during the request would leave, without the normal end-of-turn write.
  await writeFile(await talkFile(), kept[0]!)
  const next = await start()
  const own = await read(next.kernel, next.documentId, laptop)
  expect(own).toMatchObject([{ parts: [{ is: 'asked', text: '画港口' }], ended: { outcome: 'aborted' } }])
  const other = await read(next.kernel, next.documentId, tablet)
  const hidden = [expect.objectContaining({ parts: [], hidden: true })]
  expect(other).toEqual(privateNotes ? hidden : own)
})
