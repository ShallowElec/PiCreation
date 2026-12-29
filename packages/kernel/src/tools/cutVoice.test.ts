import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { chooseModel, selectedOffering } from '../computeTarget'
import { computeCatalog } from '../fixtures/computeCatalog'
import { createKernel } from '../kernel'
import { filmId } from '../shared/film'
import { IMAGE, readImage } from '../shared/image'
import { emptyCut } from '../shared/timeline'
import { voiceCards } from './cutVoice'

it('keeps an explicit reader on the chosen compute target without making it a generic sound model', () => {
  const info = computeCatalog()
  info.models.push({ id: 'reader', name: 'Reader', tiers: [], backend: 'desk', capabilities: ['text-to-speech'], takes: ['prompt'] })
  const cue = { id: 'line', start: 0, frames: 24, speaker: '岚', text: '快走。' }
  const { candidates } = voiceCards(info, emptyCut('c'), [cue], { model: 'reader', lines: [{ cue: 'line' }] })
  const recipe = candidates[0]!.params.recipe!
  expect(recipe.speech).toEqual({ backend: 'desk', plugin: 'studio' })
  const local = selectedOffering(info, 'local')
  expect(chooseModel(local, 'local', recipe)).toBe('reader')
  expect(() => chooseModel(local, 'local', { output: 'audio', prompt: '风声' })).toThrow('No runnable audio')
  expect(() => chooseModel(selectedOffering(info, 'remote'), 'remote', recipe)).toThrow('重新确认')
})

it('prepares editable dialogue from the saved cast without submitting a run and returns only unsupported controls for placement', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-cast-'))
  const plugins = join(dir, 'plugins')
  await mkdir(plugins)
  await symlink(fileURLToPath(new URL('../../../../plugins/fake-backend', import.meta.url)), join(plugins, 'fake-backend'))
  const use = (name: string, args: NonNullable<Parameters<typeof fauxToolCall>[1]>) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: 'toolUse' })
  let target: { documentId: string; episodeId: string; cutId: string; rev: number }
  let refused: boolean | undefined
  let prepared = ''
  const reply: FauxResponseStep = ({ messages }) => {
    const last = messages.at(-1)
    if (last?.role !== 'toolResult' || last.content[0]?.type !== 'text') throw new Error('Missing tool response')
    const { text } = last.content[0]
    if (last.toolName === 'read_cut') {
      const { documentId, episodeId, cutId, rev } = JSON.parse(text) as typeof target
      target = { documentId, episodeId, cutId, rev }
      return use('prepare_cut_voice', { ...target, model: 'another-engine', lines: [{ cue: 'line' }] })
    }
    if (refused === undefined) {
      refused = !!last.isError
      return use('prepare_cut_voice', { ...target, lines: [{ cue: 'line', text: '改写的对白', speed: 1.1 }] })
    }
    prepared = text
    return fauxAssistantMessage('已准备')
  }
  const agent = fauxAgentModels([use('read_cut', {}), reply, reply, reply])
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    builtInPlugins: plugins,
    fakeBackend: true,
    agentModels: () => agent,
  })
  try {
    const available = async () => (await kernel.session()).backend.models.find((m) => m.capabilities.includes('text-to-speech'))
    await expect.poll(available).toBeDefined()
    const model = (await available())!.id
    const role = { speaker: '岚', model, voice: 'auto', emotion: '紧张', speed: 1.2, pauseMs: 150, breath: 0.3 }
    const { id, ...base } = emptyCut('cut-1')
    const params = { ...base, created: 1, cast: [role], captions: [{ id: 'line', start: 0, frames: 36, text: '岚：原稿' }] }
    const saved = await kernel.execute({
      command: 'film.save',
      args: { put: [{ id: filmId('cut', 'episode-1', id), params }], remove: [] },
    })
    if (!saved.ok) throw new Error(saved.message)
    const { turn } = await kernel.agentPrompt('按角色设定准备配音候选，不要生成')
    await expect
      .poll(async () => (await kernel.agentState()).receipts.find((receipt) => receipt.turn === turn))
      .toMatchObject({ outcome: 'done', wrote: true })
    expect(refused).toBe(true)
    expect(JSON.parse(prepared)).toMatchObject({ model, lines: [{ cue: 'line', speaker: '岚', speed: 1.1, pauseMs: 150, breath: 0.3 }] })
    const session = await kernel.session()
    expect(session.runs).toEqual([])
    const node = Object.values(session.document.nodes).find((node) => node.type === IMAGE)!
    expect((await kernel.agentState()).receipts.find((r) => r.turn === turn)?.step).toMatchObject({
      node: node.id,
      rev: session.rev,
      reason: expect.stringContaining('尚未提交生成'),
    })
    const cards = Object.values(session.document.nodes)
      .filter((node) => node.type === IMAGE)
      .map((node) => readImage(node))
    expect(cards).toMatchObject([
      { name: expect.stringContaining('紧张'), recipe: { model, output: 'audio', prompt: '改写的对白' }, results: [] },
    ])
    const selected = session.backend.models.find((m) => m.id === model)!
    const provider = session.backend.backends.find((b) => b.id === selected.backend)!
    expect(cards[0]!.recipe?.speech).toEqual({ backend: provider.id, plugin: provider.plugin })
    expect(cards[0]!.recipe?.modelFields).toBeUndefined()
    expect(await kernel.undoTurn(turn)).toMatchObject({ ok: true })
    expect(Object.values((await kernel.session()).document.nodes).some((node) => node.type === IMAGE)).toBe(false)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})
