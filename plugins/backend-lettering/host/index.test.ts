import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localGpu, localProcesses, modelOffers } from '@picreation/kernel/testing'
import type {
  Backend,
  DownloadRequest,
  GenerateRequest,
  JobContext,
  ModelEntry,
  PluginContext,
  ProcessService,
  RunSpec,
} from '@picreation/plugin-api'
import { expect, it, onTestFinished } from 'vitest'
import { activate } from './index.ts'

const cpu = process.env['PICREATION_OCR_PYTHON']
const fixtures = process.env['PICREATION_OCR_DIR']
const cuda = process.env['PICREATION_PIXTEXT_PYTHON']
const pix = process.env['PICREATION_PIXTEXT_DIR']
const noCudaBuild = process.platform === 'darwin'
const python = process.platform === 'win32' ? 'python' : 'python3'
const blank = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAQAAAACAAQAAAADMzoqnAAAAKklEQVR4nO3KMQEAAAjDMMC/Z3DADKRv01t/Ez4AAAAAAAAAAAAAAEDoAMBpAf8WsCV5AAAAAElFTkSuQmCC',
  'base64',
)
const job = (signal: AbortSignal): JobContext => ({ signal, credentials: {}, submitted: () => {}, progress: () => {} })
const edit = { box: [0.1, 0.1, 0.9, 0.9] as [number, number, number, number], text: 'OPEN' }
const retype = { kind: 'retype' as const, edits: [edit], verify: true, repairs: 1 }

interface Options {
  run?: ProcessService['run']
  gpu?: boolean
  editor?: boolean
  noOcr?: boolean
  real?: boolean
}

async function setup(options: Options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'lettering-test-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const gpu = localGpu(
    options.gpu
      ? [{ index: 0, name: 'NVIDIA', driver: '580.95', vendor: 'nvidia', totalBytes: 8 * 1024 ** 3, computeCapability: '8.6' }]
      : [],
  )
  const entries: ModelEntry[] = []
  const common = { copies: [], modified: 1, downloaded: false, source: {}, kind: 'other' as const }
  const det = join(root, 'detection'),
    rec = join(root, 'recognition')
  const pixtext = options.real && pix ? resolve(pix) : join(root, 'PixText-MeanFlow')
  const fonts = join(pixtext, 'fonts')
  async function sparse(path: string, size: number) {
    await writeFile(path, '')
    await truncate(path, size)
  }
  if (!options.noOcr) {
    await mkdir(det)
    await mkdir(rec)
    if (options.real) {
      await copyFile(join(fixtures!, 'det.onnx'), join(det, 'inference.onnx'))
      await copyFile(join(fixtures!, 'rec.onnx'), join(rec, 'inference.onnx'))
      await copyFile(join(fixtures!, 'inference.yml'), join(rec, 'inference.yml'))
    } else await sparse(join(rec, 'inference.yml'), 150579)
    entries.push(
      {
        ...common,
        id: 'det',
        format: 'folder',
        path: det,
        size: 9880512,
        card: { name: 'det' },
        sha256: '3846d1dd50826414f1a2f3e8dec59cd9f81d827879b6d1fc1d0ddb490ffa5ecc',
      },
      {
        ...common,
        id: 'rec',
        format: 'folder',
        path: rec,
        size: 21159378,
        card: { name: 'rec' },
        sha256: 'adbc95b8b1d0dcf43e41f16a7299ba2d15d86cb8b3f7710d25cc24bc2f81bd1a',
      },
    )
  }
  if (options.editor) {
    if (!options.real) {
      await mkdir(fonts, { recursive: true })
      await sparse(join(fonts, 'GoNotoCJKCore-v7.0.ttf'), 18499972)
      await sparse(join(fonts, 'OFL-GoNoto.txt'), 4301)
    }
    entries.push({
      ...common,
      id: 'pix',
      format: 'safetensors',
      path: join(pixtext, 'model.safetensors'),
      size: 1907943360,
      card: { name: 'pix' },
      sha256: 'd622bb403165c17853bcb9050e6df97330617df7d22516840f2be719240a08ea',
    })
  }
  const changes = new Set<() => void>()
  const queued: DownloadRequest[] = []
  const models = {
    dir: root,
    list: () => entries,
    onChange: (listener: () => void) => {
      changes.add(listener)
      return () => changes.delete(listener)
    },
  }
  const downloads = {
    list: () => [],
    onProgress: () => () => {},
    cancel: () => {},
    enqueue: async (r: DownloadRequest) => {
      queued.push(r)
      return r.file
    },
  }
  const backends = new Map<string, Backend>()
  const envs: string[] = []
  const context: Partial<PluginContext> = {
    backends: {
      register(b) {
        backends.set(b.id, b)
      },
    },
    models: {
      ...models,
      find: () => [],
      classify: () => {},
      register: async () => {},
      header: async () => null,
      offers: (list) => modelOffers({ models, downloads, dataDir: root, log: () => {} }, list),
    },
    gpu,
    process: options.run ? { ...processes, run: options.run } : processes,
    python: {
      ready: async (id) => {
        envs.push(id)
        return (id === 'pp-ocrv6' ? cpu : cuda) ?? python
      },
      onChange: () => () => {},
      install: async () => {},
      derive: async () => ({ added: [] }),
    },
  }
  activate(context as PluginContext)
  await Promise.all(
    [...backends.values()].map(
      (backend) =>
        new Promise<void>((resolve) => {
          const off = backend.onCatalog(() => {
            off()
            resolve()
          })
        }),
    ),
  )
  const input = join(root, 'input.png'),
    dir = join(root, 'outputs')
  await mkdir(dir)
  await writeFile(input, blank)
  const request: GenerateRequest = {
    model: 'pp-ocrv6-small',
    kind: 'image',
    prompt: '',
    negative: '',
    tier: '',
    vae: '',
    loras: [],
    sampler: '',
    scheduler: '',
    steps: 1,
    cfg: 0,
    shift: 0,
    seed: 0,
    width: 256,
    height: 128,
    media: [input],
    dir,
    creation: { studio: { kind: 'ocr' } },
  }
  const change = { ...request, model: 'pixtext-meanflow', creation: { studio: retype } }
  return {
    input,
    request,
    change,
    envs,
    processes,
    gpu,
    entries,
    queued,
    fonts,
    update: () => changes.forEach((f) => f()),
    ocr: backends.get('pp-ocrv6')!,
    editor: backends.get('pixtext')!,
  }
}

async function document(spec: RunSpec) {
  return JSON.parse(await readFile(spec.args.at(-1)!, 'utf8')) as {
    input: string
    output: string
    report: string
    models: Record<string, string>
    hashes: Record<string, string>
  }
}

it('runs proofing independently of CUDA, refuses unrelated ONNX folders and offers only the missing component', async () => {
  const { ocr, editor, request, envs, entries, update } = await setup()
  expect(ocr.catalog()).toMatchObject({
    ready: true,
    local: true,
    models: [{ processorOnly: true, creative: { studio: { kind: 'ocr' } } }],
  })
  expect(editor.catalog().problem).toContain('NVIDIA')
  expect(await ocr.check!(request, {})).toEqual({ ok: true })
  expect(envs).not.toContain('pixtext')
  const detection = entries[0]!
  detection.sha256 = '0'.repeat(64)
  update()
  expect(ocr.catalog().ready).toBe(false)
  expect((await ocr.check!(request, {})).reason).toContain('PP-OCRv6')
  expect(ocr.library!.state().items[0]).toMatchObject({ state: 'available', size: 9880512 })
})

it('reserves placeholder media for plans, validates the tool, size, text, boxes and bounded verification', async ({ signal }) => {
  const { ocr, editor, request, change } = await setup({ gpu: true, editor: true })
  const plan = { ...request, planning: true as const, media: ['future'] }
  expect(await ocr.check!(plan, {})).toEqual({ ok: true })
  await expect(ocr.generate(plan, job(signal))).rejects.toThrow('原图')
  for (const invalid of [
    { ...plan, planning: undefined },
    { ...plan, references: ['extra'] },
    { ...plan, task: 'erase' },
    { ...plan, media: ['a', 'b'] },
    { ...plan, height: 63 },
    { ...plan, width: 4097 },
    change,
    { ...plan, creation: { studio: { kind: 'ocr' as const, expected: 'x'.repeat(4097) } } },
  ])
    expect((await ocr.check!(invalid, {})).ok).toBe(false)
  for (const invalid of [
    { verify: false },
    { repairs: 3 },
    { repairs: 0.5 },
    { edits: [] },
    { edits: Array(13).fill(edit) },
    { edits: [{ ...edit, text: 'two\nlines' }] },
    { edits: [{ ...edit, box: [0, 1, 0.5, 1] as typeof edit.box }] },
  ])
    expect((await editor.check!({ ...change, creation: { studio: { ...retype, ...invalid } } }, {})).ok).toBe(false)
})

it.skipIf(noCudaBuild)('never queues PixText when the actual device probe fails, and releases the GPU', async () => {
  const { editor, gpu, queued } = await setup({
    gpu: true,
    run: async ({ args, onLine }) => {
      expect(args.at(-1)).toBe('--probe')
      onLine?.('stdout', '{"error":"DEVICE"}')
      return { code: 1, tail: ['private path'] }
    },
  })
  const library = editor.library!
  const failed = new Promise<void>((resolve) =>
    library.onChange(() => {
      if (library.state().items[0]?.state === 'failed') resolve()
    }),
  )
  library.download('pixtext-meanflow')
  await failed
  expect(library.state().items[0]?.problem).toContain('BF16')
  expect(queued).toEqual([])
  expect(gpu.leased()).toBe(false)
})

it.skipIf(noCudaBuild)('offers only the pinned MeanFlow weights, OFL font and notice when OCR is installed', async () => {
  const { editor, queued } = await setup({ gpu: true, run: async () => ({ code: 0, tail: [] }) })
  const library = editor.library!
  const done = new Promise<void>((resolve) =>
    library.onChange(() => {
      if (queued.length === 3) resolve()
    }),
  )
  library.download('pixtext-meanflow')
  await done
  expect(queued.map((q) => q.file.split('/').at(-1)).sort()).toEqual(['GoNotoCJKCore-v7.0.ttf', 'OFL-GoNoto.txt', 'model.safetensors'])
  for (const file of queued) {
    expect(file.urls[0]).toMatch(/^https:\/\/huggingface.co\/ATH-MaaS\/PixText\/resolve\/[0-9a-f]{40}\/models\/PixText-MeanFlow\//)
    expect(file.sha256).toMatch(/^[0-9a-f]{64}$/)
  }
})

it.skipIf(noCudaBuild)(
  'returns OCR evidence and unresolved edit numbers without exposing private text or leaving the request behind',
  async ({ signal }) => {
    let received: Awaited<ReturnType<typeof document>> | undefined
    const { editor, change, gpu } = await setup({
      gpu: true,
      editor: true,
      run: async (spec) => {
        received = await document(spec)
        await copyFile(received.input, received.output)
        await writeFile(
          received.report,
          JSON.stringify({ width: 256, height: 128, lines: [], passes: 2, mismatches: [0], truncated: false }),
        )
        return { code: 0, tail: [] }
      },
    })
    const made = await editor.generate(change, job(signal))
    expect(made.studioData).toEqual({ lines: [], passes: 2 })
    expect(made.seed).toBe(0)
    expect(made.note).toContain('第 1 处仍未通过复检')
    expect(made.note).not.toContain(edit.text)
    expect(made.note).toContain('Go Noto')
    expect(gpu.leased()).toBe(false)
    expect(Object.keys(received!.models).sort()).toEqual(['det', 'dict', 'fallback', 'pixtext', 'rec'])
    expect(await readdir(dirname(made.outputs[0]!.file))).toEqual(['image.png'])
  },
)

it.skipIf(noCudaBuild)(
  'unverified retyping works without OCR and authenticates an explicitly supplied primary font',
  async ({ signal }) => {
    let received: Awaited<ReturnType<typeof document>> | undefined
    const { editor, change, fonts } = await setup({
      gpu: true,
      editor: true,
      noOcr: true,
      run: async (spec) => {
        received = await document(spec)
        spec.onLine?.('stdout', '{"error":"FONT"}')
        return { code: 1, tail: ['do-not-log'] }
      },
    })
    expect((await editor.check!(change, {})).reason).toContain('PP-OCRv6')
    const primary = join(fonts, 'AlibabaPuHuiTi-3-55-Regular.ttf')
    await writeFile(primary, 'wrong font')
    const only = { ...change, creation: { studio: { ...retype, verify: false, repairs: 0 } } }
    await expect(editor.generate(only, job(signal))).rejects.toMatchObject({ message: expect.stringContaining('字体'), said: 'FONT' })
    expect(received!.models.font).toBe(primary)
    expect(received!.hashes.font).toBe('be33bc8d45ced30fa5c542f6f056565baf85003d4e079522110d76016f8a04e2')
    expect(received!.models).not.toHaveProperty('det')
    expect(await readdir(change.dir)).toEqual([])
  },
)

it('removes all scratch data on cancellation, preserving the original input and cancellation reason', async () => {
  const stop = new AbortController()
  const { ocr, request, input } = await setup({
    run: async (spec) => {
      const message = await document(spec)
      await writeFile(message.output, 'incomplete')
      stop.abort(new Error('cancelled'))
      throw spec.signal!.reason
    },
  })
  await expect(ocr.generate(request, job(stop.signal))).rejects.toThrow('cancelled')
  expect(await readdir(request.dir)).toEqual([])
  expect(await readFile(input)).toEqual(blank)
})

it('rejects out-of-bounds OCR evidence even if the PNG is complete', async ({ signal }) => {
  const { ocr, request } = await setup({
    run: async (spec) => {
      const message = await document(spec)
      await copyFile(message.input, message.output)
      const lines = [{ text: 'untrusted', score: 1, box: [0, 0, 1.1, 1] }]
      await writeFile(message.report, JSON.stringify({ width: 256, height: 128, lines, truncated: false, mismatches: [] }))
      return { code: 0, tail: [] }
    },
  })
  await expect(ocr.generate(request, job(signal))).rejects.toThrow('识别结果')
  expect(await readdir(request.dir)).toEqual([])
})

it('returns a private, actionable input failure through the supervised Python process before reading weights', async ({ signal }) => {
  const { input, request, ocr } = await setup()
  await writeFile(input, 'not a picture')
  await expect(ocr.generate(request, job(signal))).rejects.toMatchObject({ message: expect.stringContaining('重新导入'), said: 'INPUT' })
  expect(await readdir(request.dir)).toEqual([])
})

it('checks OCR and MeanFlow geometry, validation and repair logic with the worker tests', { timeout: 120_000 }, async ({ signal }) => {
  const processes = localProcesses(() => {})
  onTestFinished(() => processes.close())
  const script = fileURLToPath(new URL('../python/lettering.test.py', import.meta.url))
  const result = await processes.run({
    name: 'Lettering tests',
    command: cuda ?? cpu ?? python,
    args: ['-EsBu', '-X', 'utf8', script],
    signal,
  })
  expect(result.code, result.tail.join('\n')).toBe(0)
})

// Opt in with the locked CPU Python and the two official inference.onnx files as det.onnx / rec.onnx plus inference.yml.
it.skipIf(!cpu || !fixtures)(
  'reads real printed lettering on the CPU and flags the deliberate typo',
  { timeout: 60_000 },
  async ({ signal }) => {
    const { request, input, ocr, processes } = await setup({ real: true })
    const script = `from PIL import Image,ImageDraw; import sys; im=Image.new('RGB',(512,192),'white'); ImageDraw.Draw(im).text((40,38),'OPEN',fill='black',font_size=96); im.save(sys.argv[1])`
    const result = await processes.run({ name: 'OCR fixture', command: cpu!, args: ['-IB', '-c', script, input], signal })
    expect(result.code, result.tail.join('\n')).toBe(0)
    const made = await ocr.generate(
      { ...request, width: 512, height: 192, creation: { studio: { kind: 'ocr', expected: 'OPFN' } } },
      job(signal),
    )
    expect(made.outputs[0]).toMatchObject({ kind: 'image', width: 512, height: 192 })
    expect(made.studioData?.lines).toMatchObject([{ text: 'OPEN' }])
    expect(made.studioData!.lines![0]!.score).toBeGreaterThan(0.8)
    expect(made.note).toContain('第 1 行')
  },
)

it.skipIf(!cuda || !pix)('runs MeanFlow on an actual CUDA device without loading OCR', { timeout: 300_000 }, async ({ signal }) => {
  const { change, editor, input, processes } = await setup({ gpu: true, real: true, editor: true, noOcr: true })
  const print = `from PIL import Image,ImageDraw; import sys; im=Image.new('RGB',(512,256),'white'); ImageDraw.Draw(im).text((120,70),'OPFN',fill='black',font_size=96); im.save(sys.argv[1])`
  const printed = await processes.run({ name: 'PixText fixture', command: cuda!, args: ['-IB', '-c', print, input], signal })
  expect(printed.code, printed.tail.join('\n')).toBe(0)
  const made = await editor.generate(
    {
      ...change,
      width: 512,
      height: 256,
      creation: { studio: { kind: 'retype', edits: [{ box: [0.22, 0.3, 0.79, 0.71], text: 'OPEN' }], verify: false, repairs: 0 } },
    },
    job(signal),
  )
  const compare = `from PIL import Image,ImageChops; import sys; a,b=[Image.open(p).convert('RGB') for p in sys.argv[1:]]; diff=ImageChops.difference(a,b); assert diff.getbbox() and not diff.crop((0,0,32,256)).getbbox()`
  const verified = await processes.run({
    name: 'PixText pixels',
    command: cuda!,
    args: ['-IB', '-c', compare, input, made.outputs[0]!.file],
    signal,
  })
  expect(verified.code, verified.tail.join('\n')).toBe(0)
  expect(made.studioData).toBeUndefined()
})
