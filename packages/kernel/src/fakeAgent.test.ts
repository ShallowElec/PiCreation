import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { fakeAgentModels } from './fakeAgent'
import { replying } from './fixtures/decided'
import { createKernel } from './kernel'
import { BUILTIN } from './shared/agentMode'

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
