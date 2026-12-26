import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { release, totalmem } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Backend, GenerateRequest, JobContext, Made, PluginContext } from '@picreation/plugin-api'
import { ANT, GAP, local, offer, weights } from './models.ts'

const SCRIPT = fileURLToPath(new URL('../python/cadmium.py', import.meta.url))
const MISSING = '请在「模型库」下载 Cadmium AnT v2，或导入含原版 ant_v2_fp32.onnx 的文件夹'
const NO_GAP = '请在「模型库」下载 Cadmium GapCloser，或关闭自动补线'
const FILE_BYTES = 64 * 1024 ** 2
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))
const unit = (x: number) => Number.isFinite(x) && x >= 0 && x <= 1

function unsupported() {
  if (process.platform === 'darwin') {
    if (process.arch !== 'arm64' || parseInt(release()) < 23) return 'Cadmium 需要 Apple 芯片和 macOS 14 或更高版本'
  } else if (process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch)) {
    Object.assign(process.report, { excludeNetwork: true })
    const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } }
    const [major, minor] = (header.glibcVersionRuntime ?? '').split('.').map(Number)
    if (!major || major < 2 || (major === 2 && (!minor || minor < 28))) return 'Cadmium 需要 glibc 2.28 或更高版本'
  } else if (process.platform !== 'win32' || process.arch !== 'x64') return '此系统没有可用的 Cadmium 处理器运行环境'
  if (totalmem() < 6 * 1024 ** 3) return 'Cadmium 需要至少 6 GiB 系统内存'
  return undefined
}

function failure(code: number | null, frame: number) {
  const target = frame ? `第 ${frame} 张目标线稿` : '参考线稿'
  const reasons: Record<number, string> = {
    2: '请使用可读取的 PNG、JPEG 或 WebP 静态图片',
    3: '单张图片长边不能超过 8192 像素，总像素不能超过 4096 × 4096',
    4: '彩色参考图和参考线稿的尺寸必须一致',
    5: 'Cadmium AnT v2 模型校验失败，请移除损坏的模型并重新下载',
    6: 'Cadmium GapCloser 模型校验失败，请重新下载或关闭自动补线',
    7: `${target}中找不到清晰的线条或可填充的区域，请使用透明底或白底线稿`,
    8: `${target}的色块过多或过小，请减少细碎线条，每张最多 512 个区域`,
    9: '参考图中没有可用的色块，请确认彩色参考图与参考线稿对齐',
    10: `${target}的改色点落在线条上，请移到需要填色的区域内`,
    11: 'Cadmium 未能写入上色结果，请检查磁盘剩余空间',
  }
  return new Error((code && reasons[code]) || 'Cadmium 上色失败，请检查运行环境和剩余内存')
}

async function prepare(context: PluginContext, r: GenerateRequest, platform: string | undefined, checking: boolean) {
  const spec = r.creation?.studio
  if (r.kind !== 'image' || r.model !== ANT.id || spec?.kind !== 'colorize' || r.task || r.params || Object.keys(r.creation!).length !== 1)
    throw new Error('请使用 Cadmium 的「线稿上色」工具')
  const media = r.media ?? []
  if (
    media.length < 3 ||
    media.length > 14 ||
    r.init ||
    r.mask ||
    r.references?.length ||
    r.firstFrame ||
    r.lastFrame ||
    r.control ||
    (!checking && r.planning)
  )
    throw new Error('请依次选择彩色参考图、对应的参考线稿和 1 到 12 张目标线稿')
  if (![r.width, r.height].every((n) => Number.isInteger(n) && n >= 64 && n <= 4096)) throw new Error('请检查线稿上色的画幅尺寸')
  if (
    typeof spec.closeGaps !== 'boolean' ||
    typeof spec.propagate !== 'boolean' ||
    !Array.isArray(spec.corrections) ||
    spec.corrections.length > 128 ||
    spec.corrections.some(
      (p) =>
        !p ||
        !Number.isInteger(p.index) ||
        p.index < 0 ||
        p.index >= media.length - 2 ||
        !unit(p.x) ||
        !unit(p.y) ||
        !/^#[a-f0-9]{6}$/i.test(p.color),
    )
  )
    throw new Error('请检查改色点的目标、位置和颜色，最多可放置 128 个改色点')
  if (platform) throw new Error(platform)
  const { ant, gap } = weights(context.models.list())
  if (!ant) throw new Error(MISSING)
  if (spec.closeGaps && !gap) throw new Error(NO_GAP)
  if (!r.planning) {
    for (const path of media) {
      const file = isAbsolute(path) && /\.(png|jpe?g|webp)$/i.test(path) && (await stat(path).catch(() => undefined))
      if (!file || !file.isFile() || !file.size) throw failure(2, 0)
      if (file.size > FILE_BYTES) throw new Error('单张图片超过 64 MiB，请缩小后重试')
    }
  }
  const python = await context.python.ready(ANT.id)
  if (checking && !r.planning) {
    const { code } = await context.process.run({
      name: 'Cadmium',
      command: python,
      args: ['-EsBu', SCRIPT, '--check', ...media],
      log: { skip: true },
    })
    if (code !== 0) throw failure(code, 0)
  }
  return { python, request: { media, spec, ant: local(ANT, ant), ...(spec.closeGaps && gap && { gap: local(GAP, gap) }) } }
}

async function generate(
  context: PluginContext,
  r: GenerateRequest,
  platform: string | undefined,
  { signal, progress }: JobContext,
): Promise<Made> {
  if (signal.aborted) throw signal.reason
  const { python, request } = await prepare(context, r, platform, false)
  const count = request.media.length - 2
  const dir = await mkdtemp(join(r.dir, 'cadmium-'))
  try {
    // Keep local paths and corrections off the command line, including on Windows with long input names.
    const config = join(dir, 'request.json')
    await writeFile(config, JSON.stringify(request), { mode: 0o600 })
    const outputs: Made['outputs'] = []
    let frame = 0
    progress({ phase: '校验线稿上色模型' })
    const { code } = await context.process.run({
      name: 'Cadmium',
      command: python,
      args: ['-EsBu', SCRIPT, dir],
      signal,
      log: { skip: true },
      onLine(stream, line) {
        if (stream !== 'stdout') return
        const step = /^(segment|match) (\d+)$/.exec(line)
        if (step) {
          frame = Number(step[2])
          const label = frame ? `第 ${frame}/${count} 张线稿` : '参考线稿'
          const phase = step[1] === 'match' ? '匹配色块' : request.spec.closeGaps ? '自动补线并划分色块' : '划分色块'
          progress({ phase: `${label} · ${phase}`, fraction: (frame + (step[1] === 'match' ? 0.4 : 0)) / (count + 1) })
        }
        const tile = /^tile (\d+) (\d+)$/.exec(line)
        if (tile) {
          const label = frame ? `第 ${frame}/${count} 张线稿` : '参考线稿'
          progress({
            phase: `${label} · 自动补线 ${tile[1]}/${tile[2]}`,
            fraction: (frame + (0.4 * Number(tile[1])) / Number(tile[2])) / (count + 1),
          })
        }
        const done = /^done (\d+) (\d+) (\d+)$/.exec(line)
        if (done && Number(done[1]) === outputs.length + 1) {
          outputs.push({
            kind: 'image',
            mime: 'image/png',
            file: join(dir, `${done[1]}.png`),
            width: Number(done[2]),
            height: Number(done[3]),
          })
        }
      },
    })
    if (signal.aborted) throw signal.reason
    if (code !== 0 || outputs.length !== count) throw failure(code, frame)
    for (const { file } of outputs) {
      const info = await stat(file).catch(() => undefined)
      if (!info?.isFile() || !info.size) throw failure(11, frame)
      if (info.size > FILE_BYTES) throw new Error('上色后的 PNG 超过 64 MiB，请缩小线稿后重试')
    }
    await rm(config)
    if (signal.aborted) throw signal.reason
    progress({ phase: '完成线稿上色', fraction: 1 })
    return { outputs }
  } catch (error) {
    await rm(dir, { force: true, recursive: true })
    throw signal.aborted ? signal.reason : error
  }
}

export function activate(context: PluginContext): void {
  const platform = unsupported()
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((listener) => listener())
  let environment: string | undefined = '正在检查 Cadmium 运行环境'
  let revision = 0
  async function inspect() {
    const current = ++revision
    const reason = await context.python.ready(ANT.id).then(() => undefined, message)
    if (current !== revision) return
    environment = reason
    changed()
  }
  for (const { file, id } of [ANT, GAP]) context.models.classify({ kind: 'other', architecture: id, folder: [file] })
  const backend: Backend = {
    id: ANT.id,
    library: context.models.offers(() => {
      if (platform) return []
      const { ant, gap } = weights(context.models.list())
      return [offer(ANT, ant), offer(GAP, gap)]
    }),
    catalog() {
      const { ant, gap } = weights(context.models.list())
      const problem = platform ?? environment ?? (ant ? undefined : MISSING)
      return {
        local: true,
        ready: !problem,
        ...(problem && { problem }),
        ...(!ant && !environment && !platform && { noModels: true }),
        note: '处理器本机上色，适合平涂参考图与透明底或白底线稿。',
        models: [
          {
            id: ANT.id,
            name: ANT.name,
            tiers: [],
            takes: [],
            processorOnly: true,
            capabilities: ['studio-image'],
            creative: { studio: { kind: 'colorize', maxInputs: 14 } },
            ...(ant
              ? { file: ant.path, sha256: ant.sha256, ...(!gap && { note: '自动补线需另下载 Cadmium GapCloser' }) }
              : { lacking: [ANT.name], note: MISSING }),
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
      try {
        await prepare(context, r, platform, true)
        return { ok: true }
      } catch (error) {
        return { ok: false, reason: message(error) }
      }
    },
    generate: (r, job) => generate(context, r, platform, job),
  }
  context.backends.register(backend)
  context.models.onChange(changed)
  context.python.onChange(ANT.id, () => void inspect())
  void inspect()
}
