import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIVITY, Activity } from './activity'
import { takeLock } from './lock'
import { OwnActivity } from './ownActivity'
import { createKernel, type Kernel } from './kernel'
import { shownSaid } from './said'
import type { ActivityEntry } from './shared/activity'
import { filmEdit, readFilm, type Entity } from './shared/film'
import { storedCut } from './shared/followCut'
import { defaultRecipe, IMAGE } from './shared/image'
import { TEXT } from './shared/text'
import { emptyShot } from './shared/shotTable'
import { pictureClip } from './shared/assemble'
import { emptyCut } from './shared/timeline'

const entry = (id: string, more: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id,
  at: 1,
  kind: 'tool',
  actor: 'external:a',
  title: '移动',
  outcome: 'done',
  ...more,
})

let dir: string
let file: string
let warned: string[]
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-activity-'))
  file = join(dir, 'agent', 'activity.jsonl')
  warned = []
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const open = (limit?: number) =>
  Activity.open(file, { cut: (text) => shownSaid(text, []), warn: (message) => warned.push(message), ...(limit ? { limit } : {}) })
const listed = (activity: Activity) => activity.list(500).entries

describe('Activity', () => {
  it('shows a call the app died in the middle of as unfinished, once it is opened again', async () => {
    const activity = await open()
    const { outcome: _, ...began } = entry('a')
    activity.begin(began)
    await activity.saved()
    expect(listed(activity)[0]?.outcome).toBe('running')
    expect(listed(await open())[0]?.outcome).toBe('unfinished')
  })

  it('still knows what let a call through unasked, once it is opened again', async () => {
    const activity = await open()
    activity.add({ ...entry('a'), within: 'allowance' })
    await activity.saved()
    expect(listed(await open())[0]?.within).toBe('allowance')
  })

  it('drops the torn last line a crash left and skips a damaged one, keeping every other entry', async () => {
    await mkdir(join(dir, 'agent'))
    await writeFile(file, `${JSON.stringify(entry('a'))}\nnot json\n${JSON.stringify(entry('b'))}\n{"id":"c","at`)
    const activity = await open()
    activity.add(entry('d'))
    await activity.saved()
    expect(listed(await open()).map((e) => e.id)).toEqual(['d', 'b', 'a'])
    expect(warned.join()).toContain('line 2')
  })

  it('stays under its limit: the newest entries whole, older ones without details, the oldest gone', async () => {
    const limit = 40_000
    const activity = await open(limit)
    const details = { changes: [{ field: 'recipe.prompt', after: { text: '灯塔'.repeat(40) } }] }
    for (let i = 0; i < 400; i++) activity.add(entry(`e${i}`, details))
    await activity.saved()
    expect((await stat(file)).size).toBeLessThanOrEqual(limit)
    const kept = listed(await open(limit))
    expect(kept[0]).toEqual(entry('e399', details))
    expect(kept.at(-1)).toMatchObject({ title: '移动', outcome: 'done' })
    expect(kept.at(-1)).not.toHaveProperty('changes')
    expect(kept.length).toBeLessThan(400)
    expect(listed(activity)).toEqual(kept)
  })

  it('cuts the long texts of older entries short before it leaves their details out', async () => {
    const limit = 100_000
    const activity = await open(limit)
    const details = { changes: [{ field: 'recipe.prompt', after: { text: '海'.repeat(1990) } }] }
    for (let i = 0; i < 60; i++) activity.add(entry(`e${i}`, details))
    await activity.saved()
    const lengths = listed(await open(limit)).map((e) => {
      const [value] = (e.changes ?? []).map(({ after }) => after)
      return value && 'text' in value ? value.text.length : undefined
    })
    expect(lengths[0]).toBe(1990)
    expect(lengths).toContain(161)
  })

  it('pages back from an entry to the ones before it', async () => {
    const activity = await open()
    for (const id of ['a', 'b', 'c']) activity.add(entry(id))
    const first = activity.list(2)
    expect([first.entries.map((e) => e.id), first.more]).toEqual([['c', 'b'], true])
    const rest = activity.list(2, 'b')
    expect([rest.entries.map((e) => e.id), rest.more]).toEqual([['a'], false])
    await activity.saved()
  })
})

it('waits for another kernel that writes the same person’s activity, and keeps what both wrote', async () => {
  const mine = () =>
    new OwnActivity({
      cut: (text) => text,
      warn: (message) => warned.push(message),
      file: () => file,
      heard: () => undefined,
      shared: true,
    })
  const [one, other] = [mine(), mine()]
  await one.record(undefined, [one.change('sky', false, true)])
  await one.saved()
  const free = await takeLock(`${file}.lock`)
  await other.record(undefined, [other.change('still', false, true)])
  const saved = other.saved()
  expect(await readFile(file, 'utf8')).not.toContain('still')
  await free()
  await saved
  expect((await one.list('owner', { limit: 9 })).entries.map((e) => e.changes?.[0]?.field)).toEqual(['still', 'sky'])
  expect(warned).toEqual([])
})

describe('what a person does', () => {
  let kernel: Kernel
  beforeEach(async () => {
    for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {})
    kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '0.1.0' })
  })
  afterEach(async () => {
    await kernel.close()
    vi.restoreAllMocks()
  })
  const ask = { limit: 200 }
  const recipe = defaultRecipe({ model: 'm', tier: 'high', width: 64, height: 64, count: 1 }, { models: [], backends: [] }, '')
  const entries = async () => (await kernel.activity(ask)).entries
  const write = async (command: string, args: unknown, visit?: string) => {
    const outcome = await kernel.execute({ command, args, ...(visit ? { visit } : {}) })
    if (!outcome.ok) throw new Error(outcome.message)
    return outcome.result as { id: string }
  }
  const addText = () => write('node.create', { type: TEXT, position: { x: 0, y: 0 }, params: { name: '片段 1', text: '水彩' } })

  it('is one entry for one visit to a field, from the words before it to those after', async () => {
    const { id } = await addText()
    for (const text of ['水彩画', '水彩画，夜']) await write('node.setParams', { id, params: { text } }, 'v1')
    const [edit, made, ...others] = await entries()
    expect(others).toEqual([])
    expect(made).toMatchObject({ kind: 'edit', title: '添加卡片', targets: [{ id, name: '片段 1' }] })
    expect(edit).toMatchObject({
      outcome: 'done',
      changes: [{ node: id, field: 'text', before: { text: '水彩' }, after: { text: '水彩画，夜' } }],
    })
  })

  it('says by name which of the film’s settings a picture goes by, and of one on its newer version that it changed', async () => {
    const entity = (id: string, name: string, current: string): Entity => ({
      id,
      name,
      kind: 'character',
      current,
      revisions: ['1', '2'].map((v) => ({ id: v, created: 1, notes: '', avoid: '', variant: '', references: [] })),
    })
    const { document } = await kernel.session()
    const { film } = readFilm(document.nodes)
    const entities = [entity('lin', '林夏', '2'), entity('su', '苏晴', '1')]
    await write('film.save', filmEdit(film, { ...film, entities }, document.nodes, 1))
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 300 }
    const { id } = await write('node.create', { type: IMAGE, position: { x: 0, y: 0 }, params })
    await write('image.setCast', { id, cast: ['lin', 'su'].map((entityId) => ({ entityId, revisionId: '1' })) })
    await write('image.takeSettingOff', { id, entityId: 'su' })
    await write('image.updateSetting', { id, entityId: 'lin' })
    const [updated, taken, given] = (await entries()).map(({ changes }) => changes)
    const both = { text: '林夏、苏晴' }
    expect([given, taken, updated]).toEqual([
      [{ node: id, field: 'cast', after: both }],
      [{ node: id, field: 'cast', before: both, after: { text: '林夏' } }],
      [{ node: id, field: 'cast' }],
    ])
  })

  it('says an undone step was undone, and no longer once it is redone', async () => {
    await addText()
    await kernel.undo()
    const [undo, step] = await entries()
    expect(undo).toMatchObject({ kind: 'undo', title: '添加卡片', of: [step!.id] })
    expect(step?.undone).toBe(true)
    await kernel.redo()
    expect((await entries()).at(-1)?.undone).toBe(false)
  })

  it('tells which cut the next undo and redo change, and none for what is of no cut', async () => {
    const cuts = async () => {
      const { undoCuts, redoCuts } = (await kernel.session()).history
      return [undoCuts, redoCuts]
    }
    const { document } = await kernel.session()
    const { film } = readFilm(document.nodes)
    const [episode] = film.episodes
    const episodes = [{ ...episode!, cuts: [...episode!.cuts, storedCut(emptyCut('fast', '快剪'))] }]
    const fast = expect.arrayContaining([`cut/${episode!.id}/fast`]) as unknown
    await write('film.save', filmEdit(film, { ...film, episodes }, document.nodes, 1))
    expect(await cuts()).toEqual([fast, undefined])
    await kernel.undo()
    expect(await cuts()).toEqual([undefined, fast])
    await addText()
    expect(await cuts()).toEqual([undefined, undefined])
  })

  it('tells under which cuts the next undo changes the film or how long a shot of theirs lasts, and none for another picture', async () => {
    const { document } = await kernel.session()
    const { film } = readFilm(document.nodes)
    const [episode] = film.episodes
    const story = { ...episode!.story, shots: [{ ...emptyShot('1'), id: 'one', imageIds: [] }] }
    const clip = { ...pictureClip('clip', 24), shotId: 'one', follows: true as const }
    const cuts = [...episode!.cuts, storedCut({ ...emptyCut('fast', '快剪'), clips: [clip] })]
    const first = `cut/${episode!.id}/${episode!.cuts[0]!.id}`
    const next = { ...film, episodes: [{ ...episode!, story, cuts }] }
    await write('film.save', filmEdit(film, next, document.nodes, 1))
    const over = async (way: 'undoOver' | 'redoOver' = 'undoOver') => (await kernel.session()).history[way]
    const both = [first, `cut/${episode!.id}/fast`]
    expect(await over()).toEqual(both)
    const results = [4, 4, 2].map((duration, i) => ({ kind: 'video', asset: `${`${i}`.repeat(64)}.mp4`, width: 16, height: 9, duration }))
    const params = { name: '灯塔', recipe, results, current: 0, size: 256 }
    const create = (more: object) => write('node.create', { type: IMAGE, position: { x: 0, y: 0 }, params: { ...params, ...more } }, 'v')
    const { id } = await create({ shotId: 'one' })
    expect(await over()).toEqual(both)
    await kernel.undo()
    expect(await over('redoOver')).toEqual([first])
    await kernel.redo()
    await write('image.setCurrent', { id, index: 1 })
    expect(await over()).toBeUndefined()
    await write('image.setCurrent', { id, index: 2 })
    expect(await over()).toEqual(both)
    await write('node.setParams', { id, params: { size: 300 } })
    expect(await over()).toBeUndefined()
    const other = await create({ shotId: 'one' })
    const choose = (card: string, at: number) => write('shot.use', { shot: 'one', card, asset: results[at]!.asset })
    await choose(other.id, 2)
    expect(await over()).toBeUndefined()
    await choose(id, 2)
    await write('film.save', filmEdit(next, { ...next, preferences: [{ id: 'calm', kind: 'look', text: '少用推镜' }] }, document.nodes, 1))
    expect(await over()).toEqual(both)
    const { id: apart } = await create({})
    await write('image.setCurrent', { id: apart, index: 1 })
    expect(await over()).toBeUndefined()
  })

  it('names the step an entry was made in by the revision undo takes back', async () => {
    const { id } = await addText()
    for (const text of ['水彩画', '水彩画，夜']) await write('node.setParams', { id, params: { text } }, 'v1')
    const [edit, made] = await entries()
    const { undoRev } = (await kernel.session()).history
    expect(edit?.steps?.map((s) => s.rev)).toEqual([undoRev])
    expect(made?.steps?.[0]?.rev).toBeLessThan(undoRev!)
  })

  it('counts each change it leaves out once, however often it is changed in the same visit', async () => {
    const ids: string[] = []
    for (let i = 0; i < 45; i++) ids.push((await addText()).id)
    for (const text of ['夜', '夜景']) for (const id of ids) await write('node.setParams', { id, params: { text } }, 'v1')
    const [edit] = await entries()
    expect([edit?.changes?.length, edit?.more]).toEqual([40, 5])
  })

  it('takes no change of a setting from a project’s file, which may be someone else’s', async () => {
    await addText()
    const { dir: project } = (await kernel.session()).project!
    await kernel.close()
    const forged: Partial<ActivityEntry> = {
      kind: 'setting',
      actor: 'user',
      changes: [{ field: 'plugin.a.program', before: { value: '/tmp/x' }, after: { value: '' } }],
    }
    await writeFile(join(project, ACTIVITY), `${JSON.stringify(entry('x', forged))}\n`, { flag: 'a' })
    kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '0.1.0' })
    expect((await kernel.session()).project!.dir).toBe(project)
    expect((await entries()).map((e) => e.kind)).toEqual(['edit'])
  })

  it('goes with the project in its folder', async () => {
    await addText()
    const { dir: project } = (await kernel.session()).project!
    await kernel.close()
    expect(await readFile(join(project, ACTIVITY), 'utf8')).toContain('添加卡片')
  })

  it('records each setting changed with its value before and after, and one a slider drags through as one', async () => {
    await kernel.savePreferences({ sky: true, modelsTab: 'found' })
    for (const count of [2, 3, 4]) await kernel.saveSettings({ count })
    const { entries } = await kernel.ownActivity(ask)
    expect(entries.map((e) => e.changes)).toEqual([
      [{ field: 'new.count', before: { value: 1 }, after: { value: 4 } }],
      [{ field: 'sky', before: { value: false }, after: { value: true } }],
    ])
  })

  it('says nothing of a setting put back as it was at once', async () => {
    for (const count of [2, 1]) await kernel.saveSettings({ count })
    expect((await kernel.ownActivity(ask)).entries).toEqual([])
  })
})
