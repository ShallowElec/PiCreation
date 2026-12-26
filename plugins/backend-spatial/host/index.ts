import { mkdtemp, rm, stat } from 'node:fs/promises'
import { release, totalmem } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Backend, GenerateRequest, JobContext, Made, ModelOffer, OfferedFile, PluginContext, StudioData } from '@picreation/plugin-api'

const ID = 'spatial'
const MODEL = 'da3-small'
const NAME = 'Depth Anything 3 Small'
const SCRIPT = fileURLToPath(new URL('../python/worker.py', import.meta.url))
const REVISION = 'e08cab65ca0ec38e7826075418411ab90cab4da3'
const SITE = 'https://huggingface.co/depth-anything/DA3-SMALL'
const WEIGHTS: OfferedFile = {
  name: NAME,
  urls: [`${SITE}/resolve/${REVISION}/model.safetensors`],
  into: 'models',
  file: 'depth-anything--DA3-SMALL/da3-small.safetensors',
  size: 137248940,
  sha256: '364492e38a3a06d221ac75da7f6621ada3f2361cd24fde11ba79091e9f40efcf',
  model: {
    kind: 'other',
    architecture: MODEL,
    site: 'Hugging Face',
    page: `${SITE}/tree/${REVISION}`,
    version: REVISION,
    card: { name: NAME, licence: 'Apache-2.0' },
  },
}
const OFFER: ModelOffer = {
  id: MODEL,
  name: NAME,
  note: '多视角运镜 · 处理器',
  tip: 'DA3-SMALL · e08cab6 · 从同一场景估计相机和相对深度，不使用高斯模型。',
  licence: { name: 'Apache-2.0', commercial: true },
  files: [WEIGHTS],
}
const MISSING = '请在「模型库」下载 Depth Anything 3 Small，或导入官方 e08cab6 版 model.safetensors'
const ERROR: Record<number, string> = {
  2: '无法读取视角图片，请重新导入静态 PNG、JPEG 或 WebP 图片',
  3: '请使用宽高各 64–8192 像素、长短边比不超过 4、宽高比与首图相差不超过 2% 的照片，并按首图尺寸输出（长边最多 960 像素）',
  4: 'Depth Anything 3 Small 模型文件校验失败，请在「模型库」移除后重新下载',
  5: '重建视角不足，请减小运镜幅度，或换用与首图有明显重叠的同一静止场景照片',
  6: '运镜视频编码失败，请在设置中检查 FFmpeg 的 VP9 支持和磁盘空间',
  7: '写入运镜结果失败，请检查磁盘空间和文件夹权限',
  8: '请移除重复的视角，至少保留同一静止场景的两张不同照片',
}

function unsupported(): string | undefined {
  if (process.platform === 'darwin') {
    if (process.arch !== 'arm64' || parseInt(release()) < 23) return '多视角运镜需要 Apple 芯片和 macOS 14 或更高版本'
  } else if (
    process.platform === 'win32' ? process.arch !== 'x64' : process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)
  ) {
    return '此系统没有可用的 Depth Anything 3 处理器运行环境'
  }
  if (totalmem() < 3.5 * 1024 ** 3) return '多视角运镜需要至少 4 GB 系统内存'
}

function weights(context: PluginContext) {
  return context.models.list().find((m) => m.format === 'safetensors' && m.sha256 === WEIGHTS.sha256 && m.size === WEIGHTS.size)?.path
}

function failure(code: number | null) {
  return Object.assign(new Error(ERROR[code ?? -1] ?? '多视角运镜失败，请检查本机运行环境和可用内存'), { code: 'spatial' })
}

async function prepare(context: PluginContext, r: GenerateRequest, planning: boolean) {
  const spec = r.creation?.studio
  const media = r.media
  if (r.kind !== 'video' || r.task || r.model !== MODEL || spec?.kind !== ID)
    throw new Error('请使用 Depth Anything 3 的「多视角运镜」工具')
  if (
    !media ||
    media.length < 2 ||
    media.length > 12 ||
    r.init ||
    r.mask ||
    r.references?.length ||
    r.control ||
    r.firstFrame ||
    r.lastFrame
  )
    throw new Error('多视角运镜只接收同一场景的 2–12 张静态图片')
  if (!['orbit', 'push', 'slide'].includes(spec.path) || !Number.isFinite(spec.amount) || spec.amount < 0.01 || spec.amount > 1)
    throw new Error('请选择推进、环绕或横移，运镜幅度为 1%–100%')
  if (!Number.isInteger(spec.seconds) || spec.seconds < 1 || spec.seconds > 10 || r.duration !== spec.seconds || r.fps !== 24)
    throw new Error('多视角运镜仅支持每秒 24 帧，时长为 1–10 整秒')
  if (
    ![r.width, r.height].every((v) => Number.isInteger(v) && v >= 64 && v <= 960) ||
    Math.max(r.width, r.height) > 4 * Math.min(r.width, r.height)
  )
    throw failure(3)
  const platform = unsupported()
  if (platform) throw new Error(platform)
  const model = weights(context)
  if (!model) throw new Error(MISSING)
  if (!planning) {
    if (new Set(media).size !== media.length) throw failure(8)
    for (const input of media) {
      const file = isAbsolute(input) && /\.(png|jpe?g|webp)$/i.test(input) ? await stat(input).catch(() => undefined) : undefined
      if (!file?.isFile() || !file.size) throw failure(2)
      if (file.size > 64 * 1024 ** 2) throw new Error('多视角运镜的单张图片不能超过 64 MiB，请缩小图片后重新导入')
    }
    const info = await stat(model).catch(() => undefined)
    if (!info?.isFile() || info.size !== WEIGHTS.size) throw failure(4)
  }
  const command = await context.python.ready(ID)
  const worker = { name: NAME, command, nice: 10, log: { skip: true as const } }
  const args = (mode: 'inspect' | 'render') => ['-IBu', '-X', 'utf8', SCRIPT, mode, String(r.width), String(r.height)]
  return { worker, args, media, model, spec }
}

async function generate(context: PluginContext, r: GenerateRequest, { signal, progress }: JobContext): Promise<Made> {
  if (signal.aborted) throw signal.reason
  const { worker, args, media, model, spec } = await prepare(context, r, false)
  progress({ phase: '准备 FFmpeg', fraction: 0 })
  const ffmpeg = await context.components.need('ffmpeg')
  if (signal.aborted) throw signal.reason
  const dir = await mkdtemp(join(r.dir, 'spatial-'))
  try {
    const cameras: NonNullable<StudioData['cameras']> = []
    const poster = join(dir, 'poster.png')
    const outputs: Made['outputs'] = [
      {
        kind: 'video',
        file: join(dir, 'shot.webm'),
        mime: 'video/webm',
        poster,
        width: r.width,
        height: r.height,
        duration: spec.seconds,
        fps: 24,
      },
    ]
    const frames = 24 * spec.seconds
    let fill: number | undefined
    progress({ phase: '校验模型和视角图片', fraction: 0.02 })
    const { code } = await context.process.run({
      ...worker,
      args: [
        ...args('render'),
        model,
        WEIGHTS.sha256,
        ffmpeg,
        dir,
        r.preview ?? '',
        spec.path,
        String(spec.amount),
        String(spec.seconds),
        ...media,
      ],
      env: { OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '4', MKL_NUM_THREADS: '4' },
      signal,
      onLine(stream, line) {
        if (stream !== 'stdout' || signal.aborted) return
        if (line === 'infer') progress({ phase: '联合估计相机和深度', fraction: 0.08 })
        if (line.startsWith('camera ')) {
          const values = line.slice(7).split(' ').map(Number)
          if (values.length !== 23 || !values.every(Number.isFinite)) return
          const width = values[0]!,
            height = values[1]!
          if (![width, height].every((side) => Number.isInteger(side) && side >= 64 && side <= 8192)) return
          outputs.push({ kind: 'image', file: join(dir, `${cameras.length}.png`), width, height, mime: 'image/png' })
          cameras.push({ intrinsics: values.slice(2, 11), extrinsics: values.slice(11) })
          progress({ phase: `写入深度图 ${cameras.length}/${media.length}`, fraction: 0.35 + (0.1 * cameras.length) / media.length })
        }
        const frame = /^frame (\d+) ([01])$/.exec(line)
        if (frame)
          progress({
            phase: `重投影运镜 ${frame[1]}/${frames}`,
            fraction: 0.45 + (0.54 * Number(frame[1])) / frames,
            preview: frame[2] === '1',
          })
        if (/^done \d+$/.test(line)) fill = Number(line.slice(5))
      },
    })
    if (signal.aborted) throw signal.reason
    if (code !== 0 || cameras.length !== media.length || fill === undefined) throw failure(code)
    for (const path of [poster, ...outputs.map((o) => o.file)]) {
      const info = await stat(path).catch(() => undefined)
      if (!info?.isFile() || !info.size) throw failure(7)
    }
    if (signal.aborted) throw signal.reason
    progress({ phase: '完成运镜', fraction: 1 })
    return {
      outputs,
      studioData: { cameras },
      note: `首图为世界坐标原点；16 位深度值除以 65535 与外参平移同尺度，近暗远亮，极远处截断，非米。重投影补全区域最多约占单帧的 ${fill}%，边缘可能抖动或出现空洞。`,
    }
  } catch (error) {
    await rm(dir, { force: true, recursive: true })
    throw signal.aborted ? signal.reason : error
  }
}

export function activate(context: PluginContext): void {
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((listener) => listener())
  const platform = unsupported()
  let environment: string | undefined = '正在检查多视角运镜运行环境'
  let revision = 0
  async function inspect() {
    const current = ++revision
    const reason = await context.python.ready(ID).then(
      () => undefined,
      (error: Error) => error.message,
    )
    if (current !== revision) return
    environment = reason
    changed()
  }
  context.models.classify({
    kind: 'other',
    architecture: 'da3',
    tensors: ['backbone.pretrained.camera_token', 'cam_dec.fc_fov.0.weight', 'head.scratch.refinenet4_aux'],
  })
  const backend: Backend = {
    id: ID,
    library: context.models.offers(() => (platform ? [] : [OFFER])),
    catalog() {
      const file = weights(context)
      const problem = platform ?? environment ?? (!file ? MISSING : undefined)
      return {
        local: true,
        ready: !problem,
        ...(problem && { problem }),
        ...(!file && !platform && !environment && { noModels: true }),
        note: '本机处理器 · 24 帧/秒 · 首图长边最多 960 像素。重投影补全未拍到的区域，边缘可能抖动或出现空洞。',
        models: [
          {
            id: MODEL,
            name: NAME,
            tiers: [],
            takes: [],
            processorOnly: true,
            capabilities: ['studio-video'],
            creative: { studio: { kind: ID, maxInputs: 12 } },
            ...(file ? { file, sha256: WEIGHTS.sha256 } : { lacking: [NAME], note: MISSING }),
            ...(platform && { unfit: platform }),
          },
        ],
        capabilities: ['studio-video'],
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
        const { worker, args, media } = await prepare(context, r, !!r.planning)
        if (!r.planning) {
          const { code } = await context.process.run({ ...worker, args: [...args('inspect'), ...media] })
          if (code !== 0) throw failure(code)
        }
        return { ok: true }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : '无法检查多视角运镜运行环境' }
      }
    },
    generate: (r, job) => generate(context, r, job),
  }
  context.backends.register(backend)
  context.models.onChange(changed)
  context.python.onChange(ID, () => void inspect())
  void inspect()
}
