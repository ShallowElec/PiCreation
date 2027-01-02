import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { builtinCommands, CommandBus, type NodeRecord } from '@picreation/core'
import { expect, it, onTestFinished } from 'vitest'
import { appCommands } from './commands'
import { createKernel } from './kernel'
import { learningEvidence, learningText } from './learningEvidence'
import type { Request } from './shared/api'
import { actorOf, type Principal } from './shared/auth'
import { filmId, FIRST_CUT } from './shared/film'
import { neutralGrade } from './shared/finish'
import { defaultRecipe, IMAGE, NOTHING_OFFERED, type Result } from './shared/image'
import type { CallContext } from './shared/rpc'
import { storyShot } from './shared/shotTable'
import { boardClips, emptyCut } from './shared/timeline'

const person: Principal = { id: 'one', kind: 'person', name: '导演', scopes: ['edit'], createdAt: 0, expiresAt: null }
const page = { principal: person, client: 'tab' }
const wide = { asset: `${'a'.repeat(64)}.png`, width: 960, height: 540 }
const tall = { asset: `${'b'.repeat(64)}.mp4`, kind: 'video', width: 540, height: 960 } as const
const recipe = defaultRecipe({ model: 'm', tier: 'high', width: 512, height: 512, count: 1 }, NOTHING_OFFERED, 'private prompt')
const picture = (id: string, results: Result[] = []): NodeRecord => ({
  id,
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { recipe, results, current: 0, size: 256, name: 'private name' },
})

function edits(...nodes: NodeRecord[]) {
  const bus = new CommandBus([...builtinCommands, ...appCommands(() => null)], {
    newId: () => 'next',
    document: { nodes: Object.fromEntries(nodes.map((node) => [node.id, node])), edges: {} },
    onListenerError(error) {
      throw error
    },
  })
  return (request: Request, caller: CallContext = page) => {
    const before = bus.document
    const result = bus.execute({ ...request, actor: actorOf(caller.principal) })
    if (!result.ok) throw new Error(result.message)
    return learningEvidence(caller, request, before, bus.document)
  }
}

const like = (id: string, index = 0, liked = true) => ({ command: 'image.like', args: { items: [{ id, index }], liked } })
const size = (id: string, fields: object) => ({ command: 'image.setRecipe', args: { id, recipe: fields } })

it('takes the newly liked result, not the displayed one or its recipe, without retaining any private fields', () => {
  const edit = edits(picture('private card', [wide, tall]))
  const choice = edit(like('private card', 1))
  expect(choice).toEqual({ id: 'aspect-portrait', text: '偏爱竖版画面', sample: expect.stringMatching(/^[0-9a-f]{64}$/) })
  expect(choice?.sample).not.toBe(tall.asset.slice(0, 64))
  expect(edit(like('private card', 1))).toBeUndefined()
  expect(edit(like('private card', 1, false))).toBeUndefined()
  expect(edit(like('private card', 1))).toEqual(choice)
  expect(edit(like('private card'))?.sample).not.toBe(choice?.sample)
})

it('counts a selection as one choice and rejects a mixture of different formats', () => {
  const group = (ids: string[]) => ({ command: 'image.like', args: { items: ids.map((id) => ({ id, index: 0 })), liked: true } })
  const cards = [picture('a', [wide]), picture('b', [{ ...wide, asset: `${'c'.repeat(64)}.png` }])]
  const one = edits(...cards)(group(['a', 'b']))
  expect(one).toMatchObject({ id: 'aspect-landscape', text: '偏爱横版画面' })
  expect(edits(...cards)(group(['b', 'a']))).toEqual(one)
  expect(edits(...cards, picture('c', [tall]))(group(['a', 'c']))).toBeUndefined()
})

it('does not infer a format from a sound strip or the settings assigned during a model change', () => {
  const edit = edits(picture('a', [{ ...wide, kind: 'audio', asset: `${'c'.repeat(64)}.wav` }]))
  expect(edit(like('a'))).toBeUndefined()
  expect(edit(size('a', { model: 'other', width: 960, height: 540 }))).toBeUndefined()
  expect(edit(size('a', { width: 1920, height: 1080 }))).toBeUndefined()
})

it('shares a sample across a drag and across copies of the same picture but distinguishes different blank cards', () => {
  const edit = edits(picture('a', [wide]), picture('copy', [wide]), picture('b'), picture('c'))
  const changed = edit(size('a', { height: 960 }))
  expect(changed).toMatchObject({ id: 'aspect-portrait' })
  expect(edit(size('copy', { height: 960 }))).toEqual(changed)
  expect(edit(size('a', { height: 512 }))).toMatchObject({ id: 'aspect-square', sample: changed?.sample })
  const items = ['b', 'c'].map((id) => ({ id, recipe: { width: 768 } }))
  expect(edit({ command: 'image.setRecipes', args: { items } })).toMatchObject({ id: 'aspect-landscape' })
  expect(edit(size('b', { height: 960 }))?.sample).not.toBe(edit(size('c', { height: 960 }))?.sample)
})

it('ignores a retried command even when the earlier change has since been replaced', () => {
  const edit = edits(picture('p'))
  const first = { ...size('p', { width: 640 }), id: 'once' }
  expect(edit(first)).toMatchObject({ id: 'aspect-landscape' })
  edit(size('p', { width: 512 }))
  expect(edit(first)).toBeUndefined()
})

it.each(['agent:builtin', 'plugin:other', 'system'] as const)('does not attribute an edit by %s to the person it acts for', (actor) => {
  const edit = edits(picture('p', [wide]))
  expect(edit(like('p'), { principal: { ...person, acting: { actor } } })).toBeUndefined()
})

it('ignores external agents and generated results even when those results already have a like', () => {
  const edit = edits(picture('p', [wide]))
  expect(edit(like('p'), { principal: { ...person, kind: 'agent' } })).toBeUndefined()
  expect(edit({ command: 'node.setParams', args: { id: 'p', params: { results: [{ ...tall, liked: true }] } } })).toBeUndefined()
})

it('uses applied tone changes, not a draft, a reset, or a similarly named plugin field', () => {
  const edit = edits(picture('p', [wide]))
  const tone = (saturation: number, on = true) => ({
    kind: 'picreation.steps-basic:tone',
    version: 1,
    id: 'tone',
    on,
    settings: { brightness: 0, contrast: 0, saturation },
  })
  const put = (step: ReturnType<typeof tone>) => edit({ command: 'image.putStep', args: { id: 'p', after: null, step } })
  const adjust = (value: number) => edit({ command: 'image.setSteps', args: { id: 'p', steps: [tone(value)] } })
  expect(put(tone(-0.2, false))).toBeUndefined()
  const low = put(tone(-0.2))
  expect(low).toMatchObject({ id: 'saturation-low', text: '偏爱低饱和度的画面' })
  expect(adjust(-0.35)).toEqual(low)
  expect(adjust(0)).toBeUndefined()
  expect(adjust(0.1)).toMatchObject({ id: 'saturation-high', sample: low?.sample })
  expect(put({ ...tone(-1), id: 'other', kind: 'other.plugin:tone' })).toBeUndefined()
})

it('recognises the same saturation choice on a timeline clip without counting a replacement source', () => {
  const { id: _cut, ...cut } = emptyCut('v1')
  const id = 'cut/episode-1/v1'
  const save = (asset: string, saturation: number) => {
    const source = { kind: 'image', asset, name: 'private source' }
    const clip = {
      id: 'clip',
      source,
      grade: { ...neutralGrade, saturation },
      frames: 24,
      speed: 1,
      fit: 'cover',
      transition: 'cut',
      transitionFrames: 0,
      volume: 1,
    }
    return { command: 'film.save', args: { put: [{ id, params: { ...cut, created: 0, clips: [clip] } }], remove: [] } }
  }
  const edit = edits(picture('p', [wide]))
  expect(edit(save(wide.asset, 1))).toBeUndefined()
  expect(edit(save(wide.asset, 0.75))).toMatchObject({ id: 'saturation-low' })
  expect(edit(save(`${'d'.repeat(64)}.png`, 1.25))).toBeUndefined()
})

it('counts the picture a clip follows, including the first grade on the implicit storyboard cut', () => {
  const card = (id: string, result: Result) => {
    const node = picture(id, [result])
    return { ...node, params: { ...node.params, shotId: id } }
  }
  const edit = edits(card('a', wide), card('b', tall))
  const save = (id: string, params: object) => edit({ command: 'film.save', args: { put: [{ id, params }], remove: [] } })
  const shots = [storyShot('a'), storyShot('b')]
  save(filmId('story', 'episode-1'), { title: '', script: '', shots })
  const board = shots.map(({ id }) => ({ id, frames: 24 }))
  const { id, ...cut } = emptyCut(FIRST_CUT)
  const grade = (first: number, second: number, shotId = 'a') => {
    const clips = boardClips(board).map((clip, i) => ({
      ...clip,
      shotId: i ? 'b' : shotId,
      grade: { ...neutralGrade, saturation: i ? second : first },
    }))
    return save(filmId('cut', 'episode-1', id), { ...cut, board, clips, created: 0 })
  }
  const a = edit(like('a'))
  const b = edit(like('b'))
  expect(grade(0.8, 1)).toMatchObject({ id: 'saturation-low', sample: a?.sample })
  expect(grade(0.8, 0.7)).toMatchObject({ id: 'saturation-low', sample: b?.sample })
  expect(grade(0.5, 0.7, 'b')).toBeUndefined()
})

it('keeps the fifth choice when the page switches projects as soon as the edit succeeds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-learning-edits-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.0' })
  onTestFinished(async () => {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })
  const { documentId, project } = await kernel.session()
  await kernel.agentLearn(documentId, 0, { op: 'enable', enabled: true })
  const { type, position, params } = picture('blank')
  for (let i = 0; i < 5; i++) {
    const created = await kernel.execute({ command: 'node.create', args: { type, position, params } })
    if (!created.ok) throw new Error(created.message)
    const changed = await kernel.execute(size((created.result as { id: string }).id, { width: 768 }))
    if (!changed.ok) throw new Error(changed.message)
  }
  await kernel.newProject()
  await kernel.openProject(project.dir)
  const state = await kernel.agentLearning((await kernel.session()).documentId)
  expect(state.suggestions).toEqual([{ id: 'aspect-landscape', text: '偏爱横版画面', count: 5 }])
  expect(state.entries).toEqual([])
})

it.each(['__proto__', 'toString', 'private words', 'aspect-unknown'])('never treats %s as approved suggestion text', (id) => {
  expect(learningText(id)).toBeUndefined()
})
