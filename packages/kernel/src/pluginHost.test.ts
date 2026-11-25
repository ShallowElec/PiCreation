import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PluginHost, type HostEvents } from './pluginHost'

let dir: string
let host: PluginHost | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-host-'))
})
afterEach(async () => {
  await host?.stop()
  await rm(dir, { recursive: true, force: true })
})

/** A plugin whose backend's note is the `url` credential it reads, and that reports again when its credentials change. */
const PLUGIN = `export function activate(context) {
  context.backends.register({
    id: 'b',
    catalog: () => ({ ready: true, note: context.credentials.get('url') ?? 'none', models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: (listener) => context.credentials.onChange(listener),
    generate: async () => { throw new Error('not used') },
  })
}`

describe('PluginHost', () => {
  it('gives a plugin its saved credentials when it starts, and again when the user changes them', { timeout: 20_000 }, async () => {
    const entry = join(dir, 'plugin.mjs')
    await writeFile(entry, PLUGIN)
    let note: string | undefined
    const noted = () => expect.poll(() => note, { timeout: 10_000 })
    const events: HostEvents = {
      catalog: (_, catalog) => {
        note = catalog?.note
      },
      library: () => {},
      status: () => {},
      need: async () => '',
      log: () => {},
      shared: () => ({ dir, models: [], downloads: [], proxy: '' }),
      register: async () => {},
      classify: () => {},
      enqueue: async () => '',
      cancelDownload: () => {},
    }
    host = new PluginHost([{ id: 'test.c', entry, dataDir: dir, settings: {}, credentials: { url: 'http://a' }, backends: ['b'] }], events)
    await noted().toBe('http://a')
    host.credentials('test.c', {})
    await noted().toBe('none')
    host.credentials('test.c', { url: 'http://b' })
    await noted().toBe('http://b')
  })
})
