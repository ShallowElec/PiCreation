import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { API_VERSION } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createKernel, type Kernel } from './kernel'
import { IMAGE, type ImageParams } from './shared/image'

/**
 * An engine that keeps the workflows its importer reads, as ComfyUI's plugin keeps a dropped one, and lists each as a
 * model it can remove from its library. It keeps them in its process alone, so a kernel started again is a computer
 * whose plugin never saw them.
 */
const KEEPER = `import { readFile } from 'node:fs/promises'
export function activate(context) {
  const kept = new Map()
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
      state: () => ({ items: [...kept].map(([id, name]) => ({ id, kind: 'model', name, state: 'installed' })) }),
      onChange: listen,
      download: () => {},
      cancel: () => {},
      remove: async (id) => { kept.delete(id); changed() },
      refresh: async () => {},
    },
  })
  context.importers.register('kept', { read: async (file) => {
    const json = JSON.parse(await readFile(file, 'utf8'))
    if (json.kind !== 'kept') return null
    kept.set('flow:' + json.id, json.id)
    changed()
    return { settings: { prompt: json.prompt, model: { backend: 'keeper', id: 'flow:' + json.id } }, refs: [] }
  } })
}`

let dir = ''
let kernel: Kernel | undefined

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

/** Starts the kernel again on the same folders, which opens the project last open, once its backend has reported. */
async function restart(): Promise<void> {
  await kernel?.close()
  kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.0.0',
  })
  await vi.waitFor(async () => expect(await listed()).toContain('base'), { timeout: 15_000 })
}

/** Drops workflow `id` and makes a card of it, as a page does. */
async function drop(id: string): Promise<void> {
  const found = await kernel!.jsonRecipe(`${id}.json`, JSON.stringify({ kind: 'kept', id, prompt: '灯塔' }))
  if (!found) throw new Error('no importer read the workflow')
  const params: ImageParams = { name: id, recipe: found.recipe, results: [], current: 0, size: 200, steps: [], outputs: {} }
  const outcome = await kernel!.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  if (!outcome.ok) throw new Error(outcome.message)
}

it('a project opened on a computer whose plugin never saw the workflow lists it without a drop', async () => {
  await restart()
  await drop('a')
  await restart()
  await vi.waitFor(async () => expect(await listed()).toContain('flow:a'), { timeout: 15_000 })
}, 30_000)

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
