import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createKernel, type Kernel } from './kernel'
import { IMAGE, readImage, type ImageParams, type Recipe } from './shared/image'

/**
 * An engine that keeps the workflows its importer reads, as ComfyUI's plugin keeps a dropped one, and lists each as a
 * model it can remove from its library, except `flow:held`, whose removal fails. It keeps them in its process alone, so a
 * kernel started again is a computer whose plugin never saw them. Its importer fails while a file `down` is beside it, as
 * one does while its process restarts.
 */
const KEEPER = `import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
export function activate(context) {
  const kept = new Map()
  let installed = true
  const listeners = new Set()
  const changed = () => listeners.forEach((listener) => listener())
  const listen = (listener) => { listeners.add(listener); return () => listeners.delete(listener) }
  context.backends.register({
    id: 'keeper',
    catalog: () => ({ ready: true, capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [],
      models: [{ id: 'base', name: 'Base', tiers: [] }, ...[...kept].map(([id, name]) => ({ id, name, tiers: [] }))] }),
    onCatalog: listen,
    generate: async () => { throw new Error('不出图') },
    library: {
      state: () => ({ items: [
        ...(installed ? [{ id: 'runtime', kind: 'engine', name: 'Runtime', state: 'installed' }] : []),
        ...[...kept].map(([id, name]) => ({ id, kind: 'model', name, state: 'installed' })),
      ] }),
      onChange: listen,
      download: () => {},
      cancel: () => {},
      remove: async (id) => {
        if (id === 'flow:held') throw new Error('删不掉')
        if (id === 'runtime') installed = false
        else kept.delete(id)
        changed()
      },
      refresh: async () => {},
    },
  })
  context.importers.register('kept', { read: async (file) => {
    if (existsSync(new URL('./down', import.meta.url))) throw new Error('进程正在重启')
    const json = JSON.parse(await readFile(file, 'utf8'))
    if (json.kind !== 'kept') return null
    kept.set('flow:' + json.id, json.id)
    changed()
    return { settings: { prompt: json.prompt, model: { backend: 'keeper', id: 'flow:' + json.id } }, refs: [] }
  } })
}`

let dir = ''
let kernel: Kernel | undefined
/** The file beside the plugin that makes its importer fail (`KEEPER`). */
const down = () => join(dir, 'plugins', 'keeper', 'down')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-carried-'))
  const plugin = join(dir, 'plugins', 'keeper')
  await mkdir(plugin, { recursive: true })
  const manifest = {
    schemaVersion: 2,
    id: 'test.keeper',
    version: '0.1.0',
    name: 'Keeper',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: {
      backends: [{ id: 'keeper', name: 'Keeper' }],
      importers: [{ id: 'kept', name: '工作流', mime: ['application/json'] }],
    },
  }
  await writeFile(join(plugin, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(plugin, 'host.mjs'), KEEPER)
})

afterEach(async () => {
  await kernel?.close()
  kernel = undefined
  await rm(dir, { recursive: true, force: true })
})

/** The models the backend lists in the open project, once it has said what it offers. */
const listed = async () => {
  const { backend } = await kernel!.session()
  return backend.backends.some((b) => b.id === 'keeper') ? backend.models.map((m) => m.id) : []
}

/**
 * Starts the kernel again on the same folders, which opens the project last open, once its backend has reported; with
 * `computer`, on the folders of another computer, named so.
 */
async function restart(computer = ''): Promise<void> {
  await kernel?.close()
  kernel = await createKernel({
    dataDir: join(dir, computer, 'data'),
    projectsDir: join(dir, computer, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.0.0',
  })
  await vi.waitFor(async () => expect(await listed()).toContain('base'), { timeout: 15_000 })
}

/** Drops workflow `id` without making a card of it; answers the recipe it reads. */
async function dropOnly(id: string): Promise<Recipe> {
  const found = await kernel!.jsonRecipe(`${id}.json`, JSON.stringify({ kind: 'kept', id, prompt: '灯塔' }))
  if (!found) throw new Error('no importer read the workflow')
  return found.recipe
}

/** Makes a card of `recipe`, as a page does; answers its id. */
async function card(name: string, recipe: Recipe): Promise<string> {
  const params: ImageParams = { name, recipe, results: [], current: 0, size: 200, steps: [], outputs: {} }
  const outcome = await kernel!.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  if (!outcome.ok) throw new Error(outcome.message)
  return (outcome.result as { id: string }).id
}

/** Drops workflow `id` and makes a card of it, as a page does. */
async function drop(id: string): Promise<void> {
  await card(id, await dropOnly(id))
}

/** Makes a card on the backend's base model of `dropped`'s recipe, then sets it to that workflow, as the model picker does. */
async function picked(dropped: Recipe): Promise<string> {
  const { source: _source, ...recipe } = dropped
  const id = await card('picked', { ...recipe, model: 'base' })
  const outcome = await kernel!.execute({ command: 'image.setRecipe', args: { id, recipe: { model: dropped.model } } })
  if (!outcome.ok) throw new Error(outcome.message)
  return id
}

/** The recipe of card `id` in the open project. */
const recipeOf = async (id: string) => readImage((await kernel!.session()).document.nodes[id])?.recipe

it('a project opened on a computer whose plugin never saw the workflow lists it without a drop', async () => {
  await restart()
  await drop('a')
  await restart()
  await vi.waitFor(async () => expect(await listed()).toContain('flow:a'), { timeout: 15_000 })
}, 30_000)

it('can uninstall an engine even when the project cannot write its record of removed workflows', async () => {
  await restart()
  const runtime = async () =>
    (await kernel!.session()).backend.backends.find((b) => b.id === 'keeper')?.library?.items.find((i) => i.id === 'runtime')
  await vi.waitFor(async () => expect(await runtime()).toMatchObject({ state: 'installed' }))
  await mkdir(join(dir, 'data', 'carried.json'))
  await kernel!.libraryCall('remove', ['runtime'], 'keeper')
  await vi.waitFor(async () => expect(await runtime()).toBeUndefined())
})
it('a removed workflow does not come back on open', async () => {
  await restart()
  await drop('a')
  await drop('b')
  await kernel!.libraryCall('remove', ['flow:a'], 'keeper')
  await restart()
  // The cards' files are read one after another in the order the cards were made, so by the time b's is read, a's
  // would have been too.
  await vi.waitFor(async () => expect(await listed()).toContain('flow:b'), { timeout: 15_000 })
  expect(await listed()).not.toContain('flow:a')
}, 30_000)

it('dropping a removed workflow again restores it', async () => {
  await restart()
  await drop('a')
  await kernel!.libraryCall('remove', ['flow:a'], 'keeper')
  await drop('a')
  await restart()
  await vi.waitFor(async () => expect(await listed()).toContain('flow:a'), { timeout: 15_000 })
}, 30_000)

it('a removal the plugin refuses leaves the workflow to come back on open once the plugin has lost it', async () => {
  await restart()
  await drop('held')
  await expect(kernel!.libraryCall('remove', ['flow:held'], 'keeper')).rejects.toThrow('删不掉')
  await restart()
  await vi.waitFor(async () => expect(await listed()).toContain('flow:held'), { timeout: 15_000 })
}, 30_000)

it('a carried file whose read failed is read again once its backend says anew what it offers', async () => {
  await restart()
  await drop('a')
  await writeFile(down(), '')
  await restart()
  await vi.waitFor(async () => {
    const { entries } = await kernel!.logs()
    expect(entries.some((e) => e.message.includes('could not read') && e.message.includes('进程正在重启'))).toBe(true)
  })
  await rm(down())
  // Its importer keeps workflow b, so the backend lists anew what it offers.
  await drop('b')
  await vi.waitFor(async () => expect(await listed()).toContain('flow:a'), { timeout: 15_000 })
}, 30_000)

it('a card set to a workflow its person dropped carries its file, and one undo takes both back', async () => {
  await restart()
  const dropped = await dropOnly('a')
  const id = await picked(dropped)
  const set = await recipeOf(id)
  await kernel!.undo()
  const undone = await recipeOf(id)
  expect({ set: [set?.model, set?.source], undone: [undone?.model, undone?.source] }).toEqual({
    set: ['flow:a', dropped.source],
    undone: ['base', undefined],
  })
}, 30_000)

it('a new card on a workflow its person dropped carries its file', async () => {
  await restart()
  // Dropped in another project, as the draft recipe bar's model picker then offers it with no file in this one.
  const { source, ...dropped } = await dropOnly('a')
  await kernel!.newProject()
  const id = await card('drafted', dropped)
  expect((await recipeOf(id))?.source).toEqual(source)
}, 30_000)

it('a card set to a dropped workflow takes the workflow to another computer in its project pack', async () => {
  await restart()
  // Dropped in another project, so the project the card is in never had the file.
  const dropped = await dropOnly('a')
  await kernel!.newProject()
  await picked(dropped)
  await mkdir(join(dir, 'out'))
  const { path } = await kernel!.exportProject({ folder: join(dir, 'out') })
  await restart('elsewhere')
  await kernel!.importProject({ path: path! })
  await vi.waitFor(async () => expect(await listed()).toContain('flow:a'), { timeout: 15_000 })
}, 30_000)
