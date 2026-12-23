import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os, { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { localProcesses } from '@picreation/kernel/testing'
import type { Backend, GenerateRequest, ModelEntry, PluginContext } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { activate } from './index.ts'
import { MODELS } from './models.ts'

/**
 * The environment's Python, as a fake server: it notes in notes.txt each start, with its environment, and each task's
 * request. It answers a task with a picture's size, or as the task's `say` tells it: it exits, sends that error, or for
 * `wait` sends nothing until the task is cancelled.
 */
const FAKE_PYTHON = `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const note = (line) => fs.appendFileSync(path.join(__dirname, '..', 'notes.txt'), line + '\\n')
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
note('start ' + path.basename(__dirname))
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (method === 'cancel') {
    send({ id: params.id, error: { code: 'cancelled', message: 'cancelled' } })
    return send({ id, result: {} })
  }
  if (params.say === 'exit') process.exit(1)
  if (params.say === 'wait') return
  if (params.say) return send({ id, error: { code: params.say, message: 'decoder.onnx: bad file' } })
  note(JSON.stringify({ method, params }))
  send({ id, result: { width: 640, height: 480 } })
})
`

let dir = ''
let processes = localProcesses(() => {})
const pythonIn = (env: string) => join(dir, env, 'python')

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'onnx-backend-'))
  for (const env of ['env-a', 'env-b']) {
    await mkdir(dirname(pythonIn(env)))
    await writeFile(pythonIn(env), FAKE_PYTHON, { mode: 0o755 })
  }
})

afterEach(async () => {
  vi.useRealTimers()
  await processes.close()
  processes = localProcesses(() => {})
  await rm(dir, { recursive: true, force: true })
})

const [sam, birefnet, lama, depth] = MODELS.map((m) => ({
  architecture: m.id,
  path: `/models/${m.id}`,
  card: { name: m.name, licence: m.licence },
}))

/** The environment as the kernel gives it: its Python, or why there is none; `change` is the kernel saying it changed. */
interface Env {
  python: string | Error
  change(): void
}
const installed = (): Env => ({ python: pythonIn('env-a'), change: () => {} })

/** The backend the plugin registers over `library` and `env`, once it has looked at `env`, and what it names in the library. */
async function backend(env: Env, library: Partial<ModelEntry>[] = [sam!]) {
  let registered: Backend | null = null
  const register = vi.fn(() => Promise.resolve())
  const context = {
    log: () => {},
    backends: { register: (b: Backend) => (registered = b) },
    models: { dir, list: () => library, onChange: () => () => {}, register, classify: () => {} },
    downloads: { list: () => [], onProgress: () => () => {} },
    process: processes,
    python: {
      ready: () => (env.python instanceof Error ? Promise.reject(env.python) : Promise.resolve(env.python)),
      onChange: (_: string, listener: () => void) => {
        env.change = listener
        return () => {}
      },
    },
  }
  activate(context as unknown as PluginContext)
  const b = registered! as Backend
  await vi.waitFor(() => expect(b.catalog().problem).not.toBe('正在检查 ONNX Runtime 运行环境'))
  return { b, register }
}

/** Has `b` select an object, with a server that answers as `say` tells it. */
const select = (b: Backend, say?: string, signal = new AbortController().signal) =>
  b.generate(
    {
      task: 'segment',
      model: sam!.path,
      media: ['/in.png'],
      dir,
      params: { points: [], ...(say && { say }) },
    } as unknown as GenerateRequest,
    { signal, credentials: {}, progress: () => {}, submitted: () => {} },
  )
const noted = async () => (await readFile(join(dir, 'notes.txt'), 'utf8')).trim().split('\n')
const starts = async () => (await noted()).filter((line) => line.startsWith('start'))

describe('on a system', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform)
    vi.restoreAllMocks()
  })

  it.each<[string, NodeJS.Platform, { release?: string; glibc?: string }, string | undefined]>([
    ['macOS 13 needs a newer one', 'darwin', { release: '22.6.0' }, '需要 macOS 14'],
    ['macOS 14 has a build', 'darwin', { release: '23.0.0' }, undefined],
    ['Linux with musl has none', 'linux', {}, '不支持此系统'],
    ['Linux with glibc has a build', 'linux', { glibc: '2.39' }, undefined],
    ['Windows has a build', 'win32', {}, undefined],
  ])('%s, and one without is never offered its download', async (_, on, { release = '6.8.0', glibc }, why) => {
    Object.defineProperty(process, 'platform', { value: on })
    vi.spyOn(os, 'release').mockReturnValue(release)
    vi.spyOn(process.report, 'getReport').mockReturnValue({ header: { glibcVersionRuntime: glibc } })
    const { b } = await backend({ python: new Error('未安装运行环境'), change: () => {} })
    expect([b.library!.state().unsupported, b.catalog().problem]).toEqual([why, why ?? '未安装运行环境'])
  })
})

it('has the server do a task with the files of its model by part, and answers with the picture it wrote', async () => {
  const { b } = await backend(installed())
  const made = await select(b)
  expect(made).toEqual({ outputs: [{ kind: 'image', file: join(dir, 'picture.png'), mime: 'image/png', width: 640, height: 480 }] })
  expect(JSON.parse((await noted())[1]!)).toEqual({
    method: 'segment',
    params: {
      media: ['/in.png'],
      points: [],
      model: { encoder: join(sam!.path, 'sam2.1-small-encoder.onnx'), decoder: join(sam!.path, 'sam2.1-small-decoder.onnx') },
      output: join(dir, 'picture.png'),
    },
  })
})

it.each([
  ['a model that does not load', 'model', '无法加载「SAM 2.1 Small」：在「模型库」中删除后重新下载'],
  ['too little memory', 'memory', '内存不足：关闭其他程序后重试'],
  ['what has no words of its own', 'error', '处理图片时出错：重试，仍出错时在「引擎与平台」中查看 ONNX Runtime 的日志'],
  ['the server’s end', 'exit', 'ONNX Runtime 已退出'],
])('says in words what stopped a task, such as %s, and does the next', async (_, say, words) => {
  const { b } = await backend(installed())
  await expect(select(b, say)).rejects.toThrow(words)
  await expect(select(b)).resolves.toMatchObject({ outputs: [{ width: 640 }] })
})

it('says about how long a task takes, for its button and for its progress', async () => {
  const { b } = await backend(installed())
  const seconds = expect.any(Number) as number
  expect(await b.check!({ model: sam!.path } as GenerateRequest, {})).toEqual({ ok: true, seconds })
  expect(b.catalog().models).toMatchObject([{ name: 'SAM 2.1 Small', seconds }])
})

it('ends a cancelled task in the middle, with why it was called off', async () => {
  const { b } = await backend(installed())
  const cancel = new AbortController()
  const waiting = select(b, 'wait', cancel.signal)
  await select(b)
  cancel.abort(new Error('called off'))
  await expect(waiting).rejects.toThrow('called off')
  expect(await starts()).toHaveLength(1)
})

it('stops the server once it has had no task for five minutes, and starts it again for the next', async () => {
  const { b } = await backend(installed())
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const cancel = new AbortController()
  const waiting = select(b, 'wait', cancel.signal)
  await select(b)
  // One task still runs, so the time does not count yet.
  vi.advanceTimersByTime(5 * 60_000)
  cancel.abort(new Error('called off'))
  await expect(waiting).rejects.toThrow('called off')
  vi.advanceTimersByTime(5 * 60_000 - 1)
  await select(b)
  expect(await starts()).toHaveLength(1)
  vi.advanceTimersByTime(5 * 60_000)
  await select(b)
  expect(await starts()).toHaveLength(2)
})

it('starts the server with the new Python once the environment changed', async () => {
  const env = installed()
  const { b } = await backend(env)
  await select(b)
  env.python = pythonIn('env-b')
  env.change()
  await vi.waitFor(async () => {
    await select(b)
    expect(await starts()).toEqual(['start env-a', 'start env-b'])
  })
})

it.each([
  ['the environment’s own words while there is none', new Error('未安装运行环境'), [sam!], { problem: '未安装运行环境' }],
  ['no model while the library has none of its', null, [], { problem: '未找到模型：在「模型库」中下载', noModels: true }],
])('is not ready and says %s', async (_, python, library, said) => {
  const { b } = await backend({ ...installed(), ...(python && { python }) }, library)
  expect(b.catalog()).toMatchObject({ ready: false, ...said })
})

it('offers each model for its one task, at the lowest quality level', async () => {
  const { b } = await backend(installed(), [sam!, birefnet!, lama!, depth!])
  expect(b.catalog()).toMatchObject({
    ready: true,
    models: [
      { name: 'SAM 2.1 Small', tiers: ['turbo'], capabilities: ['segment'] },
      { name: 'BiRefNet Lite', tiers: ['turbo'], capabilities: ['remove-background'] },
      { name: 'LaMa', tiers: ['turbo'], capabilities: ['erase'] },
      { name: 'Depth Anything V2 Small', tiers: ['turbo'], capabilities: ['depth'] },
    ],
  })
})

it('gives a model’s folder its name and licence, once', async () => {
  const { register } = await backend(installed(), [{ ...sam!, card: { name: 'sam2.1-hiera-small' } }, birefnet!])
  expect(register.mock.calls).toEqual([[{ path: sam!.path, card: { name: 'SAM 2.1 Small', licence: 'Apache-2.0' } }]])
})
