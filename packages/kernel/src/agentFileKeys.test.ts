import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import type * as os from 'node:os'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fauxAgentModels, fauxAssistantMessage, type FauxResponseStep } from '@picreation/agent/testing'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AgentRecoveryStore } from './agentRecovery'
import { dispatching } from './fixtures/dispatching'
import { createKernel } from './kernel'
import { privateProjectFolder } from './projectFiles'
import { machineVault } from './secrets'
import { defaultPreferences } from './shared/prefs'

const host = vi.hoisted(() => ({ name: 'first' }))
vi.mock('node:os', async (original) => ({ ...(await original<typeof os>()), hostname: () => host.name }))

const instruction = '把灯塔的字幕移到右边'
const memory = { op: 'save', item: { kind: 'memory', text: '字幕用暖白色' } } as const

async function setup() {
  host.name = 'first'
  const root = await mkdtemp(join(tmpdir(), 'picreation-agent-files-'))
  const dataDir = join(root, 'data')
  const open = (step: FauxResponseStep = fauxAssistantMessage('[partial] 待继续')) =>
    createKernel({ dataDir, projectsDir: join(root, 'projects'), version: '1.0', agentModels: () => fauxAgentModels([step]) })
  let kernel = await open()
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  const { documentId, project } = await kernel.session()
  const enabled = await kernel.agentLearn(documentId, 0, { op: 'enable', enabled: true })
  const state = await kernel.agentLearn(documentId, enabled.revision, memory)
  const { turn } = await kernel.agentPrompt(instruction)
  await expect.poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)?.outcome).toBe('partial')
  await kernel.close()

  const folder = await privateProjectFolder(dataDir, project.dir)
  const notes = join(folder, 'agent-learning')
  const tasks = join(folder, 'agent-tasks')
  const notebook = join(notes, (await readdir(notes))[0]!)
  const request = join(
    tasks,
    (await readdir(tasks, { recursive: true })).find((name) => name.endsWith('.request'))!,
  )
  const keys = [join(dataDir, 'agent-learning.key'), join(dataDir, 'agent-recovery.key')]
  const legacy = async (invalid = false) => {
    // Exercise both a first migration and one alongside records already using a file key.
    await rm(keys[0]!, { force: true })
    await machineVault(notebook).save({ [basename(notebook, '.bin')]: { state: invalid ? '{' : JSON.stringify(state) } })
    await machineVault(request).save({ request: { text: invalid ? '' : instruction } })
  }
  const reopen = async (step?: FauxResponseStep) => {
    kernel = await open(step)
    return { kernel, id: (await kernel.session()).documentId }
  }
  const read = async () => {
    const { kernel, id } = await reopen()
    const notes = await kernel.agentLearning(id)
    const tasks = await kernel.agentRecoveries(id)
    await kernel.close()
    return { notes, tasks }
  }
  return { legacy, read, reopen, keys, notebook, request, state, project }
}

it.each(['new', 'migrated'])('opens %s private notes and paused instructions after a container change', async (kind) => {
  const { legacy, read, state } = await setup()
  if (kind === 'migrated') {
    await legacy()
    await read()
  }
  host.name = 'second'
  const { notes, tasks } = await read()
  expect(notes).toEqual(kind === 'migrated' ? { ...state, projectOnly: true } : state)
  expect(tasks).toMatchObject([{ instruction }])
})

it.each(['missing keys', 'short keys', 'wrong keys', 'damaged records', 'old host gone', 'invalid legacy records'])(
  'reports and preserves unreadable private records after restart with %s',
  async (failure) => {
    const { legacy, reopen, keys, notebook, request, state } = await setup()
    const files = [notebook, request, request.slice(0, -'.request'.length)]
    if (failure === 'old host gone' || failure === 'invalid legacy records') {
      await legacy(failure === 'invalid legacy records')
      if (failure === 'old host gone') host.name = 'second'
    } else if (failure === 'damaged records') {
      for (const file of [notebook, request]) await writeFile(file, 'damaged')
    } else {
      for (const key of keys) {
        if (failure === 'missing keys') await rm(key)
        else await writeFile(key, failure === 'short keys' ? Buffer.alloc(1) : Buffer.alloc(32))
      }
    }
    const before = await Promise.all(files.map((file) => readFile(file)))
    const present = keys.map((key) => existsSync(key))
    const { kernel, id } = await reopen()
    await expect(kernel.agentLearning(id)).rejects.toMatchObject({ code: 'unavailable' })
    await expect(kernel.agentLearn(id, state.revision, { op: 'enable', enabled: false })).rejects.toMatchObject({ code: 'unavailable' })
    const [task] = await kernel.agentRecoveries(id)
    expect(task).toMatchObject({ unreadable: true, stopped: expect.stringMatching(/无法|缺少/) })
    expect(task).not.toHaveProperty('instruction')
    await expect(kernel.agentResume(id, task!.id)).rejects.toMatchObject({ code: 'refused' })
    await kernel.close()
    expect(await Promise.all(files.map((file) => readFile(file)))).toEqual(before)
    expect(keys.map((key) => existsSync(key))).toEqual(present)
  },
)

it('does not replace missing keys needed by another project when migrating or starting new work', async () => {
  const { legacy, reopen, keys, project, state } = await setup()
  const other = await reopen()
  await other.kernel.newProject()
  await other.kernel.agentLearn((await other.kernel.session()).documentId, 0, memory)
  const paused = await other.kernel.agentPrompt('另一部短片')
  await expect.poll(async () => (await other.kernel.agentState()).receipts.find((r) => r.turn === paused.turn)?.outcome).toBe('partial')
  await other.kernel.close()

  await legacy()
  await rm(keys[1]!)
  const { kernel } = await reopen()
  await kernel.openProject(project.dir)
  const { documentId } = await kernel.session()
  expect(await kernel.agentLearning(documentId)).toMatchObject({ ...state, warning: expect.stringContaining('备份') })
  expect(await kernel.agentRecoveries(documentId)).toMatchObject([{ instruction, stopped: expect.stringContaining('备份') }])
  await kernel.newProject()
  await expect(kernel.agentLearn((await kernel.session()).documentId, 0, memory)).rejects.toThrow('密钥')
  const { turn } = await kernel.agentPrompt('新任务')
  await expect
    .poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn))
    .toMatchObject({
      outcome: 'error',
      message: expect.stringContaining('密钥'),
    })
  for (const key of keys) await expect(readFile(key)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('retains verified notes, conversation and instructions until migration can be retried in place', async () => {
  const { legacy, reopen, keys, state, notebook, request } = await setup()
  await legacy()
  for (const key of keys) await writeFile(key, 'damaged', { mode: 0o600 })
  const original = await Promise.all([readFile(notebook), readFile(request)])
  let heard = ''
  const { kernel, id } = await reopen(({ messages }) => {
    heard = JSON.stringify(messages)
    return fauxAssistantMessage('收到。')
  })
  const warning = expect.stringMatching(/备份.*重试/)
  expect(await kernel.agentLearning(id)).toMatchObject({ ...state, projectOnly: true, warning })
  await expect(kernel.agentLearn(id, state.revision, { op: 'enable', enabled: false })).rejects.toThrow('迁移')
  const [task] = await kernel.agentRecoveries(id)
  expect(task).toMatchObject({ instruction, stopped: warning })
  await expect(kernel.agentResume(id, task!.id)).rejects.toThrow('迁移')
  expect(await Promise.all([readFile(notebook), readFile(request)])).toEqual(original)

  await rm(keys[1]!)
  const [ready] = await kernel.agentRecoveries(id)
  expect(ready).toMatchObject({ instruction })
  expect(ready).not.toHaveProperty('stopped')
  const { turn } = await kernel.agentPrompt('再说一遍')
  const receipt = async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)
  await expect.poll(receipt).toMatchObject({ outcome: 'done', warning })
  expect(heard).toContain(memory.item.text)
  expect(heard).toContain(instruction)
  await rm(keys[0]!)
  expect(await kernel.agentLearning(id)).toEqual({ ...state, projectOnly: true })
})

it('shows only the paused tasks that still open after restoring the original key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'picreation-restore-'))
  const data = join(root, 'data')
  const { session } = await dispatching(join(root, 'project'))
  onTestFinished(async () => {
    await session.close()
    await rm(root, { recursive: true, force: true })
  })
  const model = { provider: 'studio', model: 'editor' }
  const store = new AgentRecoveryStore(data)
  const pause = async (words: string) => {
    const task = await store.create(session, {}, words, false, model)
    await task.start(words)
    await task.close(true)
  }
  await pause('原来的指令')
  const key = join(data, 'agent-recovery.key')
  await rename(key, key + '.backup')
  await writeFile(key, Buffer.alloc(32), { mode: 0o600 })
  await pause('另一份记录')
  await rename(key + '.backup', key)
  const tasks = await store.pending(session, {}, defaultPreferences('1.0').agent, model)
  expect(tasks.map(({ info }) => ('instruction' in info ? info.instruction : info.unreadable))).toEqual(
    expect.arrayContaining(['原来的指令', true]),
  )
})

it('keeps the last saved request when the recovery key disappears during a revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'picreation-revise-'))
  const data = join(root, 'data')
  const { session } = await dispatching(join(root, 'project'))
  onTestFinished(async () => {
    await session.close()
    await rm(root, { recursive: true, force: true })
  })
  const model = { provider: 'studio', model: 'editor' }
  const prefs = defaultPreferences('1.0').agent
  const store = new AgentRecoveryStore(data)
  const task = await store.create(session, {}, instruction, false, model)
  await task.start('first')
  const key = join(data, 'agent-recovery.key')
  await rename(key, key + '.backup')
  await expect(task.steer('再向左移')).rejects.toMatchObject({ code: 'unavailable' })
  await expect(task.close(false)).rejects.toMatchObject({ code: 'unavailable' })
  expect(await store.pending(session, {}, prefs, model)).toMatchObject([{ info: { unreadable: true } }])
  await expect(readFile(key)).rejects.toMatchObject({ code: 'ENOENT' })
  await rename(key + '.backup', key)
  expect(await store.pending(session, {}, prefs, model)).toMatchObject([{ info: { instruction } }])
  await rename(key, key + '.backup')
  expect(await store.pending(session, {}, prefs, model)).toMatchObject([{ info: { unreadable: true } }])
})
