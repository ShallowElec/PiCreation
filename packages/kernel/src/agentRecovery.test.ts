import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AgentRecoveryStore } from './agentRecovery'
import { createKernel } from './kernel'
import { privateProjectFolder } from './projectFiles'
import { machineVault } from './secrets'
import { activeCut, readFilm } from './shared/film'

const use = (name: string, args: NonNullable<Parameters<typeof fauxToolCall>[1]>) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })
const caption =
  (text: string, at: number): FauxResponseStep =>
  ({ messages }) => {
    const m = messages.at(-1)
    if (m?.role !== 'toolResult' || m.content[0]?.type !== 'text') throw new Error('Expected the current cut')
    const { documentId, rev, episodeId, cutId } = JSON.parse(m.content[0].text) as {
      documentId: string
      rev: number
      episodeId: string
      cutId: string
    }
    return use('edit_timeline', { documentId, rev, episodeId, cutId, operations: [{ type: 'subtitle', at, frames: 24, text }] })
  }

it.each([false, true])(
  'continues a saved edit once across two restarts with the latest instructions (archive failed: %s)',
  async (failed) => {
    const root = await mkdtemp(join(tmpdir(), 'picreation-continue-'))
    const waiting = Promise.withResolvers<void>()
    const pending: FauxResponseStep = (_context, options) => {
      waiting.resolve()
      return new Promise((resolve) =>
        options!.signal!.addEventListener('abort', () => resolve(fauxAssistantMessage('', { stopReason: 'aborted' })), { once: true }),
      )
    }
    const first = [use('read_cut', {}), caption('海面', 0), pending]
    let resumed = ''
    const rest: FauxResponseStep[] = [
      ({ messages }) => {
        resumed = JSON.stringify(messages)
        return use('read_cut', {})
      },
      caption('海面', 0),
      use('read_cut', {}),
      caption('塔灯', 24),
      fauxAssistantMessage('写好了。'),
    ]
    const start = (steps: FauxResponseStep[]) =>
      createKernel({
        dataDir: join(root, 'data'),
        projectsDir: join(root, 'projects'),
        version: '1.0',
        agentModels: () => fauxAgentModels(steps),
      })
    let kernel = await start(first)
    onTestFinished(async () => {
      await kernel.close()
      await rm(root, { recursive: true, force: true })
    })
    const cut = async () => activeCut(readFilm((await kernel.session()).document.nodes).film.episodes[0]!)
    const folder = await privateProjectFolder(join(root, 'data'), (await kernel.session()).project.dir)
    const archive = join(folder, 'review-archive')
    if (failed) {
      await mkdir(folder, { recursive: true })
      await writeFile(archive, 'not a directory')
    }
    const { turn } = await kernel.agentPrompt('写两条字幕')
    await waiting.promise
    await kernel.agentPrompt('第二句用塔灯', turn)
    await kernel.close()
    kernel = await start(rest)
    const firstOpen = await kernel.session()
    const [paused] = await kernel.agentRecoveries(firstOpen.documentId)
    expect(paused).toMatchObject({
      ...(failed ? { interrupted: '编辑当前剪辑', completed: [] } : { completed: ['编辑当前剪辑'] }),
      target: { episodeId: 'episode-1', cutId: 'cut-1' },
      blockedSpend: false,
    })
    if (failed) await rm(archive)
    expect((await kernel.agentState()).running).toEqual([])
    await kernel.close()
    kernel = await start(rest)
    const { documentId } = await kernel.session()
    expect((await cut()).captions.map((c) => c.text)).toEqual(['海面'])
    expect(resumed).toBe('')
    const [work] = await kernel.agentRecoveries(documentId)
    await expect(kernel.agentResume(documentId, paused!.id)).rejects.toMatchObject({ code: 'conflict' })
    const claims = await Promise.allSettled([kernel.agentResume(documentId, work!.id), kernel.agentResume(documentId, work!.id)])
    expect(claims.map((c) => c.status).sort()).toEqual(['fulfilled', 'rejected'])
    await expect.poll(async () => (await kernel.agentState()).receipts[0]).toMatchObject({ outcome: 'done', wrote: true })
    expect(resumed).toContain('写两条字幕')
    expect(resumed).toContain('第二句用塔灯')
    expect(resumed).not.toContain(firstOpen.documentId)
    expect((await cut()).captions.map((c) => c.text)).toEqual(['海面', '塔灯'])
    expect(await kernel.agentRecoveries(documentId)).toEqual([])
  },
)

it('keeps a read-only task on its original cut across relocation without directing the page to follow an edit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'picreation-move-task-'))
  const kernel = await createKernel({
    dataDir: join(root, 'data'),
    projectsDir: join(root, 'projects'),
    version: '1.0',
    agentModels: () => fauxAgentModels([use('read_cut', {}), fauxAssistantMessage('[partial] 待继续')]),
  })
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  const { project } = await kernel.session()
  const { turn } = await kernel.agentPrompt('先查看剪辑')
  const receipt = async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)
  await expect.poll(async () => (await receipt())?.outcome).toBe('partial')
  expect((await receipt())?.step).toBeUndefined()
  await kernel.newProject()
  const [moved] = await kernel.relocateProjects([project.dir], root)
  await kernel.newProject()
  expect((await kernel.session()).project.dir).toBe(project.dir)
  expect(await kernel.agentRecoveries((await kernel.session()).documentId)).toEqual([])
  await kernel.openProject(moved!.to)
  expect(await kernel.agentRecoveries((await kernel.session()).documentId)).toMatchObject([
    { instruction: '先查看剪辑', target: { episodeId: 'episode-1', cutId: 'cut-1' } },
  ])
})

it.each(['broken progress', 'missing request', 'unreadable request'])(
  'lets the author discard just the task with %s and finish its neighbour after restart',
  async (failure) => {
    const root = await mkdtemp(join(tmpdir(), 'picreation-recovery-'))
    const dataDir = join(root, 'data')
    const open = (...steps: FauxResponseStep[]) =>
      createKernel({ dataDir, projectsDir: join(root, 'projects'), version: '1.0', agentModels: () => fauxAgentModels(steps) })
    const paused = fauxAssistantMessage('[partial] 待继续')
    let kernel = await open(paused, paused)
    onTestFinished(async () => {
      await kernel.close()
      await rm(root, { recursive: true, force: true })
    })
    const start = async (text: string) => {
      const { turn } = await kernel.agentPrompt(text)
      await expect.poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)?.outcome).toBe('partial')
    }
    await start('损坏的任务')
    const folder = join(await privateProjectFolder(dataDir, (await kernel.session()).project.dir), 'agent-tasks')
    const files = await readdir(folder, { recursive: true })
    const file = join(
      folder,
      files.find((name) => name.endsWith('.json'))!,
    )
    await start('补齐灯塔的字幕')
    await kernel.close()
    if (failure === 'missing request') await rm(file + '.request')
    else await writeFile(failure === 'broken progress' ? file : file + '.request', '{')
    kernel = await open(({ messages }) =>
      fauxAssistantMessage(JSON.stringify(messages).includes('补齐灯塔的字幕') ? '字幕已核对' : '任务不符'),
    )
    const { documentId } = await kernel.session()
    const items = await kernel.agentRecoveries(documentId)
    expect(items).toHaveLength(2)
    const broken = items.find((item) => item.unreadable)!
    const saved = items.find((item) => !item.unreadable)!
    expect(broken).toMatchObject({ stopped: expect.stringMatching(/无法|缺少/) })
    expect(saved.label).toBe('补齐灯塔的字幕')
    await expect(kernel.agentResume(documentId, broken.id)).rejects.toMatchObject({ code: 'refused' })
    await kernel.agentDiscard(documentId, broken.id)
    expect(await kernel.agentRecoveries(documentId)).toEqual([saved])
    const { turn } = await kernel.agentResume(documentId, saved.id)
    await expect
      .poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn))
      .toMatchObject({ outcome: 'done', reply: '字幕已核对' })
    await kernel.close()
    kernel = await open()
    expect(await kernel.agentRecoveries((await kernel.session()).documentId)).toEqual([])
  },
)

it('goes on with what the last question pointed at, though that came while the task was first being saved', async () => {
  const root = await mkdtemp(join(tmpdir(), 'picreation-pointed-'))
  const paused = fauxAssistantMessage('[partial] 待继续')
  const open = (...steps: FauxResponseStep[]) =>
    createKernel({
      ...{ dataDir: join(root, 'data'), projectsDir: join(root, 'projects'), version: '1.0' },
      agentModels: () => fauxAgentModels(steps),
    })
  let kernel = await open(paused, paused)
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  const pointed = (text: string) => ({ page: 'script', passage: { episodeId: 'episode-1', start: 0, end: text.length, text } })
  const ask = (words: string, text: string, turn: string | null = null) =>
    kernel.dispatch('agentPrompt', [words, turn, null, pointed(text)], {}) as Promise<{ turn: string }>
  const asked = Promise.withResolvers<void>()
  const { create } = AgentRecoveryStore.prototype
  const saving = vi.spyOn(AgentRecoveryStore.prototype, 'create').mockImplementation(async function (this: AgentRecoveryStore, ...args) {
    await asked.promise
    return create.apply(this, args)
  })
  onTestFinished(() => saving.mockRestore())
  const { turn } = await ask('改短', '海面起雾')
  await expect.poll(() => saving.mock.calls.length).toBe(1)
  const later = ask('改这段', '灯塔亮起', turn)
  await later
  asked.resolve()
  await expect.poll(async () => (await kernel.agentState()).receipts[0]?.outcome).toBe('partial')
  await kernel.close()
  let heard = ''
  kernel = await open(({ messages }) => {
    heard = JSON.stringify(messages)
    return fauxAssistantMessage('好')
  })
  const { documentId } = await kernel.session()
  const [task] = await kernel.agentRecoveries(documentId)
  await kernel.agentResume(documentId, task!.id)
  await expect.poll(() => heard).toContain('灯塔亮起')
  expect(heard).not.toContain('海面起雾')
})

it('goes on with a task whose place, as an older version wrote it, no longer reads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'picreation-place-'))
  const dataDir = join(root, 'data')
  const open = () =>
    createKernel({
      dataDir,
      projectsDir: join(root, 'projects'),
      version: '1.0',
      agentModels: () => fauxAgentModels([fauxAssistantMessage('[partial] 待继续')]),
    })
  let kernel = await open()
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  const { turn } = await kernel.agentPrompt('改短这一段')
  await expect.poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)?.outcome).toBe('partial')
  const folder = join(await privateProjectFolder(dataDir, (await kernel.session()).project.dir), 'agent-tasks')
  const [name] = (await readdir(folder, { recursive: true })).filter((file) => file.endsWith('.request'))
  await kernel.close()
  await machineVault(join(folder, name!)).save({ request: { text: '改短这一段', pointed: '{"page":"elsewhere"}' } })
  kernel = await open()
  const [task] = await kernel.agentRecoveries((await kernel.session()).documentId)
  expect(task).toMatchObject({ instruction: '改短这一段' })
  expect(task).not.toHaveProperty('unreadable')
})

it('does not go on with an interrupted task in a second window while the first has a turn running', async () => {
  const root = await mkdtemp(join(tmpdir(), 'picreation-two-windows-'))
  const waiting = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  const pending =
    (n: number): FauxResponseStep =>
    (_context, options) => {
      waiting[n]!.resolve()
      return new Promise((resolve) =>
        options!.signal!.addEventListener('abort', () => resolve(fauxAssistantMessage('', { stopReason: 'aborted' })), { once: true }),
      )
    }
  const start = (steps: FauxResponseStep[]) =>
    createKernel({
      dataDir: join(root, 'data'),
      projectsDir: join(root, 'projects'),
      version: '1.0',
      agentModels: () => fauxAgentModels(steps),
    })
  let kernel = await start([use('read_cut', {}), caption('海面', 0), pending(0)])
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  await kernel.agentPrompt('写两条字幕')
  await waiting[0]!.promise
  await kernel.close()
  kernel = await start([pending(1)])
  const { documentId } = await kernel.session()
  const [task] = await kernel.agentRecoveries(documentId)
  await kernel.dispatch('agentPrompt', ['看看画布', null, null], { client: 'first' })
  await waiting[1]!.promise
  await expect(kernel.dispatch('agentResume', [documentId, task!.id], { client: 'second' })).rejects.toThrow('请先结束当前任务')
  expect((await kernel.agentState()).running).toHaveLength(1)
})
