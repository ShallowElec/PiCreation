import { mkdtemp, rm, stat } from 'node:fs/promises'
import { release } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Backend, GenerateRequest, JobContext, Made, PluginContext } from '@picreation/plugin-api'
import { LAMA, LAMA_NAME, MATTE, offer, weights } from './models.ts'

const ID = 'layerd'
const SCRIPT = fileURLToPath(new URL('../python/layerd.py', import.meta.url))
// Match the layer editor. Even twelve full layers plus the preview fit its 256 Mi-pixel budget.
const SIDE = 8192
const PIXELS = 16 * 1024 ** 2
const FILE_BYTES = 64 * 1024 ** 2
const TOO_LARGE = '设计稿过大，请将原图缩小到长边不超过 8192 像素、总像素不超过 4096 × 4096 后重试'
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e))

function fits(width: number, height: number): boolean {
  return (
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    width > 0 &&
    height > 0 &&
    Math.max(width, height) <= SIDE &&
    width * height <= PIXELS
  )
}

function unsupported(): string | undefined {
  if (process.platform === 'darwin') {
    if (process.arch !== 'arm64' || parseInt(release()) < 23) return 'LayerD 需要 Apple 芯片和 macOS 14 或更高版本'
  } else if (
    process.platform === 'win32' ? process.arch !== 'x64' : process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)
  ) {
    return '此系统没有可用的 LayerD 处理器运行环境'
  }
  return undefined
}

function missing({ matte, lama }: ReturnType<typeof weights>): string | undefined {
  if (matte && lama) return undefined
  const parts = [!matte && 'LayerD BiRefNet', !lama && 'LaMa'].filter(Boolean).join(' 和 ')
  return `缺少 ${parts}，请在「模型库」中下载 LayerD 的模型或导入对应版本`
}

interface Run {
  input: string
  layers: number
  matte: string
  lama: string
  python: string
}

/** Planning may name a picture that has not been made yet. A run never gets that exemption. */
async function prepare(context: PluginContext, r: GenerateRequest, planning: boolean): Promise<Run | string> {
  const spec = r.creation?.studio
  if (r.kind !== 'image' || r.task || r.model !== ID || spec?.kind !== ID) return '请使用 LayerD 的「设计稿拆层」工具'
  const { layers } = spec
  if (!Number.isInteger(layers) || layers < 2 || layers > 12) return '目标图层数需要是 2 到 12 之间的整数'
  const input = r.media?.[0]
  if (!input || r.media?.length !== 1 || r.init || r.mask || r.control || r.references?.length || r.firstFrame || r.lastFrame)
    return '设计稿拆层只接收一张原图'
  if (!fits(r.width, r.height)) return TOO_LARGE
  const platform = unsupported()
  if (platform) return platform
  const found = weights(context.models.list())
  if (!found.matte || !found.lama) return missing(found)!
  if (!planning) {
    const file = isAbsolute(input) && /\.(?:png|jpe?g|webp)$/i.test(input) ? await stat(input).catch(() => undefined) : undefined
    if (!file?.isFile()) return '无法读取设计稿，请重新选择 PNG、JPEG 或 WebP 图片'
    if (file.size > FILE_BYTES) return '设计稿文件超过 64 MiB，请缩小原图后重试'
  }
  const python = await context.python.ready(ID)
  return { input, layers, matte: found.matte, lama: found.lama, python }
}

function failure(code: number | null, tail: string[]): Error {
  const reason =
    code === 2
      ? '无法读取设计稿，请重新选择 PNG、JPEG 或 WebP 图片'
      : code === 3
        ? TOO_LARGE
        : code === 4
          ? 'LayerD 模型校验失败，请在「模型库」中移除损坏的模型并重新下载'
          : 'LayerD 拆层失败，请检查运行环境和剩余内存'
  return Object.assign(new Error(reason), { code: 'layerd', said: tail.join('\n') })
}

/** One short-lived process per design. Cancellation and plugin shutdown both stop PyTorch even inside a convolution. */
async function generate(context: PluginContext, r: GenerateRequest, { signal, progress }: JobContext): Promise<Made> {
  if (signal.aborted) throw signal.reason
  const run = await prepare(context, r, false)
  if (typeof run === 'string') throw new Error(run)
  const { input, layers, matte, lama, python } = run
  const dir = await mkdtemp(join(r.dir, 'layerd-'))
  try {
    let count = 0,
      width = 0,
      height = 0
    progress({ phase: '加载模型' })
    const { code, tail } = await context.process.run({
      name: 'LayerD',
      command: python,
      args: ['-EsBu', SCRIPT, input, dir, String(layers), String(SIDE), String(PIXELS), matte, MATTE.sha256, lama, LAMA.sha256],
      signal,
      log: { stderr: 'python' },
      onLine(stream, line) {
        if (stream !== 'stdout') return
        const step = /^(matte|fill) (\d+)$/.exec(line)
        if (step) {
          const i = Number(step[2]),
            filling = step[1] === 'fill'
          progress({ phase: filling ? `补绘第 ${i} 层下方` : `提取第 ${i} 层`, fraction: (i - 1 + (filling ? 0.7 : 0.1)) / layers })
        }
        const done = /^done (\d+) (\d+) (\d+)$/.exec(line)
        if (done) [count, width, height] = [Number(done[1]), Number(done[2]), Number(done[3])]
      },
    })
    if (signal.aborted) throw signal.reason
    if (code !== 0 || count < 1 || count > layers || !fits(width, height)) throw failure(code, tail)
    // Foregrounds are extracted from the top down. The editor paints from the background upwards.
    const stack = Array.from({ length: count - 1 }, (_, i) => `${count - 1 - i}.png`)
    const files = ['composite.png', 'background.png', ...stack].map((name) => join(dir, name))
    for (const file of files) {
      const info = await stat(file).catch(() => undefined)
      if (!info?.isFile() || !info.size) throw failure(code, tail)
      if (info.size > FILE_BYTES) throw new Error('拆层生成的 PNG 文件超过 64 MiB，请缩小原图后重试')
    }
    if (signal.aborted) throw signal.reason
    progress({ phase: '完成拆层', fraction: 1 })
    return {
      outputs: files.map((file) => ({
        kind: 'image',
        file,
        mime: 'image/png',
        width,
        height,
      })),
      ...(count < layers && { note: count === 1 ? '未识别到可分离的前景，保留原图一层。' : `LayerD 识别出 ${count} 个图层，已提前结束。` }),
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw signal.aborted ? signal.reason : error
  }
}

export function activate(context: PluginContext): void {
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((listener) => listener())
  let environment: string | undefined = '正在检查 LayerD 运行环境'
  let revision = 0
  async function inspect() {
    const current = ++revision
    const reason = await context.python.ready(ID).then(() => undefined, errorMessage)
    if (current !== revision) return
    environment = reason
    changed()
  }
  context.models.classify({ kind: 'other', architecture: 'lama-onnx', folder: [LAMA_NAME] })
  const backend: Backend = {
    id: ID,
    library: context.models.offers(() => [offer(context.models.list())]),
    catalog() {
      const found = weights(context.models.list())
      const need = missing(found)
      const problem = unsupported() ?? environment ?? need
      return {
        local: true,
        ready: !problem,
        ...(problem && { problem }),
        ...(need && !environment && { noModels: true }),
        note: '在本机处理器上逐层提取设计元素，用 LaMa 补绘背景。',
        models: [
          {
            id: ID,
            name: 'LayerD',
            tiers: [],
            takes: [],
            processorOnly: true,
            capabilities: ['studio-image'],
            creative: { studio: { kind: ID, maxInputs: 1 } },
            ...(found.matte && { file: found.matte, sha256: MATTE.sha256 }),
            ...(need && { lacking: ['LayerD · BiRefNet + LaMa'], note: need }),
          },
        ],
        capabilities: ['studio-image'],
        vaes: [],
        loras: [],
        samplers: [],
        schedulers: [],
        controls: [],
      }
    },
    onCatalog(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async check(r) {
      const run = await prepare(context, r, !!r.planning).catch(errorMessage)
      return typeof run === 'string' ? { ok: false, reason: run } : { ok: true }
    },
    generate: (r, job) => generate(context, r, job),
  }
  context.backends.register(backend)
  context.models.onChange(changed)
  context.python.onChange(ID, () => void inspect())
  void inspect()
}
