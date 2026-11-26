import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { Backend, ModelEntry, PluginContext, ProcessService, Supervised } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activate } from './index.ts'

/** A moss-server that knows no file it inspects, and exits when it is asked to inspect one named `crash`. */
const SERVER = `#!/usr/bin/env node
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'hello') send({ id, result: { protocol_version: 2, version: 'test', capabilities: {}, values: {} } })
  if (method === 'inspect') {
    if (params.path.includes('crash')) process.exit(1)
    send({ id, result: { path: params.path, kind: 'unknown', loadable: false } })
  }
  if (method === 'shutdown') process.exit(0)
})
`

let dir = ''
let processes = localProcesses(() => {})
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'moss-backend-'))
  await writeFile(join(dir, 'moss-server.cjs'), SERVER)
  await chmod(join(dir, 'moss-server.cjs'), 0o755)
  // The library looks for a newer catalog and engine release online; these tests are offline.
  vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')))
})
afterEach(async () => {
  await processes.close()
  processes = localProcesses(() => {})
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true })
})

const file = (name: string): ModelEntry => ({
  id: `path:${name}`,
  path: join(dir, name),
  copies: [],
  kind: 'other',
  format: 'safetensors',
  size: 1,
  modified: 1,
  downloaded: false,
  source: {},
  card: { name },
})

/** The backend over `models`, with `listed` holding the programs it supervises that settings would list. */
function backend(models: ModelEntry[]): { backend: Backend; listed: Set<Supervised> } {
  const listed = new Set<Supervised>()
  const process: ProcessService = {
    ...processes,
    supervise: (spec) => {
      const program = processes.supervise(spec)
      listed.add(program)
      return {
        ...program,
        dispose: async () => {
          await program.dispose()
          listed.delete(program)
        },
      }
    },
  }
  let registered: Backend | null = null
  activate({
    id: 'picreation.backend-moss',
    dataDir: dir,
    log: () => {},
    settings: { get: (key: string) => (key === 'enginePath' ? join(dir, 'moss-server.cjs') : undefined), onChange: () => () => {} },
    backends: { register: (b: Backend) => (registered = b) },
    models: { dir, list: () => models, onChange: () => () => {}, classify: () => {}, register: () => Promise.resolve() },
    downloads: { list: () => [], onProgress: () => () => {} },
    gpu: { devices: () => Promise.resolve([]) },
    process,
  } as unknown as PluginContext)
  return { backend: registered!, listed }
}

/** Resolves once the backend has looked at every file and found none it can offer. */
const scanned = (b: Backend) =>
  new Promise<void>((resolve) => {
    const done = () => b.catalog().problem?.startsWith('未找到模型') && resolve()
    b.onCatalog(done)
    done()
  })

describe('the moss backend', () => {
  it('lets a crashed engine go when it starts the next, so one engine is listed', async () => {
    const { backend: b, listed } = backend([file('crash.safetensors'), file('a.safetensors'), file('b.safetensors'), file('c.safetensors')])
    await scanned(b)
    expect(listed.size).toBe(1)
  })
})
