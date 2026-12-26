import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { fakeAgentModels } from './fakeAgent'
import { replying } from './fixtures/decided'
import { createKernel } from './kernel'
import { BUILTIN } from './shared/agentMode'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall } from '@picreation/agent/testing'

it('tracks missing footage through a real storyboard write and a later inspection, without paying for a generation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-commission-'))
  const actions = [
    fauxToolCall('read_film', {}),
    fauxToolCall('write_script', { operations: [{ op: 'put', text: '灯塔照亮了白帆。' }] }),
    fauxToolCall('edit_shots', { operations: [{ op: 'add', number: '1', action: '灯亮', seconds: 3 }] }),
  ]
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    fakeBackend: true,
    agentModels: () =>
      fauxAgentModels(
        [fauxAssistantMessage(actions, { stopReason: 'toolUse' }), fauxAssistantMessage('全部完成。'), fauxAssistantMessage('检查完了。')],
        { cost: 0.01 },
      ),
  })
  try {
    const send = async (text: string) => {
      const { turn } = await kernel.agentPrompt(text)
      await expect.poll(async () => (await kernel.agentState()).receipts[0]?.turn).toBe(turn)
      return (await kernel.agentState()).creation
    }
    const made = await send('请做 3 秒短片《白帆》，1 个镜头，导出 MP4，只用本机显卡。')
    expect(made).toMatchObject({ state: 'blocked', shots: 1, ready: 0, seconds: 3, compute: 'local', spent: [{ amount: 0.02 }] })
    expect(made?.steps.filter((step) => step.done).map((step) => step.at)).toEqual(expect.arrayContaining(['script', 'board']))
    const inspected = await send('只检查成片能否导出，不要触发生成。')
    expect(inspected).toMatchObject({ checksOnly: true, state: 'blocked', ready: 0, shots: 1, spent: [{ amount: 0.01 }] })
    const { entries } = await kernel.activity({ limit: 20 })
    expect(entries.filter((e) => e.tool === 'prepare_compute')).toMatchObject([{ turn: made?.turn, outcome: 'done' }])
    expect(entries.some((e) => e.kind === 'run')).toBe(false)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each([true, false])('the scripted agent tries both lines and reports whether the second was allowed (yes: %s)', async (both) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-fake-agent-'))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    fakeBackend: true,
    agentModels: fakeAgentModels,
  })
  try {
    await kernel.setAgentMode({ agent: BUILTIN, mode: 'review', here: false })
    const lines = ['灯塔', '海鸥'].map((prompt) => ({ tool: 'create_pictures', args: { pictures: [{ prompt }] } }))
    const calls = [['propose_plan', { summary: '先加两张图', lines }], ...lines.map(({ tool, args }) => [tool, args])]
    await kernel.agentPrompt(`调用 ${JSON.stringify(calls)}`)
    const receipts = async () => (await kernel.agentState()).receipts
    await expect.poll(receipts).toHaveLength(1)
    const { id, lines: asked } = (await kernel.session()).questions[0]!
    await kernel.answerQuestion(
      id,
      replying(asked, ({ nth }) => both || nth === 1),
    )
    await expect.poll(receipts).toHaveLength(2)
    const [result] = await receipts()
    expect(result).toMatchObject({ outcome: 'done', reply: both ? '加好了。' : '这次调用未获同意。', counts: { created: both ? 2 : 1 } })
    expect((await kernel.session()).questions).toEqual([])
    const { entries } = await kernel.activity({ limit: 20 })
    expect(entries.filter((entry) => entry.tool === 'create_pictures')).toMatchObject([
      { args: lines[1]!.args, outcome: both ? 'done' : 'declined' },
      { args: lines[0]!.args, outcome: 'done' },
    ])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})
