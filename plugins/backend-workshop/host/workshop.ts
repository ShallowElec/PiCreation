import { createHash, randomInt } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { release, tmpdir, totalmem } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  Backend,
  CancelSignal,
  GenerateRequest,
  GpuDevice,
  JobContext,
  Made,
  ModelOffer,
  PluginContext,
  StudioSpec,
} from '@picreation/plugin-api'

export interface Part {
  key: string
  urls: string[]
  file: string
  size: number
  sha256: string
  /** Managed privately, including model formats the shared library cannot index. */
  data?: boolean
}

export interface Tool {
  kind: 'ink' | 'pins' | 'vector' | 'grade' | 'tryon' | 'matte' | 'clean' | 'manga' | 'tween' | 'keyer' | 'model3d' | 'scene3d'
  name: string
  model: string
  output: 'image' | 'video' | 'both'
  maxInputs: number
  licence: { name: string; commercial: boolean; url: string }
  terms: string
  note: string
  files: Part[]
  hardware: 'cpu' | 'cuda' | 'either'
  vram?: number
  vramFor?(request: GenerateRequest): number
  ram?: number
  bf16?: boolean
  errors?: Record<number, string>
  validate?(request: GenerateRequest): string | undefined
}

type Spec = Extract<StudioSpec, { kind: Tool['kind'] }>
type Files = Record<string, string>
const GiB = 1024 ** 3
const makesMesh = (kind: Tool['kind']) => kind === 'model3d' || kind === 'scene3d'
const worker = fileURLToPath(new URL('../python/worker.py', import.meta.url))
const errors: Record<number, string> = {
  2: '无法读取素材，请重新导入本机 PNG、JPEG、WebP 图片或 MP4、WebM 视频',
  3: '素材尺寸、时长或帧率不匹配，请检查原片和蒙版，视频须为 60 秒以内的固定帧率',
  4: '素材数量或参数不符，请在创作工具箱中重新设置',
  5: '模型文件不完整或校验失败，请在模型库重新安装',
  6: '显存或内存不足，请关闭占用较大的程序，或缩小素材后重试',
  7: '无法处理视频，请检查 FFmpeg、原片编码和可用磁盘空间',
  8: '本机推理失败，请在「引擎与平台」中修复对应工具的运行环境',
  9: '模型没有返回完整有效的结果，请检查素材和可用磁盘空间',
}

class Failure extends Error {}
const failure = (code: number, tool?: Tool) =>
  Object.assign(new Failure(tool?.errors?.[code] ?? errors[code] ?? errors[8]), {
    code: code === 6 ? 'out_of_memory' : 'workshop',
    said: `worker: ${code}`,
  })

function cancelled(signal?: CancelSignal) {
  if (signal?.aborted) throw signal.reason
}

type Device = { cuda?: GpuDevice; unsupported?: string }

async function device(tool: Tool, probe: () => Promise<GpuDevice[]>, vram = tool.vram ?? 0): Promise<Device> {
  const { platform, arch } = process
  const desktop = (platform === 'win32' || platform === 'linux') && arch === 'x64'
  const mac = platform === 'darwin' && arch === 'arm64' && parseInt(release()) >= 23
  if (makesMesh(tool.kind) && !desktop && !mac)
    return { unsupported: `${tool.name} 需要 Windows 或 Linux x64，或配备 Apple 芯片的 macOS 14 及以上版本` }
  if (!desktop && (tool.hardware === 'cuda' || (!mac && !(platform === 'linux' && arch === 'arm64'))))
    return { unsupported: `${tool.name} 不支持当前系统，请使用 Windows 或 Linux x64` }
  // Firmware and drivers reserve part of the advertised RAM and VRAM.
  if (tool.ram && totalmem() < tool.ram * 1e9) return { unsupported: `${tool.name} 至少需要 ${tool.ram} GB 内存` }
  if (tool.hardware === 'cpu' || mac) return {}
  // The environment installer selects the build for the first NVIDIA card, not the largest one.
  const cards = await probe().catch(() => undefined)
  if (!cards) return { unsupported: '无法检查显卡，请检查驱动后刷新' }
  const gpu = cards.find((d) => d.vendor === 'nvidia')
  const capability = Number(gpu?.computeCapability)
  if (gpu?.driver) {
    // cu126 ends at Hopper; a later card needs the cu130 build.
    const minimum = platform === 'win32' ? (capability > 9 ? '580.88' : '528.33') : capability > 9 ? '580.65.06' : '525.60.13'
    if (gpu.driver.localeCompare(minimum, 'en', { numeric: true }) < 0)
      return { unsupported: `请先更新 NVIDIA 驱动至 ${minimum} 或更高版本` }
    if (!(capability >= 5)) return { unsupported: '请检查 NVIDIA 驱动与显卡计算能力，此环境需要计算能力 5.0 或更高' }
    if ((!tool.bf16 || capability >= 8) && gpu.totalBytes >= vram * 1e9) return { cuda: gpu }
  }
  if (tool.hardware === 'either') return {}
  return { unsupported: `${tool.name} 需要${tool.bf16 ? '支持原生 BF16、' : ''}显存至少 ${vram} GB 的 NVIDIA 显卡及驱动` }
}

/** Match imports by content, never by a generic name like model.safetensors. An ONNX graph and its external
 * data must stay together. The library's folder id counts the .onnx graphs, not the .onnx.data sidecar. */
function inventory(context: PluginContext, tool: Tool) {
  const weights = tool.files.filter((part) => !part.data)
  // A MediaPipe .task is a complete private model. Its real hash identifies the release, not a library entry.
  const primary = weights[0] ?? tool.files[0]!
  const graphs = weights.filter((p) => p.file.endsWith('.onnx'))
  const folder = graphs.length > 0
  if (folder) context.models.classify({ kind: 'other', architecture: tool.model, folder: weights.map((p) => p.file) })
  const sha256 = folder
    ? createHash('sha256')
        .update(
          graphs
            .sort((a, b) => (a.file < b.file ? -1 : 1))
            .map((p) => `${p.sha256}  ${p.file}\n`)
            .join(''),
        )
        .digest('hex')
    : primary.sha256
  const rejected = new Map<string, number>()
  const present = (path: string, part: Part) => {
    try {
      const info = statSync(path, { throwIfNoEntry: false })
      return info !== undefined && info.isFile() && info.size === part.size && rejected.get(path) !== info.ctimeMs
    } catch {
      return false
    }
  }
  function locate() {
    const files: Files = {}
    const entries = weights.length ? context.models.list() : []
    const find = (sha: string, match: (path: string) => boolean) => {
      const entry = entries.find((e) => e.sha256 === sha)
      if (entry) return match(entry.path) ? entry.path : entry.copies.find(match)
    }
    let file: string | undefined
    if (folder) {
      file = find(sha256, (dir) => weights.every((p) => present(join(dir, p.file), p)))
      if (file) for (const p of weights) files[p.key] = join(file, p.file)
    } else {
      for (const p of weights) {
        const path = find(p.sha256, (candidate) => present(candidate, p))
        if (path) files[p.key] = path
      }
      file = files[primary.key]
    }
    const beside = file && (folder ? file : dirname(file))
    for (const p of tool.files) {
      if (!p.data) continue
      const managed = join(context.dataDir, tool.model, p.file)
      if (present(managed, p)) files[p.key] = managed
      else if (beside && present(join(beside, p.file), p)) files[p.key] = join(beside, p.file)
    }
    const missing = tool.files.some((p) => !files[p.key])
    return { files, file, sha256, missing }
  }
  function reject(path: string) {
    const info = statSync(path, { throwIfNoEntry: false })
    if (info) rejected.set(path, info.ctimeMs)
  }
  return { locate, reject, primary }
}

/** Checks the bytes the worker will open, including imported files and private source archives. */
async function verify(tool: Tool, files: Files, job: JobContext, reject: (path: string) => void) {
  const total = tool.files.reduce((sum, part) => sum + part.size, 0)
  let bytes = 0,
    last = -1
  for (const part of tool.files) {
    const path = files[part.key]!
    cancelled(job.signal)
    const hash = createHash('sha256')
    const stream = createReadStream(path, { highWaterMark: 1024 ** 2 })
    const stop = () => stream.destroy()
    job.signal.addEventListener('abort', stop, { once: true })
    try {
      for await (const chunk of stream) {
        cancelled(job.signal)
        hash.update(chunk)
        bytes += chunk.length
        const percent = Math.floor((bytes / total) * 100)
        if (percent > last) {
          last = percent
          job.progress({ phase: `校验本机模型 ${percent}%`, fraction: percent / 1000 })
        }
      }
    } catch {
      cancelled(job.signal)
      throw failure(5)
    } finally {
      job.signal.removeEventListener('abort', stop)
    }
    cancelled(job.signal)
    if (hash.digest('hex') !== part.sha256) {
      reject(path)
      throw failure(5)
    }
  }
}

const size = (width: number, height: number, video: boolean) =>
  [width, height].every((n) => Number.isInteger(n) && n >= (video ? 64 : 1) && n <= (video ? 4096 : 8192)) && width * height <= 4096 ** 2
const timing = (fps?: number, duration?: number) =>
  typeof fps === 'number' && fps >= 1 && fps <= 60 && typeof duration === 'number' && duration > 0 && duration <= 60

/** Each position has a fixed role. In particular, an image for a stamp cannot silently become a second movie. */
function roles(spec: Spec, n: number, video: boolean): string {
  switch (spec.kind) {
    case 'ink':
      return 'i'.repeat(n)
    case 'manga':
      return n > spec.names.length && n - spec.names.length <= 12 ? 'i'.repeat(n) : ''
    case 'vector':
    case 'model3d':
      return 'i'
    case 'scene3d': {
      // The previews are never textures. Indices address the entire media list, not just the suffix.
      if (!Array.isArray(spec.objects) || !spec.objects.length || spec.objects.length > 6) return ''
      let order = 'm'.repeat(spec.objects.length)
      let rig: (typeof spec.objects)[number]['rig']
      for (const object of spec.objects) {
        if (object.material.texture !== undefined) {
          if (object.material.texture !== order.length) return ''
          order += 'i'
        }
        if (object.rig) {
          if (rig) return ''
          rig = object.rig
        }
      }
      if (rig?.motion === undefined) return order
      return rig.motion === order.length ? order + 'v' : ''
    }
    case 'grade':
      return (video ? 'v' : 'i') + (spec.lut ? '' : 'i')
    case 'tryon':
    case 'tween':
      return 'ii'
    case 'pins':
      return spec.mode === 'points' ? 'v' : 'vi'
    case 'matte':
      return spec.background === 'image' ? 'vmi' : 'vm'
    case 'clean':
      return 'vm'
    case 'keyer':
      return spec.hint === 'none' ? 'v' : spec.hint === 'video' ? 'vv' : 'vi'
  }
}

const accepts = (tool: Tool, spec?: StudioSpec): spec is Spec => spec?.kind === tool.kind
const localPath = (path: string) => typeof path === 'string' && isAbsolute(path) && !/^[/\\]{2}/.test(path)

async function inputs(tool: Tool, r: GenerateRequest, executing: boolean) {
  const spec = r.creation?.studio
  if (
    !accepts(tool, spec) ||
    r.model !== tool.model ||
    r.kind === 'audio' ||
    (tool.output !== 'both' && r.kind !== tool.output) ||
    Object.keys(r.creation!).length !== 1 ||
    r.task ||
    r.params ||
    r.init ||
    r.mask ||
    r.references?.length ||
    r.control ||
    r.firstFrame ||
    r.lastFrame
  )
    throw new Failure(`请在创作工具箱中选择「${tool.name}」，不要连接额外的素材`)
  if (executing && r.planning) throw new Failure('不能用规划中的占位素材运行')
  const video = r.kind === 'video'
  const media = r.media
  if (
    !Array.isArray(media) ||
    !media.length ||
    (spec.kind !== 'scene3d' && r.meshes !== undefined) ||
    media.length > tool.maxInputs ||
    (r.seed !== null && (!Number.isInteger(r.seed) || r.seed < 0 || r.seed >= 2 ** 32))
  )
    throw failure(4)
  if (!size(r.width, r.height, video) || (video && !timing(r.fps, r.duration))) throw failure(3)
  if (spec.kind === 'tryon' && (r.width !== 576 || r.height !== 864)) throw failure(3)
  if (spec.kind === 'tween' && (r.fps !== spec.fps || r.duration !== (spec.count + 2) / spec.fps)) throw failure(3)
  const positions = roles(spec, media.length, video)
  if (positions.length !== media.length) throw failure(4)
  if (makesMesh(spec.kind) && !video && (r.fps !== undefined || r.duration !== undefined)) throw failure(3)
  if (spec.kind === 'scene3d') {
    if (!Array.isArray(r.meshes) || r.meshes.length !== spec.objects.length) throw new Failure('每个场景物体都需要一个本机 3D 模型')
    if (
      spec.output !== r.kind ||
      r.width !== spec.width ||
      r.height !== spec.height ||
      [r.width, r.height].some((side) => side < 128 || side > 1920 || side % 2) ||
      !Number.isInteger(spec.fps) ||
      spec.fps < 1 ||
      spec.fps > 30 ||
      !Number.isInteger(spec.seconds) ||
      spec.seconds < 1 ||
      spec.seconds > 12 ||
      !Number.isInteger(spec.frame) ||
      spec.frame < 0 ||
      spec.frame >= spec.seconds * spec.fps ||
      (video && (r.fps !== spec.fps || r.duration !== spec.seconds))
    )
      throw new Failure('请检查 3D 场景的渲染尺寸、帧率、时长和当前帧')
  }
  const problem = tool.validate?.(r)
  if (problem) throw new Failure(problem)
  if (!r.planning) {
    for (const [i, path] of media.entries()) {
      const image = /\.(png|webp|jpe?g)$/i.test(path)
      const movie = /\.(webm|mp4)$/i.test(path)
      if (!localPath(path) || !((image && positions[i] !== 'v') || (movie && positions[i] !== 'i'))) throw failure(2)
      const info = await stat(path).catch(() => undefined)
      if (!info?.isFile() || !info.size) throw failure(2)
    }
    if (r.meshes) {
      for (const path of r.meshes) {
        if (!localPath(path) || !/\.glb$/i.test(path) || !(await meshHeader(path, false).catch(() => false)))
          throw new Failure('找不到有效的本机 3D 模型，请从画布重新添加')
      }
    }
  }
  return { spec, media, needsFfmpeg: video || (spec.kind === 'scene3d' && positions.endsWith('v')) }
}

/** Check the binary envelope before passing an input to Python or publishing a result.
 * The kernel validates the glTF document and its embedded resources. */
async function meshHeader(path: string, output: boolean) {
  const info = await lstat(path)
  if (!info.isFile() || (output && info.nlink !== 1) || info.size < 36 || info.size > 96 * 1024 ** 2 || info.size % 4) return false
  const file = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(20)
    if ((await file.read(bytes)).bytesRead !== bytes.length) return false
    const json = bytes.readUInt32LE(12)
    if (
      bytes.toString('latin1', 0, 4) !== 'glTF' ||
      bytes.readUInt32LE(4) !== 2 ||
      bytes.readUInt32LE(8) !== info.size ||
      json < 4 ||
      json % 4 ||
      json > info.size - 32 ||
      bytes.toString('latin1', 16, 20) !== 'JSON'
    )
      return false
    return (
      (await file.read(bytes, 0, 8, 20 + json)).bytesRead === 8 &&
      bytes.readUInt32LE(0) === info.size - 28 - json &&
      bytes.toString('latin1', 4, 8) === 'BIN\0'
    )
  } finally {
    await file.close()
  }
}

async function header(path: string, video: boolean, width: number, height: number) {
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || info.size < 32 || info.size > (video ? 16 * GiB : 128 * 1024 ** 2)) throw failure(9)
  const file = await open(path, 'r')
  try {
    const bytes = Buffer.alloc(32)
    if ((await file.read(bytes)).bytesRead !== bytes.length) throw failure(9)
    if (video) {
      if (bytes.readUInt32BE(0) !== 0x1a45dfa3 || !bytes.includes('webm')) throw failure(9)
    } else if (
      bytes.toString('latin1', 0, 8) !== '\x89PNG\r\n\x1a\n' ||
      bytes.toString('ascii', 12, 16) !== 'IHDR' ||
      bytes.readUInt32BE(16) !== width ||
      bytes.readUInt32BE(20) !== height
    )
      throw failure(9)
  } finally {
    await file.close()
  }
}

/** Only move declared, regular output files out of the private working directory. The kernel applies the
 * strict StudioData schema and matches the geometry of every page against its original project asset. */
async function results(root: string, run: string, spec: Spec, r: GenerateRequest): Promise<Made> {
  const report = join(run, 'report.json')
  const info = await lstat(report)
  const out = join(run, 'out')
  if (!info.isFile() || info.nlink !== 1 || info.size > 4 * 1024 ** 2 || !(await lstat(out)).isDirectory()) throw failure(9)
  const { outputs, studioData, mesh } = JSON.parse(await readFile(report, 'utf8')) as Made
  if (makesMesh(spec.kind) ? mesh !== 'scene.glb' : mesh !== undefined) throw failure(9)
  const batch = spec.kind === 'ink' || spec.kind === 'manga'
  const count = batch
    ? r.media!.length - (spec.kind === 'manga' ? spec.names.length : 0)
    : spec.kind === 'matte' || spec.kind === 'keyer'
      ? 3
      : spec.kind === 'tween'
        ? 1 + spec.count
        : 1
  if (!Array.isArray(outputs) || outputs.length !== count || count < 1 || count > 13) throw failure(9)
  const evidence =
    spec.kind === 'manga'
      ? 'pages'
      : spec.kind === 'grade'
        ? 'lut'
        : spec.kind === 'pins'
          ? 'pinFrames'
          : spec.kind === 'vector'
            ? 'art'
            : undefined
  if (evidence ? !studioData?.[evidence] || Object.keys(studioData).length !== 1 : studioData !== undefined) throw failure(9)
  const made: Made = { outputs: [], ...(studioData && { studioData }) }
  const seen = new Set<string>()
  for (const [i, output] of outputs.entries()) {
    const video = r.kind === 'video' && (!i || spec.kind !== 'tween')
    if (!output || output.kind !== (video ? 'video' : 'image')) throw failure(9)
    const { file: name, width, height } = output
    if (
      typeof name !== 'string' ||
      !/^[a-zA-Z0-9_-]+\.(png|webm)$/.test(name) ||
      !name.endsWith(video ? '.webm' : '.png') ||
      seen.has(name.toLowerCase())
    )
      throw failure(9)
    seen.add(name.toLowerCase())
    if (!size(width, height, video) || ((!i || !batch) && (width !== r.width || height !== r.height))) throw failure(9)
    const from = join(out, name)
    const file = join(root, name)
    await header(from, video, width, height)
    if (output.kind === 'video') {
      const { duration, fps } = output
      const first = made.outputs[0]
      if (
        !timing(fps, duration) ||
        Math.abs(fps - r.fps!) >= 0.01 ||
        Math.abs(duration - r.duration!) > 0.5 / r.fps! + 0.001 ||
        (first?.kind === 'video' && (fps !== first.fps || duration !== first.duration)) ||
        (spec.kind === 'tween' && Math.abs(duration * fps - spec.count - 2) > 0.001)
      )
        throw failure(9)
      made.outputs.push({ kind: 'video', file, width, height, duration, fps, mime: 'video/webm' })
    } else made.outputs.push({ kind: 'image', file, width, height, mime: 'image/png' })
    await rename(from, file)
  }
  if (mesh) {
    const from = join(out, mesh)
    if (!(await meshHeader(from, true))) throw failure(9)
    made.mesh = join(root, mesh)
    await rename(from, made.mesh)
  }
  return made
}

async function invoke(context: PluginContext, tool: Tool, python: string, run: string, cuda?: GpuDevice, job?: JobContext) {
  const signal = job?.signal
  let last = -1
  const { code } = await context.process
    .run({
      command: python,
      name: tool.name,
      cwd: run,
      args: ['-IBu', '-X', 'utf8', worker, join(run, 'job.json')],
      signal,
      ...(!job && { timeoutMs: 180_000 }),
      nice: 10,
      log: { skip: true },
      env: {
        CUDA_VISIBLE_DEVICES: cuda ? (cuda.uuid ?? String(cuda.index)) : '',
        HF_HOME: run,
        TORCH_HOME: run,
        HF_HUB_OFFLINE: '1',
        HF_HUB_DISABLE_TELEMETRY: '1',
        TRANSFORMERS_OFFLINE: '1',
        NO_ALBUMENTATIONS_UPDATE: '1',
        TMPDIR: run,
        TMP: run,
        TEMP: run,
      },
      onLine(stream, line) {
        if (!job || signal?.aborted || stream !== 'stdout') return
        const part = /^progress (\d+(?:\.\d+)?)$/.exec(line)
        const value = part && Number(part[1])
        if (value !== null && value <= 1 && value > last) {
          last = value
          job.progress({ phase: tool.name, fraction: 0.1 + 0.88 * value })
        }
      },
    })
    .catch(() => {
      throw failure(8)
    })
  cancelled(signal)
  if (code !== 0) throw failure(code ?? 8, tool)
}

function register(context: PluginContext, tool: Tool, probe: () => Promise<GpuDevice[]>) {
  const id = `workshop-${tool.kind}`
  const { locate, reject, primary } = inventory(context, tool)
  const licence = { ...tool.licence, terms: tool.terms }
  const capabilities = tool.output === 'both' ? ['studio-image', 'studio-video'] : [`studio-${tool.output}`]
  const seeded = ['tryon', 'manga', 'keyer'].includes(tool.kind)
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((listener) => listener())
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const missing = `请在模型库安装「${tool.name}」或补齐缺少的文件`
  const waiting = '正在检查本机运行环境'
  let hardware: Device | undefined,
    environment: string | undefined,
    revision = 0
  const runtime = () => context.python.ready(id).catch(() => undefined)
  async function refresh() {
    const current = ++revision
    const [detected, python] = await Promise.all([device(tool, probe), runtime()])
    if (current !== revision) return
    hardware = detected
    environment = python ? undefined : `请安装或修复「${tool.name}」运行环境`
    changed()
  }
  function offer(): ModelOffer {
    const { files } = locate()
    return {
      id: tool.model,
      name: tool.name,
      note: tool.hardware === 'cpu' ? '本机处理器' : tool.hardware === 'cuda' ? 'NVIDIA 显卡' : '处理器或 NVIDIA 显卡',
      tip: tool.note,
      licence,
      setup: { python: id },
      files: tool.files.map(({ key, data, file, ...part }) => {
        const name = primary.key === key ? tool.name : `${tool.name} · ${file}`
        return {
          ...part,
          file: `${tool.model}/${file}`,
          into: data ? 'data' : 'models',
          name,
          has: () => !!files[key],
          ...(!data && { model: { kind: 'other' as const, architecture: tool.model, card: { name, licence: licence.name } } }),
        }
      }),
    }
  }
  const base = context.models.offers(() => [offer()])

  async function execute(r: GenerateRequest, job?: JobContext): Promise<Made> {
    const signal = job?.signal
    cancelled(signal)
    const { spec, media, needsFfmpeg } = await inputs(tool, r, !!job)
    const vram = tool.vramFor?.(r) ?? tool.vram
    const { cuda, unsupported } = await device(tool, probe, vram)
    if (unsupported) throw new Failure(unsupported)
    const local = locate()
    if (local.missing) {
      changed()
      throw new Failure(missing)
    }
    const python = await runtime()
    if (!python) throw new Failure(`请安装或修复「${tool.name}」运行环境`)
    // need('ffmpeg') may download it. Probe clips only inside the confirmed job, before loading any model.
    if (r.planning || (!job && needsFfmpeg)) return { outputs: [] }
    cancelled(signal)
    const ffmpeg = needsFfmpeg
      ? await context.components.need('ffmpeg').catch(() => {
          throw failure(7)
        })
      : ''
    if (job) {
      job.progress({ phase: '校验本机模型', fraction: 0 })
      await verify(tool, local.files, job, (file) => {
        reject(file)
        changed()
      })
    }
    cancelled(signal)
    const seed = r.seed ?? (seeded && job ? randomInt(2 ** 32) : 0)
    const root = await mkdtemp(join(job ? r.dir : tmpdir(), 'workshop-'))
    const run = join(root, 'work')
    const dir = join(run, 'out')
    try {
      await mkdir(dir, { recursive: true })
      const payload = {
        kind: tool.kind,
        check: !job,
        spec,
        media,
        ...(spec.kind === 'scene3d' && { meshes: r.meshes, meshPlacements: r.meshPlacements }),
        dir,
        ffmpeg,
        device: cuda ? 'cuda' : 'cpu',
        seed,
        width: r.width,
        height: r.height,
        ...(r.kind === 'video' && { fps: r.fps, duration: r.duration }),
        files: job ? local.files : {},
        hashes: job ? Object.fromEntries(tool.files.map((part) => [part.key, part.sha256])) : {},
      }
      await writeFile(join(run, 'job.json'), JSON.stringify(payload), { mode: 0o600 })
      cancelled(signal)
      const lease = job && cuda ? await context.gpu.acquire({ label: tool.name, bytes: vram && vram * GiB, signal }) : undefined
      try {
        cancelled(signal)
        job?.progress({ phase: '加载模型', fraction: 0.1 })
        await invoke(context, tool, python, run, cuda, job)
      } finally {
        if (lease) {
          lease.release()
          context.gpu.holding(0)
        }
      }
      if (!job) {
        await rm(root, { recursive: true, force: true })
        return { outputs: [] }
      }
      job.progress({ phase: '核验输出', fraction: 0.99 })
      const made = await results(root, run, spec, r)
      await rm(run, { recursive: true, force: true })
      cancelled(signal)
      if (seeded) made.seed = seed
      job.progress({ phase: '完成', fraction: 1 })
      return made
    } catch (error) {
      await rm(root, { recursive: true, force: true })
      throw error
    }
  }

  const backend: Backend = {
    id,
    library: {
      ...base,
      state() {
        const unsupported = hardware ? hardware.unsupported : waiting
        return { ...base.state(), ...(unsupported && { unsupported }) }
      },
      download(wanted) {
        if (!hardware || hardware.unsupported) throw new Error(hardware?.unsupported ?? waiting)
        return base.download(wanted)
      },
      onChange(listener) {
        const off = base.onChange(listener),
          stop = subscribe(listener)
        return () => {
          off()
          stop()
        }
      },
      async refresh() {
        await Promise.all([refresh(), base.refresh()])
      },
    },
    catalog() {
      const found = locate()
      const problem = hardware?.unsupported ?? environment ?? (found.missing ? missing : undefined)
      return {
        local: true,
        ready: !!hardware && !problem,
        ...(!hardware ? { busy: waiting } : problem && { problem }),
        ...(hardware && !hardware.unsupported && !environment && found.missing && { noModels: true }),
        note: tool.note,
        profile: hardware?.cuda ? 'cuda' : 'cpu',
        capabilities,
        models: [
          {
            id: tool.model,
            name: tool.name,
            licence,
            tiers: [],
            takes: seeded ? ['seed'] : [],
            capabilities,
            creative: {
              studio: {
                kind: tool.kind,
                maxInputs: tool.maxInputs,
                ...(tool.output !== 'image' && tool.kind !== 'tween' && { video: true }),
              },
            },
            ...(hardware && !hardware.cuda && !hardware.unsupported && { processorOnly: true }),
            ...(hardware?.unsupported && { unfit: hardware.unsupported }),
            ...(found.file && { file: found.file }),
            sha256: found.sha256,
            ...(found.missing && { lacking: [tool.name], note: missing }),
          },
        ],
        vaes: [],
        loras: [],
        controls: [],
        samplers: [],
        schedulers: [],
      }
    },
    onCatalog: subscribe,
    async check(r) {
      try {
        await execute(r)
        return { ok: true }
      } catch (error) {
        return { ok: false, reason: error instanceof Failure ? error.message : errors[8] }
      }
    },
    async generate(r, job) {
      try {
        return await execute(r, job)
      } catch (error) {
        cancelled(job.signal)
        throw error instanceof Failure ? error : failure(9)
      }
    },
  }
  context.backends.register(backend)
  context.models.onChange(changed)
  // Data files are not indexed. The last part to finish may be just a tokenizer or config.
  context.downloads.onProgress((d) => {
    if ((d.state === 'done' || d.state === 'cancelled') && d.group?.startsWith(`${tool.model}:`)) changed()
  })
  context.python.onChange(id, () => void refresh())
  void refresh()
}

export function workshop(context: PluginContext, tools: Tool[]): void {
  // All environments are inspected together at activation. Ask the driver only once per in-flight probe.
  let pending: Promise<GpuDevice[]> | undefined
  const probe = () =>
    (pending ??= context.gpu.devices().finally(() => {
      pending = undefined
    }))
  for (const tool of tools) register(context, tool, probe)
}
