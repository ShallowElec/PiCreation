import { mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises'
import { release, totalmem } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Backend, GenerateRequest, JobContext, Made, PluginContext, StudioData, StudioSpec } from '@picreation/plugin-api'

const ID = 'semantic'
const MODEL = 'efficientsam3-ev-m'
const SHA256 = '086b04b2e7da7cc98aa4621b70c7291608aa9d187357b98d03bd4d6533ed5a17'
const BYTES = 468394477
const SCRIPT = fileURLToPath(new URL('../python/segment.py', import.meta.url))
const LIMIT = 64 * 1024 ** 2
const TERMS =
  '请核对 SAM 许可（https://github.com/facebookresearch/sam3/blob/main/LICENSE）及 MobileCLIP 模型条款（限非商业科研，https://github.com/apple/ml-mobileclip/blob/main/LICENSE_MODELS）。'
const IMPORT = `${TERMS}获授权后从 https://huggingface.co/Simon7108528/EfficientSAM3/tree/85b05896928f974e308f889d7ccb2eefc069de98/efficientsam3_ft 获取 EV-M 完整版 efficientsam3_efficientvit.pt，在「模型库」导入文件。`
const ENV = '请在「引擎与平台」中安装或修复 EfficientSAM3 运行环境'
const SIZE = '请使用宽高均在 64 到 4096 像素之间的图片'
const IMAGE = '无法读取选区原图，请重新选择 PNG、JPEG 或 WebP 静态图片'
const CORRUPT = 'EfficientSAM3 EV-M 模型校验失败，请重新导入官方完整版 efficientsam3_efficientvit.pt'
const FAILED = 'EfficientSAM3 语义选区失败，请检查运行环境、剩余内存和磁盘空间'
const INCOMPLETE = '选区图层或蒙版不完整，请检查可用空间后重试'
const errors = new Map([
  [2, IMAGE],
  [3, SIZE],
  [4, CORRUPT],
  [5, '选区词超过 14 个英文子词，请缩短描述后重试'],
  [6, '未找到匹配的可见对象，请降低置信度阈值或换一个简短的英文名称'],
])
const stages = new Map([
  ['load', { phase: '校验并加载 EV-M', fraction: 0.1 }],
  ['encode', { phase: '编码图片和选区词', fraction: 0.25 }],
  ['ground', { phase: '定位匹配对象', fraction: 0.55 }],
  ['extract', { phase: '提取透明图层和黑白蒙版', fraction: 0.85 }],
])

function unsupported() {
  const { platform, arch } = process
  if (platform === 'darwin') {
    if (arch !== 'arm64' || parseInt(release()) < 23) return 'EfficientSAM3 需要 Apple 芯片和 macOS 14 或更高版本'
  } else if (platform === 'win32' ? arch !== 'x64' : platform !== 'linux' || !['x64', 'arm64'].includes(arch)) {
    return '此系统不支持 EfficientSAM3 处理器运行环境'
  }
  if (totalmem() < 6 * 1024 ** 3) return 'EfficientSAM3 需要至少 6 GiB 系统内存'
}

function weights(context: PluginContext) {
  // The release contains SAM and MobileCLIP weights. Never offer a download or infer authorization from a filename.
  return context.models.list().find((m) => m.format === 'ckpt' && m.size === BYTES && m.sha256 === SHA256)?.path
}

const side = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 64 && n <= 4096
const unit = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 1

function exact<K extends string>(value: unknown, ...keys: K[]): value is Record<K, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

function concept(value: unknown): Extract<StudioSpec, { kind: 'concept' }> | undefined {
  if (!exact(value, 'kind', 'query', 'threshold', 'limit')) return
  const { kind, threshold, limit } = value
  if (kind !== 'concept' || typeof value.query !== 'string' || !unit(threshold)) return
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 12) return
  const query = value.query.trim()
  if (!query || query.length > 120 || /\p{Cc}/u.test(query)) return
  return { kind, query, threshold, limit }
}

async function prepare(context: PluginContext, r: GenerateRequest, planning: boolean) {
  const spec = concept(r.creation?.studio)
  if (r.kind !== 'image' || r.task || r.model !== MODEL || !spec)
    return '请使用语义选区，填写英文选区词、0 到 1 的置信度阈值和 1 到 12 的对象数量'
  if (!/^[ -~]+$/.test(spec.query) || !/[a-z]/i.test(spec.query)) return '请使用简短的英文选区词，如 red car；也可交给小派翻译'
  const input = r.media?.[0]
  if (
    !input ||
    r.media?.length !== 1 ||
    r.init ||
    r.mask ||
    r.references?.length ||
    r.control ||
    r.firstFrame ||
    r.lastFrame ||
    r.loras.length ||
    r.vae
  )
    return '语义选区只接收一张原图，不支持附加输入或 LoRA'
  if (!side(r.width) || !side(r.height)) return SIZE
  const problem = unsupported()
  if (problem) return problem
  const model = weights(context)
  if (!model) return IMPORT
  if (!planning) {
    const info = isAbsolute(input) && /\.(png|jpe?g|webp)$/i.test(input) ? await stat(input).catch(() => undefined) : undefined
    if (!info?.isFile() || !info.size) return IMAGE
    if (info.size > LIMIT) return '图片超过 64 MiB，请缩小原图后重试'
    const local = await stat(model).catch(() => undefined)
    if (!local?.isFile() || local.size !== BYTES) return CORRUPT
  }
  const python = await context.python.ready(ID).catch(() => undefined)
  return python ? { input, model, python, spec } : ENV
}

class SelectionError extends Error {
  code = ID
}

function validInstances(value: unknown, threshold: number, limit: number): value is NonNullable<StudioData['instances']> {
  if (!Array.isArray(value) || !value.length || value.length > limit) return false
  let previous = threshold
  for (const instance of value) {
    if (!exact(instance, 'box', 'score')) return false
    const { box, score } = instance
    if (!unit(score) || score <= threshold || score < previous) return false
    if (!Array.isArray(box) || box.length !== 4 || !box.every(unit) || box[0]! >= box[2]! || box[1]! >= box[3]!) return false
    previous = score
  }
  return true
}

async function outputs(dir: string, report: string, threshold: number, limit: number): Promise<Made> {
  const data: unknown = JSON.parse(report)
  if (!exact(data, 'width', 'height', 'instances')) throw new SelectionError(INCOMPLETE)
  const { width, height, instances } = data
  if (!side(width) || !side(height) || !validInstances(instances, threshold, limit)) throw new SelectionError(INCOMPLETE)
  const group = (prefix: string) => Array.from({ length: instances.length }, (_, i) => `${prefix}-${instances.length - i}.png`)
  const names = ['preview.png', ...group('layer'), ...group('mask')]
  const header = Buffer.alloc(26)
  const files = []
  for (const name of names) {
    const file = join(dir, name)
    const stream = await open(file, 'r').catch(() => undefined)
    if (!stream) throw new SelectionError(INCOMPLETE)
    try {
      if ((await stream.stat()).size > LIMIT) throw new SelectionError('生成的 PNG 超过 64 MiB，请缩小原图后重试')
      const { bytesRead } = await stream.read(header, 0, header.length, 0)
      // PNG IHDR: dimensions, 8-bit depth and truecolor with alpha (6) or grayscale (0).
      if (
        bytesRead !== header.length ||
        header.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
        header.readUInt32BE(16) !== width ||
        header.readUInt32BE(20) !== height ||
        header[24] !== 8 ||
        header[25] !== (name.startsWith('mask-') ? 0 : 6)
      )
        throw new SelectionError(INCOMPLETE)
    } finally {
      await stream.close()
    }
    files.push({ kind: 'image' as const, file, mime: 'image/png', width, height })
  }
  return { outputs: files, studioData: { instances } }
}

async function generate(context: PluginContext, r: GenerateRequest, { signal, progress }: JobContext): Promise<Made> {
  if (signal.aborted) throw signal.reason
  const run = await prepare(context, r, false)
  if (typeof run === 'string') throw new SelectionError(run)
  const { python, input, model, spec } = run
  const dir = await mkdtemp(join(r.dir, 'semantic-')).catch(() => undefined)
  if (!dir) throw new SelectionError('无法创建选区结果目录，请检查磁盘空间和写入权限')
  try {
    progress({ phase: '准备语义选区' })
    // The private request is unlinked as soon as the worker reads it; never put a phrase on the command line.
    await writeFile(join(dir, 'request.json'), JSON.stringify({ ...spec, input, model, sha256: SHA256, bytes: BYTES }), { mode: 0o600 })
    let report = ''
    const { code } = await context.process.run({
      name: 'EfficientSAM3 EV-M',
      command: python,
      args: ['-EsBu', SCRIPT, dir],
      signal,
      env: { HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
      log: { skip: true },
      onLine(stream, line) {
        if (stream !== 'stdout') return
        const stage = stages.get(line)
        if (stage) progress(stage)
        if (line.startsWith('done ')) report = line.slice(5)
      },
    })
    if (signal.aborted) throw signal.reason
    if (code !== 0) throw new SelectionError(errors.get(code ?? -1) ?? FAILED)
    const made = await outputs(dir, report, spec.threshold, spec.limit)
    if (signal.aborted) throw signal.reason
    progress({ phase: '完成语义选区', fraction: 1 })
    return made
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    if (signal.aborted) throw signal.reason
    throw error instanceof SelectionError ? error : new SelectionError(FAILED)
  }
}

export function activate(context: PluginContext): void {
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((listener) => listener())
  let environment: string | undefined = '正在检查 EfficientSAM3 运行环境'
  let revision = 0
  async function inspect() {
    const current = ++revision
    const ready = await context.python.ready(ID).then(
      () => true,
      () => false,
    )
    if (current !== revision) return
    environment = ready ? undefined : ENV
    changed()
  }
  const backend: Backend = {
    id: ID,
    catalog() {
      const file = weights(context)
      const unfit = unsupported()
      const problem = unfit ?? environment ?? (file ? undefined : IMPORT)
      return {
        local: true,
        ready: !problem,
        ...(problem && { problem }),
        ...(!file && !environment && !unfit && { noModels: true }),
        note: '在本机处理器上用英文短语找出同类对象，分别导出透明图层和黑白蒙版。',
        models: [
          {
            id: MODEL,
            name: 'EfficientSAM3 EV-M',
            tiers: [],
            takes: [],
            processorOnly: true,
            capabilities: ['studio-image'],
            creative: { studio: { kind: 'concept', maxInputs: 1 } },
            ...(unfit && { unfit }),
            ...(file ? { file, sha256: SHA256, note: TERMS } : { lacking: ['EfficientSAM3 EV-M'], note: IMPORT }),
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
      const run = await prepare(context, r, !!r.planning)
      return typeof run === 'string' ? { ok: false, reason: run } : { ok: true }
    },
    generate: (r, job) => generate(context, r, job),
  }
  context.backends.register(backend)
  context.models.onChange(changed)
  context.python.onChange(ID, () => void inspect())
  void inspect()
}
