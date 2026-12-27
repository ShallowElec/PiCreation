import { builtinCommands } from '@picreation/core'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appCommands } from '../commands'
import { dispatching, unused } from '../fixtures/dispatching'
import { ASSETS } from '../project'
import { catalogue } from '../shared/catalogue'
import { IMAGE } from '../shared/image'
import { commandArgs, documentAction, previewCommand, withDocumentActions } from './documentActions'
import { Handles } from './handles'
import type { ToolContext } from './registry'

const commands = catalogue({ commands: [...builtinCommands, ...appCommands(() => null)] })
const entry = (id: string) => commands.find((one) => one.id === id)!
const note = { type: 'note', position: { x: 0, y: 0 } }
const change = entry('node.setParams')
let ctx: ToolContext
let dir: string
let card: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-document-actions-'))
  const { session, a } = await dispatching(dir)
  card = a
  ctx = {
    actor: 'external:a',
    turn: 'task',
    turnLabel: 'Edit the notes',
    signal: new AbortController().signal,
    progress: () => undefined,
    session,
    handles: new Handles(),
    mode: 'auto',
    stands: () => true,
    grant: unused,
    missing: unused,
    spend: unused,
    plan: unused,
    outside: unused,
    startTask: unused,
    finishTask: unused,
  }
})

afterEach(async () => {
  await ctx.session.close()
  await rm(dir, { recursive: true, force: true })
})

describe('Catalogue document commands', () => {
  it('returns created ids for the next line, resolving handles only in references, all in one undo step', async () => {
    const { bus } = ctx.session
    const handle = ctx.handles.of('n', card)
    const before = bus.document
    await withDocumentActions(ctx, async () => {
      const { id } = (await documentAction(entry('node.create'), note, ctx)) as { id: string }
      await documentAction(change, { id, params: { name: 'new' } }, ctx)
      const given = commandArgs(change, { id: handle, params: { name: handle } }, ctx)
      expect(previewCommand(change, given, ctx)).toMatchObject([{ id: card, after: { params: { name: handle } } }])
      expect(bus.document.nodes[card]?.params['name']).not.toBe(handle)
      await documentAction(change, given, ctx)
      expect(bus.document.nodes[id]?.params).toEqual({ name: 'new' })
      expect(bus.document.nodes[card]?.params).toEqual({ name: handle })
    })
    expect(bus.undoTurn('task', { actor: 'user' })).toMatchObject({ ok: true, result: { label: 'Edit the notes' } })
    expect(bus.document).toEqual(before)
  })

  it('keeps a person’s newer field and tells the caller why a colliding edit needs a fresh look', async () => {
    const { bus } = ctx.session
    ctx.handles.saw([card], bus)
    bus.execute({ command: change.id, args: { id: card, params: { name: 'theirs' } }, actor: 'user' })
    await documentAction(change, { id: card, params: { text: 'ours' } }, ctx)
    await expect(documentAction(change, { id: card, params: { name: 'ours' } }, ctx)).rejects.toMatchObject({
      code: 'conflict',
      detail: expect.stringContaining('theirs'),
    })
    expect(bus.document.nodes[card]?.params).toEqual({ name: 'theirs', text: 'ours' })
  })

  it('rejects a write when a card named by raw id changed between preview and execution', async () => {
    const { bus } = ctx.session
    await withDocumentActions(ctx, async () => {
      const args = { id: card, params: { name: 'ours' } }
      previewCommand(change, args, ctx)
      bus.execute({ command: change.id, args: { id: card, params: { name: 'theirs' } }, actor: 'user' })
      await expect(documentAction(change, args, ctx)).rejects.toMatchObject({ code: 'conflict' })
      expect(bus.document.nodes[card]?.params['name']).toBe('theirs')
    })
  })

  it('preserves new step ids and paste keys even if they look like short handles', () => {
    const named = ctx.handles.of('s', 'existing-step')
    const given = { id: card, steps: [{ id: named }, { id: 's2' }] }
    expect(commandArgs(entry('image.setSteps'), given, ctx)).toEqual({ id: card, steps: [{ id: 'existing-step' }, { id: 's2' }] })
    const key = ctx.handles.of('n', card)
    const pasted = { nodes: [{ key }], edges: [{ from: key, to: ctx.handles.of('n', 'elsewhere') }] }
    expect(commandArgs(entry('canvas.paste'), pasted, ctx)).toEqual({ nodes: [{ key }], edges: [{ from: key, to: 'elsewhere' }] })
  })

  it('inserts after a step on a draft card even if its id is a handle on another card', () => {
    const id = ctx.handles.of('s', 'another-step')
    const step = { id, on: true, kind: 'example.editor:crop', version: 1, settings: {} }
    const params = { name: '草稿', recipe: null, results: [], current: 0, size: 240, steps: [step] }
    const draft = { document: ctx.session.bus.document, newId: () => 'draft' }
    const [added] = previewCommand(entry('node.create'), { ...note, type: IMAGE, params }, ctx, draft)
    const put = entry('image.putStep')
    const input = { id: added!.id, after: id, step: { ...step, id: 'second' } }
    const changes = previewCommand(put, commandArgs(put, input, ctx, draft.document), ctx, draft)
    expect(changes).toMatchObject([{ after: { params: { steps: [{ id }, { id: 'second' }] } } }])
  })

  it('previews a source in the trash without restoring it, and refuses one missing from the project', async () => {
    const { project } = ctx.session
    const asset = await project.putSource('{}')
    await project.trashFiles([asset])
    const create = entry('node.create')
    const args = { ...note, params: { recipe: { model: 'art', source: { asset, model: 'art' } } } }
    expect(previewCommand(create, args, ctx)).toMatchObject([{ after: { params: args.params } }])
    expect(existsSync(join(dir, ASSETS, asset))).toBe(false)
    const bad = { ...note, params: { recipe: { model: 'art', source: { asset: `${'a'.repeat(64)}.json`, model: 'art' } } } }
    await expect(documentAction(create, bad, ctx)).rejects.toMatchObject({ code: 'invalid' })
    await documentAction(create, args, ctx)
    expect(existsSync(join(dir, ASSETS, asset))).toBe(true)
  })

  it('does not accept studio file ids through raw catalogue edits or their previews', async () => {
    const asset = `${'a'.repeat(64)}.png`
    const recipe = { creation: { studio: { media: [{ asset }] } } }
    const result = { asset, layers: [{ asset }] }
    for (const [id, args] of [
      ['image.setRecipe', { id: card, recipe }],
      ['image.setRecipes', { items: [{ id: card, recipe }] }],
      ['node.setParams', { id: card, params: { results: [result] } }],
      ['node.setParams', { id: card, params: { results: [{ asset, mesh: `${'b'.repeat(64)}.glb` }] } }],
      ['node.create', { ...note, params: { results: [{ asset, extras: [{ asset }] }] } }],
      ['canvas.paste', { nodes: [{ ...note, key: 'paste', params: { results: [{ asset, studioData: { lines: [] } }] } }], edges: [] }],
      ['canvas.paste', { nodes: [{ ...note, key: 'paste', params: { recipe } }], edges: [] }],
    ] as const) {
      expect(() => previewCommand(entry(id), args, ctx)).toThrow(/edit_studio/)
      await expect(documentAction(entry(id), args, ctx)).rejects.toMatchObject({
        code: 'invalid',
        message: expect.stringContaining('edit_layers'),
      })
    }
  })

  it('requires a manga result handle even when an agent only previews a storyboard import', async () => {
    const command = entry('shot.importManga')
    const args = { frames: [{ asset: `${'a'.repeat(64)}.png` }] }
    expect(() => previewCommand(command, args, ctx)).toThrow(/import_manga/)
    await expect(documentAction(command, args, ctx)).rejects.toMatchObject({
      code: 'invalid',
      message: expect.stringContaining('import_manga'),
    })
  })

  it('does not commit after a stop while the agent’s model source is being fetched', async () => {
    const stop = new AbortController()
    const before = ctx.session.bus.document
    const args = { ...note, params: { recipe: { model: 'art' } } }
    const result = documentAction(entry('node.create'), args, {
      ...ctx,
      signal: stop.signal,
      keptSource: async () => {
        stop.abort()
        return undefined
      },
    })
    await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    expect(ctx.session.bus.document).toBe(before)
  })
})
