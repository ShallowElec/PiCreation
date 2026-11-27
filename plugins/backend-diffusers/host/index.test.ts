import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, JobContext, ModelEntry, PluginContext } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { activate } from './index.ts'

/**
 * The environment's Python, as a fake diffusers server: it notes each start, with its environment's folder, and each
 * shutdown in notes.txt beside the environments (the kernel passes it none of the test's variables), makes a picture,
 * or exits when the description says `crash`.
 */
const FAKE_PYTHON = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const note = (line) => fs.appendFileSync(path.join(__dirname, '..', '..', 'notes.txt'), line + '\\n')
note('start ' + path.basename(path.dirname(__dirname)))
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
let processes = localProcesses(() => {})
/** The Python of one of the two environments a test can give: env-a, or env-b once it changed. */
const pythonIn = (env: string) => join(dir, env, 'bin', 'python')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'diffusers-backend-'))
  notes = join(dir, 'notes.txt')
  for (const env of ['env-a', 'env-b']) {
    await mkdir(join(dir, env, 'bin'), { recursive: true })
    await writeFile(pythonIn(env), FAKE_PYTHON)
    await chmod(pythonIn(env), 0o755)
  }
})

afterEach(async () => {
  await processes.close()
  processes = localProcesses(() => {})
  await rm(dir, { recursive: true, force: true })
})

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

/** The environment as the kernel gives it: its Python, or why there is none; `change` is the kernel saying it changed. */
interface Env {
  python: string | Error
  change(): void
}

const installed = (): Env => ({ python: pythonIn('env-a'), change: () => {} })

/** Resolves at the backend's next catalog change. */
const changed = (b: Backend) =>
  new Promise<void>((resolve) => {
    const off = b.onCatalog(() => {
      off()
      resolve()
    })
  })

/** The backend the plugin registers with a context holding one SDXL model and `env`, once its catalog has looked at `env`. */
async function backend(env: Env): Promise<Backend> {
  let registered: Backend | null = null
  const context: Partial<PluginContext> = {
    id: 'picreation.backend-diffusers',
    dataDir: join(dir, 'data'),
    log: () => {},
    backends: { register: (b) => (registered = b) },
    models: { dir, list: () => [MODEL], find: () => [], onChange: () => () => {}, register: () => Promise.resolve(), classify: () => {} },
    process: processes,
    python: {
      ready: async () => {
        if (env.python instanceof Error) throw env.python
        return env.python
      },
      install: () => Promise.resolve(),
      onChange: (_, listener) => {
        env.change = listener
        return () => {}
      },
    },
  }
  activate(context as PluginContext)
  // The models are read at once; the next change is the environment's.
  const b = registered! as Backend
  await changed(b)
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
    const b = await backend(installed())
    expect(b.catalog().ready).toBe(true)
    expect(await noted()).toEqual([])
    const made = await b.generate(request('a fox'), job())
    await b.generate(request('a fox'), job())
    expect(made).toMatchObject({ seed: 9, outputs: [{ kind: 'image', file: join(dir, 'picture.png'), width: 512, height: 512 }] })
    expect(await noted()).toEqual(['start env-a'])
  })

  it('starts the server again after it crashed', async () => {
    const b = await backend(installed())
    await expect(b.generate(request('crash'), job())).rejects.toThrow('已退出')
    await b.generate(request('a fox'), job())
    expect(await noted()).toEqual(['start env-a', 'start env-a'])
  })

  it("is not ready while the environment gives no Python, and says why in the kernel's words", async () => {
    const why = '未安装运行环境：请在「设置 › 组件」中安装「Diffusers 运行环境」'
    const b = await backend({ python: new Error(why), change: () => {} })
    expect(b.catalog()).toMatchObject({ ready: false, problem: why })
    await expect(b.generate(request('a fox'), job())).rejects.toThrow(why)
  })

  it('is not ready on a system other than Linux and Windows, though the environment is installed', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    try {
      const b = await backend(installed())
      expect(b.catalog()).toMatchObject({ ready: false, problem: expect.stringContaining('Linux 或 Windows') })
      await expect(b.generate(request('a fox'), job())).rejects.toThrow('Linux 或 Windows')
      expect(await noted()).toEqual([])
    } finally {
      Object.defineProperty(process, 'platform', platform)
    }
  })

  it('stops the server when the environment changes, and starts the next one with the new Python', async () => {
    const env = installed()
    const b = await backend(env)
    await b.generate(request('a fox'), job())
    env.python = pythonIn('env-b')
    const looked = changed(b)
    env.change()
    await looked
    expect(await noted()).toEqual(['start env-a', 'shutdown'])
    await b.generate(request('a fox'), job())
    expect(await noted()).toEqual(['start env-a', 'shutdown', 'start env-b'])
  })
})
