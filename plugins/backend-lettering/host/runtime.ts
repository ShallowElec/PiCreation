import { randomInt } from 'node:crypto'
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { release } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CancelSignal, GenerateRequest, JobContext, Made, PluginContext, StudioData, StudioSpec } from '@picreation/plugin-api'
import { assets, ENGINES, missing, type Tool, weights } from './models.ts'

const SCRIPT = fileURLToPath(new URL('../python/lettering.py', import.meta.url))
const LIMIT = 64 * 1024 ** 2
const VRAM = 6 * 1024 ** 3
const DEVICE = '本应用的 PixText 需要支持 BF16 的 NVIDIA 显卡（至少 6 GiB 显存），请检查驱动和 CUDA 注意力算子'
const problems = {
  INPUT: '无法读取图片，请重新导入 PNG、JPEG 或 WebP 静态图片',
  SIZE: '原图尺寸与画布不符或超限，请使用宽高在 64 到 4096 像素之间的原图',
  OCR: '文字识别失败，请在「模型库」中检查 PP-OCRv6 Small 的模型和字典',
  MODEL: '模型文件校验或加载失败，请在「模型库」中重新下载对应版本',
  FONT: '字形排版失败，请检查官方字体及 RAQM 支持，或更换字体未覆盖的字符',
  DEVICE,
  MEMORY: '内存或显存不足，请关闭其他程序或缩小图片后重试',
  EDIT: '改字失败，请调整文字框大小或减少同时修改的文字',
  OUTPUT: '未能保存完整的图片和识别结果，请检查可用空间后重试',
  RUN: '文字处理失败，请在「引擎与平台」中修复对应的运行环境',
}

type Spec = Extract<StudioSpec, { kind: Tool }>
type Line = NonNullable<StudioData['lines']>[number]
const unit = (v: number) => Number.isFinite(v) && v >= 0 && v <= 1
const box = (b: number[]) => Array.isArray(b) && b.length === 4 && b.every(unit) && b[0]! < b[2]! && b[1]! < b[3]!
const line = (s: string, limit: number) => typeof s === 'string' && !!s.trim() && s.length <= limit && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(s)

async function unsupported(context: PluginContext, tool: Tool): Promise<string | undefined> {
  if (process.platform === 'darwin') {
    if (tool === 'retype') return 'PixText 改字需要带 NVIDIA 显卡的 Windows 或 Linux 电脑'
    if (process.arch !== 'arm64' || parseInt(release()) < 23) return '文字校对需要 Apple 芯片和 macOS 14 或更新版本'
  } else if (
    process.platform === 'win32' ? process.arch !== 'x64' : process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)
  ) {
    return '此系统没有可用的文字处理运行环境'
  }
  if (tool === 'ocr') return
  const devices = await context.gpu.devices().catch(() => [])
  const gpu = devices.find((d) => d.vendor === 'nvidia')
  if (!gpu || gpu.totalBytes < VRAM || (gpu.computeCapability && Number(gpu.computeCapability) < 8)) return DEVICE
}

export async function environment(context: PluginContext, tool: Tool) {
  const problem = await unsupported(context, tool)
  if (problem) return { problem, unfit: problem }
  const python = await context.python.ready(ENGINES[tool].id).catch(() => undefined)
  if (!python) return { problem: `请在「引擎与平台」中安装或修复 ${tool === 'ocr' ? 'PP-OCRv6 校对' : 'PixText 改字'}环境` }
  return { python }
}

function invalid(spec: Spec): string | undefined {
  if (spec.kind === 'ocr') {
    const s = spec.expected
    if (s !== undefined && (typeof s !== 'string' || !s.trim() || s.length > 4096 || s.includes('\0')))
      return '校对原稿需要 1 到 4096 个字符'
  } else {
    const { edits, verify, repairs } = spec
    if (!Array.isArray(edits) || !edits.length || edits.length > 12 || edits.some((e) => !e || !box(e.box) || !line(e.text, 120)))
      return '请框选 1 到 12 处文字，每处输入不超过 120 个字符的单行文字'
    if (typeof verify !== 'boolean' || !Number.isInteger(repairs) || repairs < 0 || repairs > (verify ? 2 : 0))
      return '仅开启复检时才能自动修复，最多 2 次'
  }
}

export async function prepare(context: PluginContext, tool: Tool, r: GenerateRequest, executing: boolean) {
  const spec = r.creation?.studio
  if (
    r.kind !== 'image' ||
    r.model !== ENGINES[tool].model ||
    spec?.kind !== tool ||
    r.task ||
    r.params ||
    Object.keys(r.creation!).length !== 1
  )
    return '请重新选择与文字工具对应的本机模型'
  const input = r.media?.[0]
  if (
    !input ||
    r.media?.length !== 1 ||
    r.init ||
    r.mask ||
    r.control ||
    r.references?.length ||
    r.firstFrame ||
    r.lastFrame ||
    (executing && r.planning)
  )
    return '文字处理只接收一张原图'
  if (![r.width, r.height].every((n) => Number.isInteger(n) && n >= 64 && n <= 4096)) return problems.SIZE
  if (tool === 'retype' && r.seed !== null && (!Number.isInteger(r.seed) || r.seed < 0 || r.seed >= 2 ** 32)) return '请重新设置种子'
  const reason = invalid(spec)
  if (reason) return reason
  if (!r.planning) {
    const info = isAbsolute(input) && /\.(?:png|jpe?g|webp)$/i.test(input) && (await stat(input).catch(() => undefined))
    if (!info || !info.isFile() || !info.size) return problems.INPUT
    if (info.size > LIMIT) return '图片超过 64 MiB，请缩小后重试'
  }
  const env = await environment(context, tool)
  if (env.python === undefined) return env.problem
  const { files } = weights(context.models)
  const verify = spec.kind === 'retype' && spec.verify
  const need = missing(files, tool, verify)
  if (need) return need
  return { python: env.python, input, spec, ...assets(files, tool, verify) }
}

/** The process emits only progress and error codes. Neither OCR text nor edits go to the console or the command line. */
async function run(
  context: PluginContext,
  tool: Tool,
  python: string,
  argument: string,
  signal: CancelSignal,
  progress?: JobContext['progress'],
) {
  if (signal.aborted) throw signal.reason
  const gpu = tool === 'retype'
  const probe = argument === '--probe'
  const name = ENGINES[tool].name
  const lease = gpu ? await context.gpu.acquire({ label: name, bytes: probe ? 512 * 1024 ** 2 : VRAM, signal }) : undefined
  try {
    if (signal.aborted) throw signal.reason
    let failure: keyof typeof problems | undefined
    const result = await context.process
      .run({
        name,
        command: python,
        args: ['-EsBu', '-X', 'utf8', SCRIPT, argument],
        signal,
        ...(probe && { timeoutMs: 180_000 }),
        log: { skip: true },
        onLine(stream, text) {
          if (stream !== 'stdout' || !text.startsWith('{') || signal.aborted) return
          let event: { error?: string; progress?: number }
          try {
            event = JSON.parse(text)
          } catch {
            return
          }
          if (event.error && Object.hasOwn(problems, event.error)) failure = event.error as keyof typeof problems
          if (typeof event.progress === 'number' && unit(event.progress))
            progress?.({ phase: gpu ? '按框改字' : '检测并识别文字', fraction: event.progress })
        },
      })
      .catch(() => {
        throw new Error(problems.RUN)
      })
    if (signal.aborted) throw signal.reason
    if (result.code !== 0 || failure) {
      const kind = failure ?? (probe ? 'DEVICE' : 'RUN')
      throw Object.assign(new Error(problems[kind]), { code: kind === 'MEMORY' && gpu ? 'out_of_memory' : 'lettering', said: kind })
    }
  } finally {
    lease?.release()
  }
}

/** Check the actual CUDA kernel before the large download, never while opening the app or using OCR. */
export async function probe(context: PluginContext, signal: CancelSignal): Promise<void> {
  const env = await environment(context, 'retype')
  if (env.python === undefined) throw new Error(env.problem)
  await run(context, 'retype', env.python, '--probe', signal)
}

async function readResult(output: string, report: string, spec: Spec, width: number, height: number): Promise<Made> {
  const data = await stat(report)
  if (!data.isFile() || data.size > 2 * 1024 ** 2) throw new Error(problems.OUTPUT)
  const result = JSON.parse(await readFile(report, 'utf8')) as {
    width: number
    height: number
    lines?: Line[]
    passes?: number
    mismatches?: number[]
    truncated?: boolean
  }
  if (result.width !== width || result.height !== height) throw new Error(problems.SIZE)
  const file = await open(output, 'r')
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > LIMIT) throw new Error(problems.OUTPUT)
    const head = Buffer.alloc(24)
    const { bytesRead } = await file.read(head)
    if (
      bytesRead !== head.length ||
      head.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n' ||
      head.readUInt32BE(16) !== width ||
      head.readUInt32BE(20) !== height
    )
      throw new Error(problems.OUTPUT)
  } finally {
    await file.close()
  }
  const made: Made = { outputs: [{ kind: 'image', mime: 'image/png', file: output, width, height }] }
  if (spec.kind === 'retype' && !spec.verify) return made
  const { lines, passes, mismatches, truncated } = result
  if (
    !Array.isArray(lines) ||
    lines.length > 256 ||
    lines.some((l) => !l || !box(l.box) || !line(l.text, 512) || !unit(l.score)) ||
    typeof truncated !== 'boolean'
  )
    throw new Error(problems.OUTPUT)
  const count = spec.kind === 'retype' ? spec.edits.length : Math.max(lines.length, spec.expected?.split(/\r?\n/).length ?? 0)
  if (!Array.isArray(mismatches) || mismatches.length > count || mismatches.some((i) => !Number.isInteger(i) || i < 0 || i >= count))
    throw new Error(problems.OUTPUT)
  if (spec.kind === 'retype') {
    if (!passes || !Number.isInteger(passes) || passes > spec.repairs + 1 || passes < 1) throw new Error(problems.OUTPUT)
    made.studioData = { lines, passes }
  } else made.studioData = { lines }
  const notes: string[] = []
  if (truncated) notes.push('识别结果已截断，不能确认全部文字。')
  if (mismatches.length) {
    const indices = mismatches
      .slice(0, 12)
      .map((i) => i + 1)
      .join('、')
    notes.push(
      spec.kind === 'retype'
        ? `已改字 ${passes} 轮，第 ${indices} 处仍未通过复检，请核对。`
        : `第 ${indices}${mismatches.length > 12 ? ' 等' : ''} 行与原稿不符或置信度低，请核对。`,
    )
  } else if (!lines.length) notes.push('未识别到文字，请检查清晰度和文字方向。')
  if (notes.length) made.note = notes.join('')
  return made
}

export async function generate(context: PluginContext, tool: Tool, r: GenerateRequest, { signal, progress }: JobContext): Promise<Made> {
  if (signal.aborted) throw signal.reason
  const prepared = await prepare(context, tool, r, true)
  if (signal.aborted) throw signal.reason
  if (typeof prepared === 'string') throw new Error(prepared)
  const { python, ...request } = prepared
  const { width, height } = r
  const seed = tool === 'retype' ? (r.seed ?? randomInt(2 ** 32)) : undefined
  const dir = await mkdtemp(join(r.dir, 'lettering-')).catch(() => {
    throw new Error(problems.OUTPUT)
  })
  const input = join(dir, 'job.json'),
    output = join(dir, 'image.png'),
    report = join(dir, 'report.json')
  try {
    progress({ phase: '加载模型' })
    await writeFile(input, JSON.stringify({ ...request, output, report, width, height, seed }), { mode: 0o600 })
    await run(context, tool, python, input, signal, progress)
    const made = await readResult(output, report, request.spec, width, height)
    await Promise.all([rm(input), rm(report)])
    if (signal.aborted) throw signal.reason
    if (seed !== undefined) {
      made.seed = seed
      if (!request.models.font) made.note = `${made.note ?? ''}字形引导使用官方备用字体 Go Noto CJK。`
    }
    progress({ phase: '完成文字处理', fraction: 1 })
    return made
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    if (signal.aborted) throw signal.reason
    if (error instanceof Error && Object.values(problems).includes(error.message)) throw error
    throw new Error(problems.OUTPUT, { cause: error })
  }
}
