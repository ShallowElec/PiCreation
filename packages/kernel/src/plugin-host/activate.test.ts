import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { PluginContext } from '@picreation/plugin-api'
import { activatePlugin } from './activate.ts'
import { engineService } from './engines.ts'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-activate-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const context = (log: (line: string) => void): PluginContext => ({
  id: 'test.a',
  log,
  dataDir: dir,
  settings: { get: () => undefined, onChange: () => () => {} },
  credentials: { get: () => undefined, onChange: () => () => {} },
  backends: { register: () => {} },
  editSteps: { register: () => {} },
  exporters: { register: () => {} },
  importers: { register: () => {} },
  agentTools: { register: () => {} },
  sites: { hook: () => {} },
  commands: { register: () => {} },
  document: { read: async () => ({ document: { nodes: {}, edges: {} }, rev: 0 }), execute: async () => null },
  handle: () => () => {},
  events: { emit: () => {} },
  components: { need: async () => '', env: async () => ({}), provide: () => {} },
  gpu: { devices: async () => [], acquire: async () => ({ release: () => {} }), onReclaim: () => () => {}, holding: () => {} },
  python: { ready: async () => '', install: async () => {}, derive: async () => ({ added: [] }), onChange: () => () => {} },
  models: {
    dir,
    list: () => [],
    familyName: () => undefined,
    find: () => [],
    onChange: () => () => {},
    register: async () => {},
    classify: () => {},
    header: async () => null,
    offers: () => {
      throw new Error('not used here')
    },
  },
  downloads: { enqueue: async () => '', finished: async () => {}, list: () => [], onProgress: () => () => {}, cancel: () => {} },
  engines(plan) {
    return engineService(this)(plan)
  },
  net: {
    download: async () => {},
    fetch: async () => ({ status: 200, headers: {}, body: new Uint8Array(), text: () => '', json: () => null as never }),
    env: async () => ({}),
    resolve: async (url) => url,
  },
  archive: { extract: async () => {} },
  ask: async () => false,
  spend: { run: (_, fn) => fn(() => {}) },
  process: {
    supervise: () => {
      throw new Error('not used here')
    },
    run: async () => ({ code: 0, tail: [] }),
  },
  providers: {
    define: () => {
      throw new Error('not used here')
    },
  },
})

async function entry(source: string): Promise<string> {
  const file = join(dir, `${Math.random().toString(36).slice(2)}.mjs`)
  await writeFile(file, source)
  return file
}

describe('activatePlugin', () => {
  it('calls activate with the plugin id and a log that reaches the host', async () => {
    const lines: string[] = []
    const file = await entry('export async function activate(context) { context.log(`hi from ${context.id}`) }')
    await activatePlugin(
      file,
      context((line) => lines.push(line)),
      1000,
    )
    expect(lines).toEqual(['hi from test.a'])
  })

  // Only the cases that never settle get the short budget: loading a module can take longer than that on a busy
  // machine, and a plugin that fails on its own must be reported for its own reason, not the timeout.
  it.each([
    ['an entry without activate', 'export const other = 1', 10_000, 'exports no activate function'],
    ['an activate that throws', 'export function activate() { throw new Error("broken") }', 10_000, 'broken'],
    ['an activate that never settles', 'export function activate() { return new Promise(() => {}) }', 50, 'did not finish within 0.05 s'],
    [
      'an entry whose loading never settles',
      'await new Promise(() => {})\nexport function activate() {}',
      50,
      'did not finish within 0.05 s',
    ],
  ])('rejects %s', async (_, source, timeoutMs, reason) => {
    await expect(
      activatePlugin(
        await entry(source),
        context(() => {}),
        timeoutMs,
      ),
    ).rejects.toThrow(reason)
  })
})
