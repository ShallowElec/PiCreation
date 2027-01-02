import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { localGpu, localProcesses, modelOffers } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, JobContext, ModelEntry, PluginContext } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activate } from './index.ts'

/**
 * The environment's Python, as a fake diffusers server: it notes each start, with its environment's folder, and each
 * shutdown and unload in notes.txt beside the environments (the kernel passes it none of the test's variables). It
 * makes a picture after one step, keeping 5 bytes of GPU memory, exits when the description says `crash`, is killed as
 * by the system when it says `killed`, samples until cancelled when it says `wait`, and runs out of memory, noting the vram mode it had and placing the model with
 * model offload, when it says `oom`.
 */
const FAKE_PYTHON = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const note = (line) => fs.appendFileSync(path.join(__dirname, '..', '..', 'notes.txt'), line + '\\n')
note('start ' + path.basename(path.dirname(__dirname)))
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
let waiting = null
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'hello') send({ id, result: { torch: '2', diffusers: '0', device: 'fake' } })
  if (method === 'generate') {
    if (params.prompt === 'crash') {
      console.error('Fatal Python error: Segmentation fault')
      process.exit(1)
    }
    if (params.prompt === 'killed') process.kill(process.pid, 'SIGKILL')
    if (params.prompt === 'oom') {
      note('oom ' + params.vram)
      return send({ id, error: { code: 'out_of_memory', message: 'CUDA out of memory', data: { placed: 'model' } } })
    }
    send({ id, event: 'progress', phase: 'sample', step: 1, steps: 2 })
    if (params.prompt === 'wait') waiting = id
    else send({ id, result: { seed: 9, width: params.width, height: params.height, reserved: 5 } })
  }
  if (method === 'generate_video') {
    note('video ' + params.model.cls + ' ' + params.frames + ' ' + params.ffmpeg)
    send({ id, result: { seed: 9, width: params.width, height: params.height, frames: params.frames, fps: params.fps, reserved: 5 } })
  }
  if (method === 'cancel') {
    send({ id, result: {} })
    if (params.id === waiting) send({ id: waiting, error: { code: 'cancelled', message: 'cancelled' } })
  }
  if (method === 'unload') {
    note('unload')
    send({ id, result: {} })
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
let gpu = localGpu()
/** The plugin's settings as the user set them. */
let settings: Record<string, unknown> = {}
/** The Python of one of the two environments a test can give: env-a, or env-b once it changed. */
const pythonIn = (env: string) => join(dir, env, 'bin', 'python')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'diffusers-backend-'))
  notes = join(dir, 'notes.txt')
  gpu = localGpu()
  settings = {}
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

/**
 * The backend the plugin registers with a context holding `library` (one SDXL model unless given) and `env`, once its
 * catalog has looked at `env`.
 */
async function backend(
  env: Env,
  library: ModelEntry[] = [MODEL],
  register: PluginContext['models']['register'] = async () => {},
): Promise<Backend> {
  let registered: Backend | null = null
  const context: Partial<PluginContext> = {
    id: 'picreation.backend-diffusers',
    dataDir: join(dir, 'data'),
    log: () => {},
    settings: { get: (key) => settings[key], onChange: () => () => {} },
    backends: { register: (b) => (registered = b) },
    models: {
      dir,
      list: () => library,
      find: () => [],
      onChange: () => () => {},
      register,
      classify: () => {},
      header: async () => null,
      offers: (list) =>
        modelOffers(
          {
            models: context.models!,
            dataDir: context.dataDir!,
            log: context.log!,
            downloads: {
              list: () => [],
              onProgress: () => () => {},
              enqueue: () => Promise.reject(new Error('unexpected download')),
              cancel: () => {},
            },
          },
          list,
        ),
    },
    process: processes,
    gpu,
    components: {
      need: (id) => Promise.resolve(`/components/${id}`),
      env: () => Promise.resolve({}),
      provide: () => {},
    },
    python: {
      ready: async () => {
        if (env.python instanceof Error) throw env.python
        return env.python
      },
      install: () => Promise.resolve(),
      derive: () => Promise.resolve({ added: [] }),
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

const job = (signal = new AbortController().signal, progress: JobContext['progress'] = () => {}): JobContext => ({
  signal,
  credentials: {},
  progress,
  submitted: () => {},
})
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
it('offers SDXL Turbo without pinning sheet recommendations to new or hand-edited library cards', async () => {
  const page = 'https://huggingface.co/stabilityai/sdxl-turbo'
  const told = { ...MODEL, path: '/told', source: { page }, card: { name: 'told', settings: { steps: 2 } } }
  const register = vi.fn(async () => {})
  const engine = await backend(installed(), [{ ...MODEL, path: '/turbo', source: { page } }, told], register)
  expect(
    engine
      .catalog()
      .models.map(({ id }) => id)
      .sort(),
  ).toEqual(['/told', '/turbo'])
  expect(register).not.toHaveBeenCalled()
})

/** Resolves once the backend's catalog offers model `id`. */
const offered = (b: Backend, id: string) =>
  new Promise<void>((resolve) => {
    const look = () => {
      if (!b.catalog().models.some((m) => m.id === id)) return
      off()
      resolve()
    }
    const off = b.onCatalog(look)
    look()
  })
const noted = async () => (await readFile(notes, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)

describe('the diffusers backend', () => {
  it('offers offline pipelines without advertising a partial import or downloading anything to plan a job', async () => {
    const incomplete: ModelEntry = { ...MODEL, architecture: 'qwen-image-layered', format: 'folder', path: dir }
    const b = await backend(installed(), [incomplete])
    expect(b.catalog().models).toEqual([])
    expect(b.library!.state().items).toEqual([
      expect.objectContaining({ name: 'Qwen-Image-Layered', state: 'available', licence: { name: 'Apache-2.0', commercial: true } }),
      expect.objectContaining({ name: 'IC-Light FC', state: 'available', licence: { name: 'CreativeML OpenRAIL-M', commercial: true } }),
      expect.objectContaining({ name: 'IC-Light FBC', state: 'available', licence: { name: 'CreativeML OpenRAIL-M', commercial: true } }),
    ])
    const qwen = b.library!.state().items.find((item) => item.id === 'qwen-image-layered')!
    expect(qwen.problem).toContain('LayerD')
    expect(qwen.size).toBeGreaterThan(50e9)
    expect(() => b.library!.download(qwen.id)).toThrow('NVIDIA')
    const plan: GenerateRequest = {
      ...request(''),
      model: dir,
      planning: true,
      media: ['source'],
      creation: { studio: { kind: 'layered', layers: 3, resolution: 640 } },
    }
    expect(await b.check!(plan, {})).toMatchObject({ ok: false, reason: expect.stringContaining('模型库') })
    expect(await noted()).toEqual([])
  })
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
    await expect(b.generate(request('crash'), job())).rejects.toMatchObject({
      message: 'Diffusers 本地引擎意外退出，请重试',
      code: 'exited',
      said: expect.stringMatching(/^diffusers 已退出（代码 1）\nFatal Python error/) as unknown,
    })
    await b.generate(request('a fox'), job())
    expect(await noted()).toEqual(['start env-a', 'start env-a'])
  })

  it('says no more than that memory can be why of a server something else ended', async () => {
    const b = await backend(installed())
    await expect(b.generate(request('killed'), job())).rejects.toMatchObject({
      message: 'Diffusers 本地引擎被系统或其他程序结束，内存不足时也会这样，请重试',
      code: 'exited',
      said: 'diffusers 被系统或其他程序结束，内存不足时也会这样（信号 SIGKILL）',
    })
  })

  it("is not ready while the environment gives no Python, and says why in the kernel's words", async () => {
    const why = '未安装运行环境：在「引擎与平台」中安装「Diffusers 运行环境」'
    const b = await backend({ python: new Error(why), change: () => {} })
    expect(b.catalog()).toMatchObject({ ready: false, problem: why })
    // In those words alone: a server that never ran has not exited.
    const failed = await b.generate(request('a fox'), job()).catch((error: unknown) => error)
    expect((failed as Error).message).toBe(why)
  })

  it('says that the server cannot start, keeping why Python ended, and tries again at the next run', async () => {
    const line = 'ImportError: libGL.so.1: cannot open shared object file: No such file or directory'
    await writeFile(pythonIn('env-a'), `#!/usr/bin/env node\nconsole.error(${JSON.stringify(line)}), process.exit(1)`)
    const b = await backend(installed())
    await expect(b.generate(request('a fox'), job())).rejects.toMatchObject({
      message: 'Diffusers 本地引擎无法启动，请在「引擎与平台」中检查',
      said: `diffusers 已退出（代码 1）\n${line}`,
    })
    await writeFile(pythonIn('env-a'), FAKE_PYTHON)
    await expect(b.generate(request('a fox'), job())).resolves.toMatchObject({ seed: 9 })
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

  it.each([
    ['makes the picture', 'a fox', 'made'],
    ['the server crashes', 'crash', '意外退出'],
    ['the run is cancelled', 'wait', 'called off'],
  ])('has its turn on the GPU only while the run is under way, when %s', async (_, prompt, outcome) => {
    const b = await backend(installed())
    const cancel = new AbortController()
    const during: boolean[] = []
    const progress = () => {
      during.push(gpu.leased())
      cancel.abort(new Error('called off'))
    }
    const signal = prompt === 'wait' ? cancel.signal : new AbortController().signal
    const ended = await b.generate(request(prompt), job(signal, progress)).then(
      () => 'made',
      (error: Error) => error.message,
    )
    expect(ended).toContain(outcome)
    expect(during).toEqual(prompt === 'crash' ? [] : [true])
    expect(gpu.leased()).toBe(false)
  })

  it('runs in the vram mode the user set, and fails out of memory with the mode that rules out the placement the server used', async () => {
    const b = await backend(installed())
    settings = { vram: 'low' }
    const failed = await b.generate(request('oom'), job()).catch((error: unknown) => error)
    expect(failed).toMatchObject({ code: 'out_of_memory', fixes: [{ setting: 'vram', value: 'lowest' }] })
    expect(await noted()).toEqual(['start env-a', 'oom low'])
  })

  it('called off while it waits for its turn, rejects with the reason and starts nothing', async () => {
    const b = await backend(installed())
    const other = await gpu.occupy()
    const cancel = new AbortController()
    const waiting = b.generate(request('a fox'), job(cancel.signal))
    cancel.abort(new Error('called off'))
    await expect(waiting).rejects.toThrow('called off')
    other.release()
    expect(gpu.leased()).toBe(false)
    expect(await noted()).toEqual([])
  })

  it('unloads its model when another runtime needs the GPU, and then says it holds nothing', async () => {
    const b = await backend(installed())
    await b.generate(request('a fox'), job())
    expect(gpu.reported()).toBe(5)
    await gpu.free()
    expect(await noted()).toEqual(['start env-a', 'unload'])
    expect(gpu.reported()).toBe(0)
  })

  it('frees nothing, and starts no server, when asked to free memory before any run', async () => {
    await backend(installed())
    await gpu.free()
    expect(await noted()).toEqual([])
  })

  it('makes 5 s of a Wan folder into a video of 81 frames with its poster in the request folder, encoded with the app’s ffmpeg', async () => {
    const wan = join(dir, 'wan')
    await mkdir(wan)
    await writeFile(join(wan, 'model_index.json'), JSON.stringify({ _class_name: 'WanPipeline' }))
    const folder: ModelEntry = { ...MODEL, id: `path:${wan}`, path: wan, kind: 'video', architecture: 'wan', format: 'folder' }
    const b = await backend(installed(), [MODEL, folder])
    await offered(b, wan)
    expect(b.catalog().models.find((m) => m.id === wan)).toMatchObject({ capabilities: ['text-to-video'], limits: { fps: [16] } })
    const made = await b.generate(
      { ...request('a ferret'), kind: 'video', model: wan, width: 832, height: 480, duration: 5, fps: 16 },
      job(),
    )
    expect(made).toEqual({
      seed: 9,
      outputs: [
        {
          kind: 'video',
          file: join(dir, 'video.mp4'),
          mime: 'video/mp4',
          width: 832,
          height: 480,
          duration: 81 / 16,
          fps: 16,
          poster: join(dir, 'poster.png'),
        },
      ],
    })
    expect(await noted()).toEqual(['start env-a', 'video WanPipeline 81 /components/ffmpeg'])
  })
})
