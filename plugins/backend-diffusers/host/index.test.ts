import { createHash } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Backend, GenerateRequest, JobContext, ModelEntry, PluginContext } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activate } from './index.ts'

/**
 * The environment's Python, as a fake diffusers server: it notes each start and shutdown in FAKE_DIFFUSERS_LOG, makes a
 * picture, or exits when the description says `crash`.
 */
const FAKE_PYTHON = `#!/usr/bin/env node
const fs = require('node:fs')
const note = (line) => fs.appendFileSync(process.env.FAKE_DIFFUSERS_LOG, line + '\\n')
note('start')
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'hello') send({ id, result: { torch: '2', diffusers: '0', device: 'fake' } })
  if (method === 'generate') {
    if (params.prompt === 'crash') process.exit(1)
    send({ id, result: { seed: 9, width: params.width, height: params.height } })
  }
  if (method === 'shutdown') {
    note('shutdown')
    send({ id, result: {} })
    process.exit(0)
  }
})
`

let dir = ''
let notes = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'diffusers-backend-'))
  notes = join(dir, 'notes.txt')
  process.env['FAKE_DIFFUSERS_LOG'] = notes
  const env = join(dir, 'data', 'env')
  await mkdir(join(env, 'bin'), { recursive: true })
  await writeFile(join(env, 'bin', 'python'), FAKE_PYTHON)
  await chmod(join(env, 'bin', 'python'), 0o755)
  const lock = await readFile(new URL('../python/uv.lock', import.meta.url))
  await writeFile(join(env, 'picreation.json'), JSON.stringify({ lock: createHash('sha256').update(lock).digest('hex'), flavour: 'cu130' }))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

const MODEL: ModelEntry = {
  id: 'path:/m.safetensors',
  path: '/m.safetensors',
  copies: [],
  kind: 'model',
  architecture: 'sdxl',
  format: 'safetensors',
  size: 1,
  modified: 1,
  downloaded: false,
  source: {},
  card: { name: 'm' },
}

/** The backend the plugin registers with a context holding one SDXL model, once its catalog is ready. */
async function backend(): Promise<Backend> {
  let registered: Backend | null = null
  const context: Partial<PluginContext> = {
    id: 'picreation.backend-diffusers',
    dataDir: join(dir, 'data'),
    log: () => {},
    backends: { register: (b) => (registered = b) },
    models: { dir, list: () => [MODEL], find: () => [], onChange: () => () => {}, register: () => Promise.resolve(), classify: () => {} },
  }
  activate(context as PluginContext)
  const b = registered! as Backend
  await new Promise<void>((resolve) => {
    const ready = () => b.catalog().ready && resolve()
    b.onCatalog(ready)
    ready()
  })
  return b
}

const job = (): JobContext => ({ signal: new AbortController().signal, credentials: {}, progress: () => {}, submitted: () => {} })
const request = (prompt: string): GenerateRequest => ({
  kind: 'image',
  prompt,
  negative: '',
  model: '/m.safetensors',
  tier: 'standard',
  vae: '',
  loras: [],
  sampler: 'euler',
  scheduler: 'normal',
  steps: 4,
  cfg: 0,
  shift: 0,
  seed: null,
  width: 512,
  height: 512,
  dir,
})
const noted = async () => (await readFile(notes, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)

describe('the diffusers backend', () => {
  it('starts the server at the first run and keeps it for the next', async () => {
    const b = await backend()
    expect(await noted()).toEqual([])
    const made = await b.generate(request('a fox'), job())
    await b.generate(request('a fox'), job())
    expect(made).toMatchObject({ seed: 9, outputs: [{ kind: 'image', file: join(dir, 'picture.png'), width: 512, height: 512 }] })
    expect(await noted()).toEqual(['start'])
  })

  it('starts the server again after it crashed', async () => {
    const b = await backend()
    await expect(b.generate(request('crash'), job())).rejects.toThrow('引擎已退出')
    await b.generate(request('a fox'), job())
    expect(await noted()).toEqual(['start', 'start'])
  })

  it('is not ready, and asks for an update, while the environment was installed from an older lock', async () => {
    await writeFile(join(dir, 'data', 'env', 'picreation.json'), JSON.stringify({ lock: 'older', flavour: 'cu130' }))
    let registered: Backend | null = null
    activate({
      dataDir: join(dir, 'data'),
      log: () => {},
      backends: { register: (b: Backend) => (registered = b) },
      models: { list: () => [MODEL], onChange: () => () => {} },
    } as unknown as PluginContext)
    const b = registered! as Backend
    await new Promise<void>((resolve) => b.onCatalog(() => b.catalog().models.length > 0 && resolve()))
    expect(b.catalog()).toMatchObject({ ready: false, problem: expect.stringContaining('运行环境需要更新') })
    await expect(b.generate(request('a fox'), job())).rejects.toThrow('运行环境需要更新')
  })

  it('stops the server before the environment is removed', async () => {
    const b = await backend()
    await b.generate(request('a fox'), job())
    await b.library!.remove('engine:diffusers')
    expect(await noted()).toEqual(['start', 'shutdown'])
    await expect(access(join(dir, 'data', 'env'))).rejects.toThrow()
    expect(b.catalog()).toMatchObject({ ready: false, problem: expect.stringContaining('未安装运行环境') })
  })
})
