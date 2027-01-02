import { builtinCommands, CommandBus, type Actor, type NodeRecord, type Outcome } from '@picreation/core'
import type { BackendInfo, History, Session } from '@picreation/kernel/shared/api'
import type { Scope } from '@picreation/kernel/shared/auth'
import { logsCalls } from '@picreation/kernel/shared/calls/logs'
import { emptyEpisode, filmEdit, filmPlace, readFilm, replaceEpisode, type Opened } from '@picreation/kernel/shared/film'
import { defaultRecipe, IMAGE, NOTHING_OFFERED, type ImageParams } from '@picreation/kernel/shared/image'
import { intersects } from '@picreation/kernel/shared/layout'
import { invalidParams } from '@picreation/kernel/shared/nodeTypes'
import { invalidSettings, type Step } from '@picreation/kernel/shared/steps'
import { filmChange } from '@picreation/kernel/shared/reviews'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { studioDefault } from '@picreation/kernel/shared/studio'
import { TEXT, textBox } from '@picreation/kernel/shared/text'
import { emptyCut } from '@picreation/kernel/shared/timeline'
import { appCommands, keepWordsOnUndo } from '@picreation/kernel/testing'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { inFull } from '../../shared/failure'
import { api } from '../bridge'
import { draftRect } from '../canvas/geometry'
import { commandsOf } from '../fakeDom'
import { Store, type State } from '../store'
import { dismiss, toast } from '../toast'
import { register } from '../unsaved'
import type { Added } from './added'
import {
  bindPage,
  connect,
  disconnect,
  failed,
  keepLiked,
  paste,
  redo,
  removeCards,
  removeResult,
  send,
  setRecipe,
  setRecipes,
  setSteps,
  tidy,
  undo,
  undoStep,
  undoTask,
  UNDO_MS,
} from './commands'
import type { Arriving } from './incoming'
import { createText } from './text'

vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn(), dismiss: vi.fn() }))

beforeEach(() => {
  vi.restoreAllMocks()
  vi.mocked(toast).mockClear()
  vi.mocked(dismiss).mockClear()
  bindPage(new Store({ runs: [], principal: { scopes: [] } } as unknown as Session, { state: 'idle' }))
})

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', { addEventListener: () => undefined })
  vi.stubGlobal('document', { activeElement: null })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})
vi.mock(import('../unsaved'), async (original) => (await import('../fakeUnsaved')).forgetful(await original()))

/** Picture `p` described as `prompt`, with edit steps of these ids. */
function picture(prompt: string, steps: string[] = []): NodeRecord {
  const recipe = defaultRecipe(
    { model: 'm', tier: 'high', width: 64, height: 64, count: 1 },
    { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
    prompt,
  )
  const params: ImageParams = { name: '图', recipe, results: [], current: 0, size: 256, steps: steps.map(step), outputs: {} }
  return { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params }
}

const changed = (rev: number, prompt: string) => ({
  broadcast: {
    rev,
    actor: 'user' as const,
    command: 'image.setRecipe',
    changes: [{ table: 'nodes' as const, id: 'p', after: picture(prompt) }],
  },
  history: {},
})

/** Who may edit, as a session says it. */
const principal = { id: 'user', scopes: ['edit'] }

it('keeps a move and its revision on the page that sent it, even after another page is bound', async () => {
  const first = cardsPage()
  const next = cardsPage()
  const answer = Promise.withResolvers<Outcome>()
  vi.spyOn(api, 'execute').mockReturnValueOnce(answer.promise)
  bindPage(next)
  const moved = send('node.move', { moves: [{ id: 'p', position: { x: 120, y: 60 } }] }, { store: first })
  const settled = first.settled()
  expect(settled).not.toBeNull()
  expect(next.settled()).toBeNull()
  answer.resolve({ ok: true, result: null, rev: 1 })
  await moved
  expect(next.settled()).toBeNull()
  expect(first.settled()).not.toBeNull()
  landed(first, 1, { undo: '移动' })
  await settled
  expect(first.settled()).toBeNull()
})

it('shows a prompt as it is set, before and after the kernel answers, until others change it', async () => {
  let answer: (outcome: Outcome) => void = () => {}
  const execute = vi.spyOn(api, 'execute').mockImplementation(() => new Promise((resolve) => (answer = resolve)))
  const session = { document: { nodes: { p: picture('a cat') }, edges: {} }, rev: 0, runs: [], principal }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ online: true })
  const prompt = () => (store.state.doc.nodes['p']?.params as ImageParams).recipe?.prompt

  setRecipe(store, 'p', { prompt: 'a cat on grass' })
  expect(prompt()).toBe('a cat on grass')
  await vi.waitFor(() => expect(execute).toHaveBeenCalled())
  answer({ ok: true, result: null, rev: 1 })
  await Promise.resolve()
  // The kernel answers before it broadcasts the change.
  expect(prompt()).toBe('a cat on grass')

  store.update(changed(1, 'a cat on grass'))
  store.update(changed(2, 'a dog'))
  await vi.waitFor(() => expect(prompt()).toBe('a dog'))
})

it.each<[string, string, string | undefined, 'one' | 'several']>([
  ['the name the grid gave it follows the new model', '高 映射模型', '高 MOSS-Image SFT', 'one'],
  ['a name typed by hand stays', '海边那张', undefined, 'one'],
  ['changed with others, its name follows too', '高 映射模型', '高 MOSS-Image SFT', 'several'],
])('a grid cell whose model changes: %s, in the same command as the model', async (_, name, renamed, many) => {
  const node = picture('灯塔')
  const params = { ...(node.params as ImageParams), name, gridAxes: [{ kind: 'quality' as const }, { kind: 'model' as const }] }
  const session = {
    document: { nodes: { p: { ...node, params: { ...params, recipe: { ...params.recipe!, tier: 'high' } } } }, edges: {} },
    rev: 0,
    runs: [],
    principal,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const models = [
    { id: 'm', name: '映射模型', tiers: ['high'], capabilities: ['text-to-image'], backend: 'k' },
    { id: 'sft', name: 'MOSS-Image SFT', tiers: ['high'], capabilities: ['text-to-image'], backend: 'k' },
  ]
  store.set({ backend: { models, backends: [] } as unknown as BackendInfo })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const cell = { id: 'p', recipe: { model: 'sft' }, ...(renamed && { name: renamed }) }
  if (many === 'one') setRecipe(store, 'p', { model: 'sft' })
  else setRecipes(store, [{ id: 'p', recipe: { ...params.recipe!, tier: 'high', model: 'sft' } }])
  await vi.waitFor(() => expect(execute).toHaveBeenCalled())
  // One command is one undo step: undoing it puts back the model and the name together.
  expect(commandsOf(execute)).toEqual([{ command: 'image.setRecipe', args: cell }])
})

const step = (id: string) => ({ id, on: true, kind: 'blur', version: 1, settings: {} }) as unknown as Step

/** A page at revision 1 with picture `p`, which 小明 has open too, and `actor`'s write of its steps at revision 2. */
function stepsPage() {
  const line = { id: 'e', from: { node: 'q', port: 'image' }, to: { node: 'p', port: 'init' } }
  const session = { document: { nodes: { p: picture('a cat') }, edges: { e: line } }, rev: 1, runs: [], principal }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ clients: [{ principalId: 'p1', name: '小明', kind: 'person', account: 'p1', devices: [], selected: [], since: 0 }] })
  const written = (actor: Actor, steps: string[]) =>
    store.update({
      broadcast: { rev: 2, actor, command: 'image.setSteps', changes: [{ table: 'nodes', id: 'p', after: picture('a cat', steps) }] },
      history: {},
    })
  return { store, written }
}

it('drops a change of lines someone else changed since the page saw them, and names them', async () => {
  const { store, written } = stepsPage()
  const execute = vi.spyOn(api, 'execute').mockImplementation(() => {
    written('user:p1', ['theirs'])
    return Promise.resolve({ ok: false, code: 'stale', message: '', rev: 2, by: 'user:p1' })
  })
  await disconnect(store, 'e')
  expect(execute.mock.calls.map(([request]) => request.baseRev)).toEqual([1])
  expect(toast).toHaveBeenCalledWith('小明 刚改过这里，已更新')
})

it('adds a step beside the one someone else added meanwhile', async () => {
  const { store, written } = stepsPage()
  const execute = vi
    .spyOn(api, 'execute')
    .mockImplementationOnce(() => {
      written('user:p1', ['theirs'])
      return Promise.resolve({ ok: false, code: 'stale', message: '', rev: 2, by: 'user:p1' })
    })
    .mockResolvedValue({ ok: true, result: null, rev: 3 })
  setSteps(store, 'p', [step('mine')])
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2))
  expect(execute.mock.lastCall?.[0]).toMatchObject({ baseRev: 2, args: { id: 'p', after: null, step: step('mine') } })
  expect(toast).not.toHaveBeenCalled()
})

it('sends steps again, without a word, once the page has caught up with its own write they were refused over', async () => {
  const { store, written } = stepsPage()
  const execute = vi
    .spyOn(api, 'execute')
    .mockResolvedValueOnce({ ok: false, code: 'stale', message: '', rev: 2 })
    .mockResolvedValueOnce({ ok: true, result: null, rev: 3 })
  setSteps(store, 'p', [step('again')])
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1))
  written('user', ['before'])
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2))
  expect(execute.mock.calls.map(([request]) => request.baseRev)).toEqual([1, 2])
  expect(toast).not.toHaveBeenCalled()
})

it('does not retry a stale disconnect against a document reopened at the same revision', async () => {
  const store = cardsPage()
  store.set({ documentId: 'one' })
  const answer = Promise.withResolvers<Outcome>()
  const execute = vi.spyOn(api, 'execute').mockReturnValueOnce(answer.promise).mockResolvedValue({ ok: true, result: null, rev: 2 })
  const sent = disconnect(store, 'edge')
  store.set({ documentId: 'two' })
  store.set({ documentId: 'one', rev: 1 })
  answer.resolve({ ok: false, code: 'stale', message: '', rev: 1 })
  await sent
  expect(execute).toHaveBeenCalledExactlyOnceWith({ command: 'edge.disconnect', args: { id: 'edge' }, documentId: 'one', baseRev: 0 })
})

it('releases a pending undo when another document takes over its revision numbers', async () => {
  const store = cardsPage()
  const undo = vi.spyOn(api, 'undo').mockResolvedValue({ ok: false, code: 'nothing_to_undo', message: '', rev: 1 })
  const pending = undoStep(store, 1)
  store.set({ documentId: 'other', rev: 1, history: { undo: '删除', undoRev: 1 } })
  await pending
  expect(undo).not.toHaveBeenCalled()
})

it('connects a picture into a taken port that takes one line in place of the line there', async () => {
  const at = (id: string) => ({ ...picture('a cat'), id })
  const old = { id: 'e', from: { node: 'a', port: 'image' }, to: { node: 'c', port: 'init' } }
  const session = { document: { nodes: { a: at('a'), b: at('b'), c: at('c') }, edges: { e: old } }, rev: 1, runs: [] }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const redraws = { id: 'm', name: 'm', tiers: [], backend: 'k', capabilities: ['text-to-image', 'image-to-image'] }
  store.set({ backend: { models: [redraws], backends: [] } as unknown as BackendInfo })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 'f' }, rev: 2 })
  await connect(store, 'b', 'c', 'init')
  expect(toast).not.toHaveBeenCalled()
  expect(execute).toHaveBeenCalledWith(
    expect.objectContaining({
      command: 'edge.connect',
      args: { from: { node: 'b', port: 'image' }, to: { node: 'c', port: 'init' }, replace: 'e' },
    }),
  )
})

it('connects a layout as a photo, whose depth is read first', async () => {
  const at = (id: string) => ({ ...picture('a cat'), id })
  const session = { document: { nodes: { a: at('a'), c: at('c') }, edges: {} }, rev: 1, runs: [] }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [{ id: 'd', name: 'Depth', kinds: ['depth'] }] }
  const follows = { id: 'm', name: 'm', tiers: [], backend: 'k', capabilities: ['text-to-image', 'control'] }
  store.set({ backend: { models: [follows], backends: [{ id: 'k', offers }] } as unknown as BackendInfo })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 'f' }, rev: 2 })
  await connect(store, 'a', 'c', 'control')
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({ command: 'edge.connectLayout', args: { from: 'a', to: 'c' } }))
})

it('connects a text into a picture’s prompt with its words going after the picture’s own', async () => {
  const words = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '水彩' } }
  const session = { document: { nodes: { t: words, c: { ...picture('a cat'), id: 'c' } }, edges: {} }, rev: 1, runs: [] }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 'f' }, rev: 2 })
  await connect(store, 't', 'c', 'prompt')
  expect(execute).toHaveBeenCalledWith(
    expect.objectContaining({ command: 'edge.connectText', args: { from: 't', to: 'c', mode: 'after' } }),
  )
})

it.each([
  ['a picture whose params do not fit', 'invalid_args', invalidParams('图片', '「size」要填数字')],
  ['a plugin node whose params do not fit', 'invalid_args', invalidParams('盒子', '「count」要填数字')],
  ['steps whose settings do not fit', 'invalid_args', invalidSettings('「强度」不能大于 1')],
  ['what is no longer there', 'failed', '找不到这个版本'],
] as const)('says why the kernel refused %s, in its words', async (_, code, message) => {
  const { store } = stepsPage()
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: false, code, message, rev: 1 })
  setSteps(store, 'p', [step('bad')])
  await vi.waitFor(() => expect(vi.mocked(toast).mock.lastCall?.[0]).toBe(message))
  expect(store.state.doc.nodes['p']?.params['steps']).toEqual([])
})

it('adds a text asked for over a picture clear of it, so its port does not land on the picture’s', async () => {
  const session = { document: { nodes: { p: picture('a cat') }, edges: {} }, rev: 1, history: {}, runs: [], principal: { id: 'me' } }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { id: 't' }, rev: 2 })
  createText(store, { x: 0, y: 128 })
  const { position } = (execute.mock.calls[0]?.[0] as { args: { position: { x: number; y: number } } }).args
  expect(intersects({ ...position, ...textBox('') }, { x: 0, y: 0, w: 256, h: 256 })).toBe(false)
})

it('a tidy brings the whole board it tidied into sight once the page shows it moved, the cards it left alone too', async () => {
  const at = (id: string, x: number): NodeRecord => ({ ...picture('a cat'), id, position: { x, y: 0 } })
  const session = { document: { nodes: { a: at('a', 0), b: at('b', 40), c: at('c', 9000) }, edges: {} }, rev: 0, runs: [] }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const execute = vi.spyOn(api, 'execute').mockImplementation(async (request) => {
    const { moves } = request.args as { moves: { id: string; position: { x: number; y: number } }[] }
    const changes = moves.map((m) => ({ table: 'nodes' as const, id: m.id, after: { ...at(m.id, 0), position: m.position } }))
    store.update({ broadcast: { rev: 1, actor: 'user', command: 'node.move', changes }, history: {} })
    return { ok: true, result: null, rev: 1 }
  })
  await tidy(store, 'canvas')
  const { moves } = (execute.mock.calls[0]?.[0] as { args: { moves: { id: string }[] } }).args
  expect({ moved: moves.length < 3, shown: [...(store.state.bringIntoSight?.ids ?? [])].sort() }).toEqual({
    moved: true,
    shown: ['a', 'b', 'c'],
  })
})

it('a tidy a frame is too small for says so and offers to grow the frame, which tidies and grows it in one command', async () => {
  const at = (id: string, x: number): NodeRecord => ({ ...picture('a cat'), id, position: { x, y: x } })
  const frame: NodeRecord = { id: 'f', type: 'frame', position: { x: 0, y: 0 }, params: { name: '组', w: 360, h: 300, collapsed: false } }
  const session = { document: { nodes: { a: at('a', 0), b: at('b', 40), c: at('c', 80), f: frame }, edges: {} }, rev: 0, runs: [] }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const execute = vi.spyOn(api, 'execute').mockImplementation(async () => {
    store.update({ broadcast: { rev: 1, actor: 'user', command: 'canvas.arrange', changes: [] }, history: {} })
    return { ok: true, result: null, rev: 1 }
  })
  await tidy(store, { frame: 'f' })
  const [said, , offer] = vi.mocked(toast).mock.calls[0] ?? []
  offer?.run()
  const sent = execute.mock.calls[0]?.[0] as { command: string; args: { frames: { id: string }[] } } | undefined
  expect({ said, offer: offer?.label, command: sent?.command, grown: sent?.args.frames.map((f) => f.id) }).toEqual({
    said: '未整理：画框放不下整理后的图片',
    offer: '整理并扩大画框',
    command: 'canvas.arrange',
    grown: ['f'],
  })
})

it('a tidy of a board already tidy moves nothing and says so', async () => {
  const execute = vi.spyOn(api, 'execute')
  const session = { document: { nodes: { a: picture('a cat') }, edges: {} }, rev: 0, runs: [] }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  await tidy(store, 'canvas')
  expect({ sent: execute.mock.calls.length, said: vi.mocked(toast).mock.calls }).toEqual({ sent: 0, said: [['已经整齐']] })
})

it.each([
  ['only its workflow file is', ['json'], []],
  ['its picture and its workflow file are', ['png', 'json'], [['原项目缺少 1 份素材，引用它们的预览或创作工具可能无法使用']]],
])('pasting a card when %s in no project warns of the missing pictures alone', async (_, missing, said) => {
  const file = (ext: string) => `${'a'.repeat(64)}.${ext}`
  vi.spyOn(api, 'adoptAssets').mockResolvedValue(missing.map(file))
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['q'] }, rev: 1 })
  const store = new Store({ document: { nodes: {}, edges: {} }, rev: 0, runs: [] } as unknown as Session, { state: 'idle' })
  store.set({ contributions: { entries: [] }, backend: { models: [], backends: [] } as unknown as BackendInfo })
  const params = picture('灯塔').params as ImageParams
  const card = {
    ...params,
    recipe: { ...params.recipe!, source: { model: 'workflow:a', plugin: 'flows', asset: file('json') } },
    results: [{ asset: file('png'), width: 64, height: 64 }],
  }
  await paste(
    store,
    { kind: 'picreation/pictures', nodes: [{ key: 'a', type: IMAGE, position: { x: 0, y: 0 }, params: card }], edges: [] },
    {
      x: 0,
      y: 0,
    },
  )
  expect(vi.mocked(toast).mock.calls).toEqual(said)
})

it('pastes a studio card with its composite still visible and the studio operation intact when its source is missing', async () => {
  const asset = `${'a'.repeat(64)}.png`
  const input = `${'b'.repeat(64)}.png`
  const adopt = vi.spyOn(api, 'adoptAssets').mockResolvedValue([input])
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['q'] }, rev: 1 })
  const store = new Store({ document: { nodes: {}, edges: {} }, rev: 0, runs: [] } as unknown as Session, { state: 'idle' })
  store.set({ contributions: { entries: [] }, backend: { models: [], backends: [] } as unknown as BackendInfo })
  const params = picture('灯塔').params as ImageParams
  const studio = { spec: { kind: 'layerd', layers: 2 }, media: [{ kind: 'image', asset: input, width: 64, height: 64 }] }
  const recipe = { ...params.recipe!, creation: { studio } }
  const card = { ...params, recipe, results: [{ asset, width: 64, height: 64 }] }
  await paste(
    store,
    { kind: 'picreation/pictures', nodes: [{ key: 'a', type: IMAGE, position: { x: 0, y: 0 }, params: card }], edges: [] },
    { x: 0, y: 0 },
  )
  expect(adopt).toHaveBeenCalledWith(expect.arrayContaining([asset, input]))
  expect(execute.mock.calls[0]?.[0]).toMatchObject({
    command: 'canvas.paste',
    args: { nodes: [{ params: { recipe, results: [{ asset }] } }] },
  })
  expect(vi.mocked(toast).mock.calls[0]?.[0]).toContain('创作工具')
})

it.each(['input', 'result'])('refuses the entire paste when a scene’s %s model is unavailable', async (which) => {
  const { position, params } = picture('灯塔')
  const input = { kind: 'image' as const, asset: `${'1'.repeat(64)}.png`, width: 768, height: 768, mesh: `${'2'.repeat(64)}.glb` }
  const recipe = { ...(params as ImageParams).recipe!, creation: { studio: studioDefault('scene3d', input) } }
  const result = { ...input, mesh: `${'3'.repeat(64)}.glb`, made: { recipe, inputs: [] } }
  const missing = which === 'input' ? input.mesh : result.mesh
  vi.spyOn(api, 'adoptAssets').mockImplementation(async (ids) => ids.filter((id) => id === missing))
  const execute = vi.spyOn(api, 'execute')
  const nodes = [
    { key: 'a', type: IMAGE, position, params },
    { key: 'b', type: IMAGE, position, params: { ...params, recipe, results: [result] } },
  ]
  const ids = await paste(cardsPage(), { kind: 'picreation/pictures', nodes, edges: [] }, position)
  expect(ids).toEqual([])
  expect(execute).not.toHaveBeenCalled()
  expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatch(/缺少 3D 模型.*原项目/)
})

it('never pastes a private card into a project opened while its files were being copied', async () => {
  const store = cardsPage()
  store.set({ documentId: 'one' })
  const adopting = Promise.withResolvers<string[]>()
  vi.spyOn(api, 'adoptAssets').mockReturnValue(adopting.promise)
  const execute = vi.spyOn(api, 'execute')
  const { params, position, type } = picture('台词')
  const nodes = [{ key: 'a', type, position, params }]
  const pending = paste(store, { kind: 'picreation/pictures', nodes, edges: [] }, position)
  store.set({ documentId: 'two' })
  adopting.resolve([])
  expect(await pending).toEqual([])
  expect(execute).not.toHaveBeenCalled()
})

it('pasted cards land clear of a card still being made there', async () => {
  vi.spyOn(api, 'adoptAssets').mockResolvedValue([])
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['q'] }, rev: 1 })
  execute.mockClear()
  const store = new Store({ document: { nodes: {}, edges: {} }, rev: 0, runs: [] } as unknown as Session, { state: 'idle' })
  const { params } = picture('灯塔')
  const making = { at: { x: 0, y: 0 }, recipe: (params as ImageParams).recipe!, inputs: [] }
  store.set({ contributions: { entries: [] }, backend: { models: [], backends: [] } as unknown as BackendInfo, making: [making] })
  const copied = { kind: 'picreation/pictures' as const, nodes: [{ key: 'a', type: IMAGE, position: { x: 0, y: 0 }, params }], edges: [] }
  await paste(store, copied, { x: 0, y: 0 })
  const [{ position }] = (execute.mock.calls[0]![0].args as { nodes: [NodeRecord] }).nodes
  expect(intersects({ ...position, w: 256, h: 256 }, draftRect(making))).toBe(false)
})

it('pasting a card whose workflow file is in no project sends it without that file', async () => {
  const flow = `${'a'.repeat(64)}.json`
  vi.spyOn(api, 'adoptAssets').mockResolvedValue([flow])
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['q'] }, rev: 1 })
  const store = new Store({ document: { nodes: {}, edges: {} }, rev: 0, runs: [] } as unknown as Session, { state: 'idle' })
  store.set({ contributions: { entries: [] }, backend: { models: [], backends: [] } as unknown as BackendInfo })
  const params = picture('灯塔').params as ImageParams
  const card = { ...params, recipe: { ...params.recipe!, source: { model: params.recipe!.model, plugin: 'flows', asset: flow } } }
  await paste(
    store,
    { kind: 'picreation/pictures', nodes: [{ key: 'a', type: IMAGE, position: { x: 0, y: 0 }, params: card }], edges: [] },
    { x: 0, y: 0 },
  )
  const { nodes } = (execute.mock.calls[0]?.[0] as { args: { nodes: { params: ImageParams }[] } }).args
  expect(nodes[0]?.params.recipe).not.toHaveProperty('source')
})

it('pasting a card whose result was made from a workflow file in no project sends the result without that file', async () => {
  const flow = `${'a'.repeat(64)}.json`
  vi.spyOn(api, 'adoptAssets').mockResolvedValue([flow])
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: { ids: ['q'] }, rev: 1 })
  const store = new Store({ document: { nodes: {}, edges: {} }, rev: 0, runs: [] } as unknown as Session, { state: 'idle' })
  store.set({ contributions: { entries: [] }, backend: { models: [], backends: [] } as unknown as BackendInfo })
  const params = picture('灯塔').params as ImageParams
  const made = { recipe: { ...params.recipe!, source: { model: params.recipe!.model, plugin: 'flows', asset: flow } }, inputs: [] }
  const card = { ...params, results: [{ asset: `${'b'.repeat(64)}.png`, width: 64, height: 64, made }] }
  await paste(
    store,
    { kind: 'picreation/pictures', nodes: [{ key: 'a', type: IMAGE, position: { x: 0, y: 0 }, params: card }], edges: [] },
    { x: 0, y: 0 },
  )
  const { nodes } = (execute.mock.calls[0]?.[0] as { args: { nodes: { params: ImageParams }[] } }).args
  expect(nodes[0]?.params.results[0]?.made?.recipe).not.toHaveProperty('source')
})

it.each<[string, 'undo' | 'redo', Outcome, string[]]>([
  [
    'an undo beside later edits how many it kept',
    'undo',
    { ok: true, result: { label: '编辑剪辑', kept: 2, nodes: [] }, rev: 3 },
    ['已撤销「编辑剪辑」，之后改过的 2 处保留'],
  ],
  ['an undo that kept nothing no word', 'undo', { ok: true, result: { label: '编辑剪辑', kept: 0, nodes: [] }, rev: 3 }, []],
  [
    'an undo that does not go with later edits which step stays',
    'undo',
    { ok: false, code: 'conflict', label: '编辑剪辑', message: '', rev: 3 },
    ['无法撤销「编辑剪辑」：之后有人改过同一处'],
  ],
  [
    'a redo that does not go with later edits which step stays away',
    'redo',
    { ok: false, code: 'conflict', label: '编辑剪辑', message: '', rev: 3 },
    ['无法重做「编辑剪辑」：之后有人改过同一处'],
  ],
])('tells of %s', async (_, travel, outcome, told) => {
  const { store } = stepsPage()
  vi.spyOn(api, travel).mockResolvedValue(outcome)
  await { undo, redo }[travel](store)
  expect(vi.mocked(toast).mock.calls.map(([text]) => text)).toEqual(told)
})

/** What the page of a person who may edit the project holds, as 撤销 on a notice asks. */
const EDITS = { scopes: ['view', 'edit', 'run'] }

/** The page of `store` has the document at revision `rev`, after which the person's undo history is `history`. */
const landed = (store: Store, rev: number, history: History) =>
  store.update({ broadcast: { rev, actor: 'user', command: 'node.delete', changes: [] }, history })

/** The person's newest step is the deletion their page's command made at revision 1. */
const DELETED: History = { undo: '删除', undoRev: 1 }

/** What 撤销 on a notice says once its step is no longer the person's newest. */
const STEP_BY_STEP = '之后又改过项目，请用工具栏的「撤销」逐步撤销'

/** Resolves once the action pressed on a notice has gone through, as far as nothing it waits for is still on its way. */
const acted = () => new Promise((resolve) => setTimeout(resolve))

/** What the toasts after the first, the notice, said. */
const toldAfter = () =>
  vi
    .mocked(toast)
    .mock.calls.slice(1)
    .map(([text]) => text)

/**
 * A page whose copy has picture `p` with a result of each file of `files` (a…, b…), those of `liked` liked, at the
 * kernel's revision 0; clips of video when `video`.
 */
function withResults(files: string, liked = '', video = false): Store {
  const node = picture('灯塔')
  const results = [...files].map((c) => ({
    asset: `${c.repeat(64)}.${video ? 'mp4' : 'png'}`,
    width: 4,
    height: 3,
    ...(video && { kind: 'video' as const, duration: 5 }),
    ...(liked.includes(c) && { liked: true }),
  }))
  const session = {
    document: { nodes: { p: { ...node, params: { ...node.params, results } } }, edges: {} },
    rev: 0,
    runs: [],
    principal: EDITS,
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it.each([
  ['takes the removal back while it is still the person’s newest step', 1, { undo: '删除结果', undoRev: 1 }, [[1, { step: 1 }]], []],
  ['says to undo step by step once the person has changed something since', 2, { undo: '改名', undoRev: 2 }, [], [STEP_BY_STEP]],
])('删除这张 says so with 撤销, which %s', async (_, rev, history, undos, told) => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const undo = vi.spyOn(api, 'undo').mockResolvedValue({ ok: true, result: { label: '删除结果', kept: 0, nodes: [] }, rev: 3 } as never)
  const store = withResults('ab')
  await removeResult(store, 'p', `${'a'.repeat(64)}.png`)
  const [said, , action] = vi.mocked(toast).mock.calls[0] ?? []
  landed(store, rev, history)
  action?.run()
  await acted()
  expect({ said, undos: undo.mock.calls, told: toldAfter() }).toEqual({ said: '已删除这张结果', undos, told })
})

it('removing results before the page’s copy shows earlier ones gone leaves those out, as a second click on a × sends nothing', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const store = withResults('abc', 'c')
  await removeResult(store, 'p', `${'a'.repeat(64)}.png`)
  await removeResult(store, 'p', `${'a'.repeat(64)}.png`)
  await keepLiked(store, 'p')
  expect(execute.mock.calls.map(([request]) => request)).toEqual([
    { command: 'image.removeResults', args: { id: 'p', assets: [`${'a'.repeat(64)}.png`] } },
    { command: 'image.removeResults', args: { id: 'p', assets: [`${'b'.repeat(64)}.png`] } },
  ])
})

it('keeps two runs with the same pixels distinct while removing unliked results', async () => {
  const store = withResults('aa')
  const p = store.state.doc.nodes['p']!
  const { recipe, results } = p.params as ImageParams
  const stacked = results.map((r, i) => ({ ...r, liked: i === 0, made: { recipe: recipe!, inputs: [], at: 10 + i } }))
  store.set({ doc: { nodes: { p: { ...p, params: { ...p.params, results: stacked } } }, edges: {} } })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  await keepLiked(store, 'p')
  expect(execute.mock.calls[0]?.[0].args).toEqual({ id: 'p', assets: [{ asset: results[1]!.asset, at: 11 }] })
})

it('只保留喜欢的 right after a result’s × counts in its notice only the results it sends', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const store = withResults('abc', 'c')
  await removeResult(store, 'p', `${'a'.repeat(64)}.png`)
  await keepLiked(store, 'p')
  expect(vi.mocked(toast).mock.calls.map(([said]) => said)).toEqual(['已删除这张结果', '已删除 1 张未喜欢的结果'])
})

/** A page of a person who may edit, whose copy has pictures `p` and `q`, at the kernel's revision 0. */
function cardsPage(): Store {
  const p = picture('灯塔')
  const session = { document: { nodes: { p, q: { ...p, id: 'q' } }, edges: {} }, rev: 0, runs: [], principal: EDITS }
  return new Store(session as unknown as Session, { state: 'idle' })
}

it.each([
  ['one card by its name, and takes the deletion back', ['p'], 1, '已删除「图」', [[1, { step: 1 }]], []],
  ['several by how many', ['p', 'q'], 1, '已删除 2 张', [[1, { step: 1 }]], []],
  [
    'one card, and takes nothing back once a later step of the same name is the newest, as a cut',
    ['p'],
    2,
    '已删除「图」',
    [],
    [STEP_BY_STEP],
  ],
])('deleting cards says so with 撤销: %s', async (_, ids, newest, said, undos, told) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const undo = vi.spyOn(api, 'undo').mockResolvedValue({ ok: true, result: { label: '删除', kept: 0, nodes: [] }, rev: 3 } as never)
  const store = cardsPage()
  await removeCards(store, ids)
  const [notice, , action] = vi.mocked(toast).mock.calls[0] ?? []
  landed(store, newest, { undo: '删除', undoRev: newest })
  action?.run()
  await acted()
  expect({ sent: execute.mock.calls.map(([request]) => request), notice, undos: undo.mock.calls, told: toldAfter() }).toEqual({
    sent: [{ command: 'node.delete', args: { ids } }],
    notice: said,
    undos,
    told,
  })
})

it.each<[string, History, boolean]>([
  ['goes once a later step of the person’s is the newest, as a cut', { undo: '删除', undoRev: 2 }, true],
  ['goes once the person undoes it from the toolbar', {}, true],
  ['stays while what changes is no step of the person’s, as a run storing its results', DELETED, false],
])('the notice of a deletion %s', async (_, history, gone) => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  vi.mocked(toast).mockReturnValueOnce(7)
  const store = cardsPage()
  await removeCards(store, ['p'])
  vi.mocked(dismiss).mockClear()
  landed(store, 1, DELETED)
  landed(store, 2, history)
  expect(vi.mocked(dismiss).mock.calls).toEqual(gone ? [[7]] : [])
})

it('the notice of a deletion stays until the page has the deletion, as the history the page has is of before it till then', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const store = cardsPage()
  await removeCards(store, ['p'])
  vi.mocked(dismiss).mockClear()
  store.set({ onlyLiked: true })
  expect(dismiss).not.toHaveBeenCalled()
})

it.each([
  [
    'tries again once the page has what landed, when that was no step of the person’s',
    DELETED,
    [
      [1, { step: 1 }],
      [2, { step: 1 }],
    ],
    [],
  ],
  ['says to undo step by step when that was a step of the person’s', { undo: '删除', undoRev: 2 }, [[1, { step: 1 }]], [STEP_BY_STEP]],
])('撤销 on the notice of a deletion, refused as a change was on its way to the page, %s', async (_, history, undos, told) => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const store = cardsPage()
  await removeCards(store, ['p'])
  const [, , action] = vi.mocked(toast).mock.calls[0] ?? []
  landed(store, 1, DELETED)
  const undo = vi
    .spyOn(api, 'undo')
    .mockImplementationOnce(() => {
      landed(store, 2, history)
      return Promise.resolve({ ok: false, code: 'stale', message: '', rev: 2 })
    })
    .mockResolvedValueOnce({ ok: true, result: { label: '删除', kept: 0, nodes: [] }, rev: 3 })
  action?.run()
  await vi.waitFor(() => expect({ undos: undo.mock.calls, told: toldAfter() }).toEqual({ undos, told }))
})

it('撤销 on the notice of a deletion, clicked before the page has the deletion, waits for it and takes it back', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const undo = vi.spyOn(api, 'undo').mockResolvedValue({ ok: true, result: { label: '删除', kept: 0, nodes: [] }, rev: 3 } as never)
  const store = cardsPage()
  await removeCards(store, ['p'])
  const [, , action] = vi.mocked(toast).mock.calls[0] ?? []
  action?.run()
  landed(store, 1, DELETED)
  await vi.waitFor(() => expect({ undos: undo.mock.calls, told: toldAfter() }).toEqual({ undos: [[1, { step: 1 }]], told: [] }))
})

it('撤销 on the notice of a deletion, refused as stale three times as changes keep landing, stops and says to try again', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const store = cardsPage()
  await removeCards(store, ['p'])
  const [, , action] = vi.mocked(toast).mock.calls[0] ?? []
  landed(store, 1, DELETED)
  // Each try finds another change landed; the fifth goes through, which a page that tries on and on would reach.
  const stale = (baseRev: number | undefined) => {
    const rev = (baseRev ?? 0) + 1
    landed(store, rev, DELETED)
    return Promise.resolve({ ok: false as const, code: 'stale' as const, message: '', rev })
  }
  const undo = vi
    .spyOn(api, 'undo')
    .mockImplementationOnce(stale)
    .mockImplementationOnce(stale)
    .mockImplementationOnce(stale)
    .mockImplementationOnce(stale)
    .mockResolvedValue({ ok: true, result: { label: '删除', kept: 0, nodes: [] }, rev: 9 })
  action?.run()
  await vi.waitFor(() =>
    expect({ undos: undo.mock.calls.length, told: toldAfter() }).toEqual({ undos: 3, told: ['项目刚被改过，请再试一次'] }),
  )
})

it('撤销 on the notice of a deletion that the kernel refuses as it would take back another step says to undo step by step', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  vi.spyOn(api, 'undo').mockResolvedValue({ ok: false, code: 'other_step', message: '', rev: 1 })
  const store = cardsPage()
  await removeCards(store, ['p'])
  const [, , action] = vi.mocked(toast).mock.calls[0] ?? []
  landed(store, 1, DELETED)
  action?.run()
  await vi.waitFor(() => expect(toldAfter()).toEqual([STEP_BY_STEP]))
})

it('撤销 on the notice of a deletion, once the project is view-only for the person, says to ask the owner and takes nothing back', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  const undo = vi.spyOn(api, 'undo').mockResolvedValue({ ok: true, result: { label: '删除', kept: 0, nodes: [] }, rev: 3 } as never)
  const store = cardsPage()
  await removeCards(store, ['p'])
  const [, , action] = vi.mocked(toast).mock.calls[0] ?? []
  landed(store, 1, DELETED)
  store.set({ principal: { ...store.state.principal, scopes: ['view'] } })
  action?.run()
  await acted()
  expect({ undos: undo.mock.calls.length, told: toldAfter() }).toEqual({ undos: 0, told: ['仅查看：向所有者申请编辑'] })
})

it('删除这段 of a video’s clip says so in 段', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  await removeResult(withResults('ab', '', true), 'p', `${'a'.repeat(64)}.mp4`)
  expect(vi.mocked(toast).mock.calls[0]?.[0]).toBe('已删除这段结果')
})

it.each<[string, Error, unknown[]]>([
  [
    'in English says in Chinese it did not go through, its own words behind 详情',
    new TypeError('Failed to fetch'),
    ['操作未完成，请重试', 8000, undefined, 'Failed to fetch'],
  ],
  [
    'the shell’s, over Electron, says its sentence, what the system said behind 详情',
    new Error(
      `Error invoking remote method 'shell:reveal': Error: ${inFull(new Error('无法打开文件夹', { cause: new Error('EACCES: /a') }))}`,
    ),
    ['无法打开文件夹', 8000, undefined, 'EACCES: /a'],
  ],
  ['the kernel wrote in Chinese says it as it is', new Error('没有这个文件夹，请检查路径'), ['没有这个文件夹，请检查路径']],
  [
    'the kernel’s words beside the system’s says the first, the others behind 详情',
    new KernelError('unavailable', '无法移动项目：这个位置只能读，不能写入', { detail: "EROFS: read-only file system, rename '/a'" }),
    ['无法移动项目：这个位置只能读，不能写入', 8000, undefined, "EROFS: read-only file system, rename '/a'"],
  ],
])('a failed call whose error is %s', (_, error, said) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.spyOn(api, 'logPageError').mockResolvedValue(undefined)
  failed(error)
  expect(vi.mocked(toast).mock.calls).toEqual([said])
})

it('a call refused as the projects folder is gone says so once however often it is asked, with 更改文件夹, which opens the setting', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.mocked(toast).mockReturnValueOnce(7)
  const store = new Store({ runs: [], principal: { scopes: ['own'] } } as unknown as Session, { state: 'idle' })
  bindPage(store)
  const gone = new KernelError('folder-gone', '找不到项目文件夹「作品」')
  failed(gone)
  failed(gone)
  const [said, , action] = vi.mocked(toast).mock.calls[1] ?? []
  action?.run()
  expect({ said, offered: action?.label, replaced: vi.mocked(dismiss).mock.calls, open: store.state.place }).toEqual({
    said: '找不到项目文件夹「作品」',
    offered: '更改文件夹',
    replaced: [[7]],
    open: { place: 'settings', section: 'general', setting: 'projects', from: { place: 'canvas' } },
  })
})

/** A page whose token holds `scopes`, as `logPage` asks whether it may write the log. */
const pageWith = (scopes: Scope[]) => bindPage(new Store({ runs: [], principal: { scopes } } as unknown as Session, { state: 'idle' }))

it('a failed call whose error is in English puts its own words in 日志 under the page’s lines, from its toast, as a warning', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const logged = vi.spyOn(api, 'logPageError').mockResolvedValue(undefined)
  pageWith(['view', 'edit', 'run', 'own', 'admin'])
  failed(new TypeError('Failed to fetch'))
  expect(logged.mock.calls).toEqual([['toast', 'Failed to fetch', 'warn']])
})

it('a failed call on a page that may not read 日志 leaves the log alone, which would refuse its line', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const logged = vi.spyOn(api, 'logPageError').mockResolvedValue(undefined)
  pageWith(['view', 'edit', 'run', 'own'])
  failed(new TypeError('Failed to fetch'))
  expect(logged.mock.calls).toEqual([])
})

it('a failed call whose English error is longer than 日志 takes reaches it cut to fit, the cut marked', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const logged = vi.spyOn(api, 'logPageError').mockResolvedValue(undefined)
  pageWith(['view', 'edit', 'run', 'own', 'admin'])
  failed(new TypeError('x'.repeat(6000)))
  const [args] = logged.mock.calls
  expect({ taken: logsCalls.logPageError.args.safeParse(args).success, words: args?.[1] }).toEqual({
    taken: true,
    words: `${'x'.repeat(3999)}…`,
  })
})

/** A page on a film of two episodes with two cuts each, of which it has the first open. */
function filmPage(workspace: State['workspace']): Store {
  const { film } = readFilm({})
  const cuts = [emptyCut('cut-1'), emptyCut('cut-2')]
  const review = { id: 'n1', cutId: 'cut-2', created: 1, time: 0, text: '太暗', author: '', assignee: '', status: 'open' as const }
  const episodes = [
    { ...film.episodes[0]!, story: { title: '', script: '灯塔', shots: [{ ...SHOT, id: 's1' }] }, cuts, reviews: [review] },
    { ...emptyEpisode('two', '第 2 集'), story: { title: '', script: '夜', shots: [] }, cuts },
  ]
  const nodes = filmEdit(film, { ...film, episodes }, {}, 1).put.map(({ id, params }) => {
    return { id, type: filmPlace(id)!.type as string, position: { x: 0, y: 0 }, params: params as NodeRecord['params'] }
  })
  const card = picture('灯塔')
  nodes.push(card, { ...card, id: 'ofShot', params: { ...card.params, shotId: 's1' } })
  const document = { nodes: Object.fromEntries(nodes.map((node) => [node.id, node])), edges: {} }
  const session = { documentId: 'opening', document, rev: 1, history: {}, runs: [], principal: EDITS }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace })
  return store
}

const FIRST_OPEN: Opened = { cuts: {} }

type Page = State['workspace']
/** The page the person is on after, what is open there, and whether a toast tells of the change. */
type Seen = [Page, Opened, boolean]
const SHOT = { number: '', source: '', action: '灯塔', people: '', scene: '', sound: '', duration: '', references: '', imageIds: [] }

/** Has `travel` change the nodes to `to` in the document of `store`, at its revision 2, as the kernel answers it. */
function travels(store: Store, travel: 'undo' | 'redo', nodes: string[], to: (n: NodeRecord) => NodeRecord | undefined, history: History) {
  return vi.spyOn(api, travel).mockImplementationOnce(() => {
    const changes = nodes.map((id) => ({ table: 'nodes' as const, id, after: to(store.state.doc.nodes[id]!) }))
    store.update({ broadcast: { rev: 2, actor: 'user', command: travel, changes }, history })
    return Promise.resolve({ ok: true as const, result: { label: '改动', rev: 2, kept: 0, nodes }, rev: 2 })
  })
}
const params = (patch: object) => (n: NodeRecord) => ({ ...n, params: { ...n.params, ...patch } })
const gone = () => undefined

it.each<[string, Page, string[], (n: NodeRecord) => NodeRecord | undefined, Seen]>([
  ['a cut of another episode opens both', 'edit', ['cut/two/cut-2'], gone, ['edit', { episode: 'two', cuts: {} }, true]],
  [
    'the name of another episode’s cut, from the canvas, turns to 剪辑',
    'canvas',
    ['cut/two/cut-2'],
    params({ name: '预告片' }),
    ['edit', { episode: 'two', cuts: { two: 'cut-2' } }, true],
  ],
  [
    'the script of another episode opens that',
    'script',
    ['story/two'],
    params({ script: '海' }),
    ['script', { episode: 'two', cuts: {} }, true],
  ],
  [
    'a comment on another cut opens that',
    'edit',
    ['review/episode-1/n1'],
    params({ text: '太亮' }),
    ['edit', { episode: 'episode-1', cuts: { 'episode-1': 'cut-2' } }, true],
  ],
  [
    'what is open, among more, opens nothing else',
    'board',
    ['story/two', 'story/episode-1'],
    params({ shots: [{ ...SHOT, id: 's' }] }),
    ['board', FIRST_OPEN, false],
  ],
  [
    'shots, from the canvas, turns to 分镜',
    'canvas',
    ['story/episode-1'],
    params({ shots: [{ ...SHOT, id: 's' }] }),
    ['board', { episode: 'episode-1', cuts: {} }, true],
  ],
  [
    'the text of a script, from 分镜, turns to 剧本',
    'board',
    ['story/episode-1'],
    params({ script: '海' }),
    ['script', { episode: 'episode-1', cuts: {} }, true],
  ],
  [
    'shots stays on 剪辑, whose cut follows them',
    'edit',
    ['story/episode-1'],
    params({ shots: [{ ...SHOT, id: 's' }] }),
    ['edit', FIRST_OPEN, false],
  ],
  ['a card, from 剪辑, turns to the canvas', 'edit', ['p'], gone, ['canvas', FIRST_OPEN, true]],
  ['a line, from 分镜, turns to the canvas', 'board', [], gone, ['canvas', FIRST_OPEN, true]],
  ['a card and the script beside it stays on the canvas', 'canvas', ['story/two', 'p'], gone, ['canvas', FIRST_OPEN, false]],
  ['a shot’s picture stays on 分镜, which shows it', 'board', ['ofShot'], params({ name: '夜景' }), ['board', FIRST_OPEN, false]],
  [
    'where a shot’s picture lies turns to the canvas',
    'board',
    ['ofShot'],
    (n) => ({ ...n, position: { x: 9, y: 9 } }),
    ['canvas', FIRST_OPEN, true],
  ],
  ['what all episodes share opens nothing else', 'edit', ['entity/lin'], gone, ['edit', FIRST_OPEN, true]],
])('an undo or a redo of %s', async (_, workspace, nodes, to, [page, opened, isTold]) => {
  for (const [name, travel] of Object.entries({ undo, redo })) {
    vi.mocked(toast).mockClear()
    const store = filmPage(workspace)
    travels(store, name as 'undo', nodes, to, name === 'undo' ? { redo: '改动', redoRev: 2 } : { undo: '改动', undoRev: 2 })
    await travel(store)
    const [said, label] = name === 'undo' ? ['已撤销「改动」', '重做'] : ['已重做「改动」', '撤销']
    const told = vi.mocked(toast).mock.calls.map(([text, ms, action]) => [text, ms, action?.label])
    expect({ page: store.state.workspace, opened: store.state.opened, told }).toEqual({
      page,
      opened,
      told: isTold ? [[said, UNDO_MS, label]] : [],
    })
  }
})

it.each<[string, (store: Store) => void, Page]>([
  ['has turned to another page meanwhile', (store) => store.set({ workspace: 'edit' }), 'edit'],
  ['is in 设置', (store) => store.set({ place: { place: 'settings', section: 'general' } as State['place'] }), 'canvas'],
  ['is on the project page', (store) => store.set({ home: true }), 'canvas'],
])('an undo out of sight tells who %s, and leaves them there', async (_, moves, page) => {
  const store = filmPage('canvas')
  travels(store, 'undo', ['story/episode-1'], params({ script: '海' }), { redo: '改动', redoRev: 2 })
  const undoing = undo(store)
  moves(store)
  await undoing
  expect([store.state.workspace, vi.mocked(toast).mock.calls.map(([said]) => said)]).toEqual([page, ['已撤销「改动」']])
})

it.each<[string, Partial<State>]>([
  ['设置', { place: { place: 'settings', section: 'general' } as State['place'] }],
  ['the project page', { home: true }],
])('an undo of a card tells who has %s over the canvas', async (_, over) => {
  const store = filmPage('canvas')
  store.set(over)
  travels(store, 'undo', ['p'], params({ name: '夜景' }), { redo: '改动', redoRev: 2 })
  await undo(store)
  expect(vi.mocked(toast).mock.calls.map(([said]) => said)).toEqual(['已撤销「改动」'])
})

const lin = { id: 'entity/lin', type: 'entity', position: { x: 0, y: 0 } }
const LIN = { name: '林', kind: 'character', current: 'v1', created: 1 }
const looks = { id: 'v1', created: 1, notes: '', avoid: '', references: [], variant: '' }
it.each<[string, boolean, State['panels'], boolean]>([
  ['no shot there has it', false, {}, true],
  ['a shot there has it', true, {}, false],
  ['设定与素材 is open', false, { board: { left: true, right: false } }, false],
  ['设定与素材 stays visible in a narrow window with the old inspector saved', false, { board: { left: true, right: true } }, false],
])('an undo of a setting stays on 分镜, and tells of it unless it shows: %s', async (_, isUsed, panels, isTold) => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  const store = filmPage('board')
  const { nodes } = store.state.doc
  const shot = { id: 'shot/episode-1/s1', type: 'shot', position: { x: 0, y: 0 } }
  const has = { ...shot, params: { references: isUsed ? [{ entityId: 'lin', revisionId: 'v1' }] : [] } }
  const had = { ...lin, params: { ...LIN, revisions: [looks] } }
  store.set({ panels, doc: { nodes: { ...nodes, [lin.id]: had, [shot.id]: has }, edges: {} } })
  travels(store, 'undo', [lin.id], params({ name: '小林' }), { redo: '改动', redoRev: 2 })
  await undo(store)
  expect([store.state.workspace, vi.mocked(toast).mock.calls.length]).toEqual(['board', isTold ? 1 : 0])
})

/**
 * A page of `workspace` on the kernel's own bus, on whose first episode is shot `s1` and whose canvas has cards `p` and
 * `q`, `q` of that shot. What the bus tells the page waits while `hold`s, as on a slow connection.
 */
function onBus(workspace: Page) {
  const { nodes } = filmPage('canvas').state.doc
  const { ofShot, ...others } = nodes
  let made = 0
  const bus = new CommandBus([...builtinCommands, ...appCommands(() => null)], {
    newId: () => `new-${++made}`,
    onListenerError: (error) => {
      throw error
    },
    document: { nodes: { ...others, q: { ...ofShot!, id: 'q' } }, edges: {} },
  })
  keepWordsOnUndo(bus)
  const session = {
    documentId: 'opening',
    project: { dir: '/sea' },
    document: bus.document,
    rev: 0,
    history: {},
    runs: [],
    principal: EDITS,
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  store.set({ workspace })
  let held: (() => void)[] | undefined
  bus.subscribe((broadcast) => {
    const [undoRev, redoRev] = [bus.undoRevOf(undefined), bus.redoRevOf(undefined)]
    const history = { undo: bus.undoLabel, undoRev, redo: bus.redoLabel, redoRev } as History
    const tell = () => store.update({ broadcast, history })
    if (held) held.push(tell)
    else tell()
  })
  for (const way of ['undo', 'redo'] as const)
    vi.spyOn(api, way).mockImplementation((baseRev, options) =>
      Promise.resolve(bus[way]({ actor: 'user', ...(baseRev !== undefined && { baseRev }), ...options })),
    )
  vi.spyOn(api, 'execute').mockImplementation(({ command, args }) => Promise.resolve(bus.execute({ command, args, actor: 'user' })))
  const run = (command: string, args: unknown, actor: Actor = 'user') =>
    expect(bus.execute({ command, args, actor })).toMatchObject({ ok: true })
  return {
    store,
    bus,
    run,
    hold: () => void (held = []),
    release: () => {
      held?.forEach((tell) => tell())
      held = undefined
    },
    shots: () => readFilm(bus.document.nodes).film.episodes[0]!.story.shots.map(({ id }) => id),
    addShot: (id: string) => {
      const { film } = readFilm(bus.document.nodes)
      const [first] = film.episodes
      const story = { ...first!.story, shots: [...first!.story.shots, { ...SHOT, id }] }
      run('film.save', filmChange(bus.document, film, replaceEpisode(film, { ...first!, story }), NOTHING_OFFERED, 1))
    },
  }
}

it('重做 on the toast of an undo does no other step of the same name again, once an agent’s change has ended that one’s redo', async () => {
  const { store, bus, run } = onBus('canvas')
  run('node.delete', { ids: ['q'] })
  run('node.delete', { ids: ['p'] })
  await undo(store)
  // The card is of no shot of the episode open there, so its undo is told of.
  store.set({ workspace: 'script', opened: { episode: 'two', cuts: {} } })
  await undo(store)
  const action = vi.mocked(toast).mock.lastCall?.[2]
  expect(action?.label).toBe('重做')
  run('node.setParams', { id: 'q', params: { name: '夜景' } }, 'agent:s1')
  action?.run()
  const cards = () => ['p', 'q'].filter((id) => bus.document.nodes[id])
  await vi.waitFor(() => expect([cards(), vi.mocked(toast).mock.lastCall?.[0]]).toEqual([['p', 'q'], '之后又改过项目，未重做']))
})

it('撤销 on the toast of a redo takes that step back, though the app wrote to a card of its shot right after', async () => {
  const { store, bus, run, shots, addShot } = onBus('canvas')
  addShot('s2')
  addShot('s3')
  const { params } = bus.document.nodes['q']!
  // With no prompt of its own it says what the shot does, and so is written to as the shot goes and comes back.
  const says = { ...params, recipe: { ...(params.recipe as ImageParams['recipe'])!, prompt: '' }, shotId: 's2' }
  run('node.create', { type: IMAGE, position: { x: 900, y: 900 }, params: says }, 'agent:s1')
  await undo(store)
  await undo(store)
  store.set({ workspace: 'canvas' })
  const before = bus.rev
  await redo(store)
  expect([shots(), bus.rev - before]).toEqual([['s1', 's2'], 2])
  const action = vi.mocked(toast).mock.lastCall?.[2]
  expect(action?.label).toBe('撤销')
  action?.run()
  await vi.waitFor(() => expect(shots()).toEqual(['s1']))
})

it('重做 on the toast of an undo keeps the words still being typed on the card that its step deletes', async () => {
  const { store, bus, run } = onBus('script')
  store.set({ online: true })
  run('node.delete', { ids: ['p'] })
  await undo(store)
  const action = vi.mocked(toast).mock.lastCall?.[2]
  expect(action?.label).toBe('重做')
  setRecipe(store, 'p', { prompt: '雪夜的灯塔' })
  action?.run()
  await vi.waitFor(() => expect(vi.mocked(toast).mock.lastCall?.[0]).toBe('之后又改过项目，未重做'))
  expect(bus.document.nodes['p']?.params).toMatchObject({ recipe: { prompt: '雪夜的灯塔' } })
})

it('撤销 on the notice of a deletion from a list leaves the person on their page', async () => {
  const { store, bus } = onBus('edit')
  await removeCards(store, ['p'], undefined, true)
  vi.mocked(toast).mock.lastCall?.[2]?.run()
  await vi.waitFor(() => expect(bus.document.nodes['p']).toBeDefined())
  await store.settled()
  expect([store.state.workspace, toldAfter()]).toEqual(['edit', []])
})

it('重做 on the toast of an undo, whose answer is lost, does its step again once however often it is pressed', async () => {
  const { store, bus, run } = onBus('canvas')
  run('node.delete', { ids: ['q'] })
  run('node.delete', { ids: ['p'] })
  await undo(store)
  store.set({ home: true })
  await undo(store)
  const action = vi.mocked(toast).mock.lastCall?.[2]
  expect(action?.label).toBe('重做')
  const redoing = vi.spyOn(api, 'redo').mockImplementation((_, options) => {
    bus.redo({ actor: 'user', ...options })
    return Promise.reject(new Error('offline'))
  })
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  vi.mocked(toast).mockClear()
  action?.run()
  action?.run()
  await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(2))
  expect([redoing.mock.calls.length, ['p', 'q'].filter((id) => bus.document.nodes[id])]).toEqual([1, ['p']])
})

it.each<[string, (store: Store) => Promise<unknown>]>([
  ['an agent’s task', (store) => undoTask(store, { task: 't1', all: true })],
  ['one card of it', (store) => undoTask(store, { task: 't1', cards: ['p'] })],
  ['a step in 活动', (store) => undoStep(store, 1)],
])('undoing %s from its list leaves the person on their page, with no toast of what the list says', async (_, undoing) => {
  const store = filmPage('edit')
  store.set({ history: { undo: '改动', undoRev: 1 } })
  const outcome = { ok: true as const, result: { label: '改动', rev: 2, kept: 0, nodes: ['p'] }, rev: 2 }
  const answers = () => {
    landed(store, 2, {})
    return Promise.resolve(outcome)
  }
  vi.spyOn(api, 'undo').mockImplementation(answers)
  vi.spyOn(api, 'undoTask').mockImplementation(answers)
  await undoing(store)
  expect([store.state.rev, store.state.workspace, vi.mocked(toast).mock.calls]).toEqual([2, 'edit', []])
})

it('an undo of a change of a shot’s picture that had not reached the page stays on 分镜 and tells of it', async () => {
  const { store, run, hold, release } = onBus('board')
  hold()
  run('node.setParams', { id: 'q', params: { name: '夜景' } })
  const undoing = undo(store)
  await vi.waitFor(() => expect(api.undo).toHaveBeenCalled())
  release()
  await undoing
  expect([store.state.workspace, vi.mocked(toast).mock.lastCall?.[0]]).toEqual(['board', '已撤销「修改」'])
})

it('an undo out of sight that kept later changes says it all in one toast', async () => {
  const store = filmPage('canvas')
  vi.spyOn(api, 'undo').mockResolvedValue({ ok: true, result: { label: '改动', kept: 1, nodes: ['story/episode-1'] }, rev: 1 })
  await undo(store)
  const told = vi.mocked(toast).mock.calls.map(([said]) => said)
  expect([store.state.workspace, told]).toEqual(['script', ['已撤销「改动」，之后改过的 1 处保留']])
})

/** The toast of an undo out of sight, which left the step it took back, at revision 2, as the next to redo. */
async function undoneOutOfSight() {
  const store = filmPage('canvas')
  travels(store, 'undo', ['story/episode-1'], params({ script: '海' }), next)
  vi.mocked(toast).mockReturnValueOnce(7)
  await undo(store)
  // The notice of the test before this one gave way to it.
  vi.mocked(dismiss).mockClear()
  const redoing = vi
    .spyOn(api, 'redo')
    .mockResolvedValue({ ok: true, result: { label: '改动', rev: 9, kept: 0, nodes: ['story/episode-1'] }, rev: 9 })
  return { store, redoing, action: vi.mocked(toast).mock.calls[0]?.[2] }
}
const next = { undo: '移动', undoRev: 1, redo: '改动', redoRev: 2 }

it.each<[string, History, number[], boolean]>([
  ['does the step again after someone else’s change', next, [3], false],
  ['is gone once the person has done something else', { undo: '改名', undoRev: 3 }, [], true],
  ['is gone once another step of the same name is the one to redo', { ...next, redoRev: 3 }, [], true],
])('重做 on the toast of an undo %s', async (_, history, sent, isGone) => {
  const { store, redoing, action } = await undoneOutOfSight()
  landed(store, 3, history)
  expect(vi.mocked(dismiss).mock.calls).toEqual(isGone ? [[7]] : [])
  if (!isGone) action?.run()
  await acted()
  expect(redoing.mock.calls).toEqual(sent.map((baseRev) => [baseRev, { step: 2 }]))
})

it('重做 on the toast of an undo takes no other step where the person’s own was still on its way to the page', async () => {
  const { store, redoing, action } = await undoneOutOfSight()
  redoing.mockImplementationOnce(() => {
    landed(store, 3, { undo: '改名', undoRev: 3, redo: '改名', redoRev: 1 })
    return Promise.resolve({ ok: false, code: 'stale', message: '', rev: 3 })
  })
  action?.run()
  await vi.waitFor(() => expect(toldAfter()).toEqual(['之后又改过项目，未重做']))
  expect(redoing).toHaveBeenCalledOnce()
})

it('撤销 on the toast of a redo takes back that step and no later one', async () => {
  const store = filmPage('canvas')
  travels(store, 'redo', ['story/episode-1'], params({ script: '海' }), { undo: '改动', undoRev: 2 })
  await redo(store)
  const undoing = vi.spyOn(api, 'undo').mockResolvedValue({ ok: false, code: 'declined', message: '', rev: 2 })
  const action = vi.mocked(toast).mock.calls[0]?.[2]
  action?.run()
  await acted()
  landed(store, 3, { undo: '改动', undoRev: 3 })
  action?.run()
  await acted()
  expect(undoing.mock.calls).toEqual([[2, { step: 2 }]])
})

it.each([
  ['撤销', 'undo', undo],
  ['撤销', 'undoTask', (store: Store) => undoTask(store, { task: 't1' })],
  ['重做', 'redo', redo],
] as const)('%s waits for what is still being saved, and %s takes no older step for what cannot be', async (name, call, travel) => {
  const sent = vi.spyOn(api, call).mockResolvedValue({ ok: false, code: 'declined', message: '', rev: 1 })
  let words: string | undefined = '剪辑「粗剪」：未连接'
  onTestFinished(register({ left: () => words, save: () => Promise.resolve(false) }))
  await travel(withResults('a'))
  expect([sent.mock.calls.length, vi.mocked(toast).mock.lastCall]).toEqual([0, [`剪辑「粗剪」：未连接，未${name}`]])
  words = undefined
  await travel(withResults('a'))
  expect(sent).toHaveBeenCalledOnce()
})

const begun = { order: 1, since: undefined }
const arriving = { key: 'k', name: '海面', rect: { x: 0, y: 0, w: 1, h: 1 }, begun }
const adding = {
  key: 'k',
  begun,
  asks: { command: 'node.create', args: {}, id: 'r' },
  node: { id: 'k', type: TEXT, position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '' } },
}
const refused = { message: '磁盘空间不足', retry: () => undefined }
it.each<[string, Partial<State>, Partial<State>, string[]]>([
  ['a file comes in, once it has', { arriving: [arriving] }, { arriving: [] }, []],
  [
    'a file does not come in: nothing',
    { arriving: [arriving] },
    { arriving: [{ ...arriving, notMade: refused }] },
    ['海面：未导入，未撤销'],
  ],
  ['a closed text is taken off, once it is', { added: [{ ...adding, node: undefined, closing: '提示词片段 1' }] }, { added: [] }, []],
  ['a new text is made, once it is', { added: [adding] }, { added: [{ ...adding, id: 't', node: undefined }] }, []],
  ['a new text is not made: nothing', { added: [adding] }, { added: [{ ...adding, notMade: refused }] }, ['提示词片段 1：未保存，未撤销']],
])('撤销 pressed while %s is undone', async (_, before, after, said) => {
  const session = { document: { nodes: {}, edges: {} }, rev: 0, history: {}, runs: [], principal: EDITS }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const undoing = vi.spyOn(api, 'undo').mockResolvedValue({ ok: false, code: 'nothing_to_undo', message: '', rev: 0 })
  store.set(before)
  const pressed = undo(store)
  // All it does by itself, it has done by the next task.
  await new Promise((resolve) => setTimeout(resolve))
  const early = undoing.mock.calls.length
  store.set(after)
  await pressed
  expect([early, undoing.mock.calls.length, vi.mocked(toast).mock.calls.map(([text]) => text)]).toEqual([0, said.length ? 0 : 1, said])
})

it('撤销 pressed after a file did not come in takes back the step before it', async () => {
  const session = { document: { nodes: {}, edges: {} }, rev: 0, history: {}, runs: [], principal: EDITS }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const undoing = vi.spyOn(api, 'undo').mockResolvedValue({ ok: false, code: 'nothing_to_undo', message: '', rev: 0 })
  store.set({ arriving: [{ ...arriving, notMade: refused }] })
  await undo(store)
  expect(undoing).toHaveBeenCalledTimes(1)
})

it.each<[string, Partial<Arriving>, number, Added[]?]>([
  ['read, and a step was taken since, undoes that step at once', {}, 1],
  ['read, and a text was added after a step taken since, waits for the text', {}, 0, [{ ...adding, begun: { order: 2, since: 4 } }]],
  ['read, and the step taken since was undone, waits for the file', { begun: { order: 1, since: 4 } }, 0],
  ['put on the canvas after a step taken since waits for the file, which is the newest', { asked: true }, 0],
])('撤销 pressed while a file is being %s', async (_, patch, undoes, added = []) => {
  const session = { document: { nodes: {}, edges: {} }, rev: 4, history: { undoRev: 4 }, runs: [], principal: EDITS }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const undoing = vi.spyOn(api, 'undo').mockResolvedValue({ ok: false, code: 'nothing_to_undo', message: '', rev: 0 })
  store.set({ arriving: [{ ...arriving, ...patch }], added })
  const pressed = undo(store)
  await new Promise((resolve) => setTimeout(resolve))
  expect(undoing).toHaveBeenCalledTimes(undoes)
  store.set({ arriving: [], added: [] })
  await pressed
})

it.each([
  [
    'names the cards it kept beside what it took back',
    { ok: true as const, rev: 1, result: { label: '换成夜景', kept: 0, nodes: [], held: ['p'] } },
    ['已撤销「换成夜景」，保留了 1 张新图', UNDO_MS, { label: '删除', run: expect.any(Function) as () => void }],
  ],
  [
    'says why nothing went back where all it made is kept',
    { ok: false as const, code: 'conflict' as const, message: '', rev: 1, label: '换成夜景', held: ['p'] },
    ['没有撤销「换成夜景」：卡片有生成的图片或正在生成，已保留'],
  ],
  [
    'does not offer to delete a frame it kept',
    { ok: true as const, rev: 1, result: { label: '生成画面', kept: 0, nodes: [], held: ['f'] } },
    ['已撤销「生成画面」，画框里还有卡片，已保留'],
  ],
])('撤销 of an agent’s step %s', async (_, outcome, said) => {
  vi.spyOn(api, 'undoTask').mockResolvedValue(outcome)
  const store = withResults('a')
  const frame = { id: 'f', type: 'frame', position: { x: 0, y: 0 }, params: { name: '夜航', w: 900, h: 900, collapsed: false } }
  store.set({ doc: { ...store.state.doc, nodes: { ...store.state.doc.nodes, f: frame } } })
  await undoTask(store, { task: 't1' })
  expect(vi.mocked(toast).mock.lastCall).toEqual(said)
})

it.each([
  ['deletes them as one step', 'd', [{ command: 'node.delete', args: { ids: ['p'] } }]],
  ['does nothing in another project', 'e', []],
])('删除 beside the new pictures that 全部撤销 kept %s', async (_, documentId, sent) => {
  const result = { label: '换成夜景', kept: 0, nodes: [], held: ['p'] }
  vi.spyOn(api, 'undoTask').mockResolvedValue({ ok: true, rev: 1, result })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 2, result: null })
  execute.mockClear()
  const store = withResults('a')
  store.set({ documentId: 'd' })
  await undoTask(store, { task: 't1', all: true })
  const action = vi.mocked(toast).mock.lastCall?.[2]
  store.set({ documentId })
  action?.run()
  expect(execute.mock.calls.map(([request]) => request)).toEqual(sent)
})

it('删除 beside the kept new pictures deletes those that are left where one is gone since', async () => {
  const result = { label: '换成夜景', kept: 0, nodes: [], held: ['p', 'q'] }
  vi.spyOn(api, 'undoTask').mockResolvedValue({ ok: true, rev: 1, result })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 2, result: null })
  execute.mockClear()
  const store = cardsPage()
  await undoTask(store, { task: 't1', all: true })
  const { doc } = store.state
  store.set({ doc: { ...doc, nodes: { q: doc.nodes['q']! } } })
  vi.mocked(toast).mock.lastCall?.[2]?.run()
  expect(execute.mock.calls.map(([request]) => request)).toEqual([{ command: 'node.delete', args: { ids: ['q'] } }])
})

it.each([
  [['p', 'q'], { ids: ['q'], unsure: false, mine: true }, '已删除 2 张，含你改过的 1 张'],
  [['p', 'q'], { ids: ['p', 'q'], unsure: false, mine: false }, '已删除 2 张，含之后改过的 2 张'],
  [['p', 'q'], { ids: ['q'], unsure: true, mine: true }, '已删除 2 张，含你改过的卡片'],
  [['p', 'q'], { ids: [], unsure: true, mine: false }, '已删除 2 张，含之后改过的卡片'],
  [['p', 'q'], { ids: [], unsure: false, mine: true }, '已删除 2 张'],
  [['p'], { ids: ['p'], unsure: false, mine: true }, '已删除「图」，含你之后的修改'],
])('the notice of a deletion of %j says what of them was edited: %j', async (ids, edited, said) => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, result: null, rev: 1 })
  await removeCards(cardsPage(), ids, edited)
  expect(vi.mocked(toast).mock.lastCall).toMatchObject([said, UNDO_MS, { label: '撤销' }])
})

it.each([
  ['whose way back', {}, '已撤销小派的「加了 3 张图」'],
  ['what stays', { held: ['p'], paid: true }, '已撤销小派的「加了 3 张图」，保留了 1 张新图，花费不退'],
])('an undo of a turn of 小派 says so in sight too, with %s', async (_, more, said) => {
  const store = filmPage('canvas')
  const result = { label: '小派：加了 3 张图', turn: 't1', rev: 2, kept: 0, nodes: ['p'], ...more }
  vi.spyOn(api, 'undo').mockResolvedValue({ ok: true, rev: 2, result } as never)
  await undo(store)
  expect(vi.mocked(toast).mock.calls).toEqual([[said, UNDO_MS, { label: '重做', run: expect.any(Function) as () => void }]])
})

it('撤销 says of a card kept while its picture is being made only that', async () => {
  const result = { label: '换成夜景', kept: 0, nodes: [], held: ['p'] }
  vi.spyOn(api, 'undoTask').mockResolvedValue({ ok: true, rev: 1, result })
  const store = withResults('a')
  store.set({ runs: new Map([['p', { node: 'p', state: 'running' } as never]]) })
  await undoTask(store, { task: 't1' })
  expect(vi.mocked(toast).mock.lastCall).toEqual(['已撤销「换成夜景」，1 张卡片正在生成，已保留'])
})

it('撤销 of one card says it was of that card, not of the whole task', async () => {
  const result = { label: '把三张改成雪天', kept: 1, nodes: [] }
  vi.spyOn(api, 'undoTask').mockResolvedValue({ ok: true, rev: 1, result })
  await undoTask(withResults('a'), { task: 't1', cards: ['p'] })
  expect(vi.mocked(toast).mock.lastCall).toEqual(['已撤销对「图」的修改，之后改过的 1 处保留'])
})

const keptAll = { ok: false as const, code: 'conflict' as const, message: '', rev: 1, label: '换成夜景' }
it.each([
  ['goes back', { ok: true as const, rev: 1, result: { label: '换成夜景', kept: 1, nodes: [] } }, 1],
  ['has nothing else to go back', keptAll, 1],
  ['was refused', { ...keptAll, code: 'denied' as const }, 0],
  ['came after another change', { ...keptAll, code: 'stale' as const }, 0],
  ['has no answer', new Error('offline'), 0],
])('remembers that the person kept later changes to a card where the undo %s: %#', async (_, outcome, kept) => {
  vi.spyOn(api, 'undoTask').mockImplementation(async () => {
    if (outcome instanceof Error) throw outcome
    return outcome
  })
  const store = withResults('a')
  await undoTask(store, { task: 't1', cards: ['p'], edited: { choice: 'keep', rev: 1 } })
  expect(store.state.keptCards.size).toBe(kept)
})

it('undo of 撤销 of an agent’s task says that it brought that back, with what was kept of it no longer told', async () => {
  const result = { label: '换成夜景', kept: 0, nodes: [], restored: true }
  vi.spyOn(api, 'undo').mockResolvedValue({ ok: true, rev: 1, result })
  const store = withResults('a')
  store.set({ keptCards: new Map([['t1', ['p']]]) })
  await undo(store)
  expect([vi.mocked(toast).mock.lastCall, store.state.keptCards.size]).toEqual([['已恢复「换成夜景」'], 0])
})
