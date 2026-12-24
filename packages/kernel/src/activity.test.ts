import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIVITY, Activity } from './activity'
import { createKernel, type Kernel } from './kernel'
import { shownSaid } from './said'
import type { ActivityEntry } from './shared/activity'
import { TEXT } from './shared/text'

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

  it('says an undone step was undone, and no longer once it is redone', async () => {
    await addText()
    await kernel.undo()
    const [undo, step] = await entries()
    expect(undo).toMatchObject({ kind: 'undo', title: '添加卡片', of: [step!.id] })
    expect(step?.undone).toBe(true)
    await kernel.redo()
    expect((await entries()).at(-1)?.undone).toBe(false)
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
})
