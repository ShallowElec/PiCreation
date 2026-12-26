import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { totalmem } from 'node:os'
import { join } from 'node:path'
import type { GenerateRequest, JobContext, Made, PluginContext } from '@picreation/plugin-api'
import type { Installation } from './engines.ts'
import { FilmMedia, timeline, type Footage } from './filmMedia.ts'
import { authorizeFilm, filmBundles, filmWeights, setupFilm, type FilmSpec } from './filmModels.ts'
import { TELA_VERSION } from './release.ts'
import { executable } from './unpack.ts'

type Host = Pick<PluginContext, 'dataDir' | 'process' | 'components' | 'models' | 'ask'>
export const localFilmOnly = `视频重绘和关键帧改片仅在应用安装的 Tela ${TELA_VERSION} 上运行，请断开外部服务并启用本机版本`

function validate(r: GenerateRequest): FilmSpec {
  const spec = r.creation?.studio
  if (r.kind !== 'video' || r.task || r.fps !== 24 || (spec?.kind !== 'remake' && spec?.kind !== 'videoEdit'))
    throw new Error('请通过对应的视频重绘或关键帧改片工具运行')
  if (r.init || r.mask || r.references?.length || r.firstFrame || r.lastFrame || r.control || r.vae || r.loras.length)
    throw new Error('视频编辑使用原片和专用素材，不支持额外参考、首尾帧、VAE、LoRA 或控制条件')
  if (!r.prompt.trim() || r.prompt.includes('\0') || Buffer.byteLength(r.prompt) > 1024 ** 2)
    throw new Error('请填写视频编辑提示词，不能含空字符或超过 1 MiB')
  if (r.seed !== null && (!Number.isInteger(r.seed) || r.seed < 0 || r.seed >= 2 ** 32))
    throw new Error('请使用 0 到 4294967295 之间的整数种子')
  if (spec.conform !== undefined && typeof spec.conform !== 'boolean') throw new Error('请选择是否适配原片规格')
  const { count } = timeline(r.width, r.height, r.duration!, spec.conform)
  const inputs = r.media?.length
  if (spec.kind === 'remake') {
    const pins = spec.frames
    if (!Array.isArray(pins) || pins.length < 1 || pins.length > 2 || inputs !== pins.length + 1)
      throw new Error('请为一到两个关键帧分别添加修改图')
    if (pins.some((f, i) => !Number.isInteger(f) || f < 0 || f >= count || (i && f <= pins[i - 1]!)))
      throw new Error('关键帧按 24 帧/秒从 0 开始计数，需按时间排列，不可重复或超出原片')
  } else {
    if (
      !['paint', 'repair', 'dub'].includes(spec.mode) ||
      typeof spec.invert !== 'boolean' ||
      !(spec.strength >= 0.01 && spec.strength <= 1) ||
      ![spec.grow, spec.feather].every((n) => Number.isInteger(n) && n >= 0 && n <= 64)
    )
      throw new Error('请检查重绘模式、幅度、扩张和羽化范围')
    if (spec.mode === 'dub') {
      if (inputs !== 1) throw new Error('重建声音只需要原片，请移除蒙版')
      const span = spec.lock
      if (
        span !== undefined &&
        (!Array.isArray(span) ||
          span.length !== 2 ||
          !(span[0] >= 0 && span[0] < span[1] && span[1] <= r.duration! && span[1] - span[0] < r.duration!))
      )
        throw new Error('请选取原片内的一段对白，不能锁定整段')
    } else if (inputs !== 2 || spec.lock) throw new Error('重绘需要原片和蒙版，不使用对白锁定')
  }
  return spec
}

function inputs(spec: FilmSpec, paths: string[], sound: boolean): string[] {
  const source = paths[0]!
  const audio = ['--audio', sound ? 'forced' : 'none']
  if (spec.kind === 'remake') return [...paths.flatMap((path) => ['--ref', path]), '--pins', spec.frames.join(','), ...audio]
  if (spec.mode === 'dub') {
    const span = spec.lock
    // The CLI conditions on millisecond ticks; finish() splices the exact requested samples at the original rate.
    const lock = span ? `forced:${Math.floor(span[0] * 1000) / 1000}s-${Math.ceil(span[1] * 1000) / 1000}s` : 'generate'
    return ['--dub', source, '--audio', lock]
  }
  const mask = [paths[1], spec.invert && 'invert', spec.grow && `grow=${spec.grow}`, spec.feather && `feather=${spec.feather}`]
    .filter(Boolean)
    .join(':')
  return [
    '--canvas',
    source,
    '--mask',
    mask,
    '--denoise',
    String(spec.strength),
    '--diff-diffusion',
    'auto',
    ...(spec.mode === 'repair' ? ['--facefix'] : []),
    ...audio,
  ]
}

/** Only the private, probed server's installation can create this runner. It never posts a studio job to that server. */
export class TelaFilm {
  readonly #host: Host
  readonly #install: Installation
  readonly #vram: number
  readonly #command: string
  #probed = false

  constructor(host: Host, install: Installation, vram: number) {
    this.#host = host
    this.#install = install
    this.#vram = vram
    this.#command = executable(install.dir, 'tela')
  }

  models() {
    return filmBundles(this.#host.models).map(({ model }) => model)
  }

  #root(spec: FilmSpec, r: GenerateRequest) {
    const bundle = filmBundles(this.#host.models).find((b) => b.kind === spec.kind && b.model.id === r.model)
    if (!bundle) throw new Error('请选择与视频编辑工具对应的本机模型')
    if (!bundle.root) throw new Error(setupFilm(spec.kind))
    return bundle.root
  }

  async #probe(signal: AbortSignal) {
    if (this.#probed) return
    const needed = new Set([
      '--canvas',
      '--mask',
      '--diff-diffusion',
      '--facefix',
      '--dub',
      '--audio',
      '--remake',
      '--pins',
      '--knots',
      '--offline',
      '--metadata',
    ])
    let version: string | undefined
    const result = await this.#host.process
      .run({
        name: 'Tela 视频编辑检查',
        command: this.#command,
        args: ['render', '--help'],
        cwd: this.#install.dir,
        log: { skip: true },
        timeoutMs: 15_000,
        signal,
        onLine(_, line) {
          version ??= /^sfumato tela v?(\S+)/.exec(line)?.[1]
          for (const flag of needed) if (line.includes(flag)) needed.delete(flag)
        },
      })
      .catch(() => undefined)
    signal.throwIfAborted()
    if (result?.code !== 0 || needed.size || version !== TELA_VERSION.slice(1))
      throw new Error(`Tela 缺少视频编辑功能，请在「引擎与平台」重新安装 ${TELA_VERSION}`)
    this.#probed = true
  }

  async #plan(r: GenerateRequest, signal: AbortSignal) {
    const spec = validate(r)
    const root = this.#root(spec, r)
    if (this.#vram < 3000) throw new Error('Tela 视频编辑至少需要 3 GB 显存，请切换显卡')
    await this.#probe(signal)
    const media = new FilmMedia(this.#host, await this.#host.components.need('ffmpeg'), signal)
    const footage = r.planning ? undefined : await media.inspect(r, spec)
    // Both the decoded canvas and a full-size fitted copy live in host memory in this engine version.
    if (footage && 6 * footage.grid.width * footage.grid.height * footage.grid.frames >= totalmem())
      throw new Error('本机内存不足以展开这段视频，请先缩小画面或缩短视频')
    return { spec, root, media, footage }
  }

  async check(r: GenerateRequest) {
    await this.#plan(r, AbortSignal.timeout(90_000))
  }

  async prepare(r: GenerateRequest, job: JobContext, seed: number): Promise<() => Promise<Made>> {
    const signal = job.signal as AbortSignal
    job.progress({ phase: '核对原片与本机权重' })
    const { spec, root, media, footage } = await this.#plan(r, signal)
    if (!footage) throw new Error('请先准备实际视频素材')
    job.progress({ phase: '等待确认 MiniMax H3 许可' })
    await authorizeFilm(this.#host, spec.kind)
    signal.throwIfAborted()
    return async () => {
      signal.throwIfAborted()
      if (this.#root(spec, r) !== root) throw new Error('视频编辑模型位置已变化，请重新选择')
      const work = await mkdtemp(join(r.dir, 'tela-'))
      try {
        if (footage.adapt) job.progress({ phase: '适配画面和时间轴' })
        const paths = await media.prepare(work, footage)
        const prompt = join(work, 'prompt.txt')
        await writeFile(prompt, r.prompt, { mode: 0o600, flag: 'wx', signal })
        const rendered = await this.#render(job, spec, seed, root, media, footage, paths, prompt, work)
        job.progress({ phase: '还原原片规格并校验结果' })
        const output = await media.finish(r.dir, rendered, footage, spec)
        return { seed, outputs: [output] }
      } catch (error) {
        await rm(join(r.dir, 'video.mp4'), { force: true })
        signal.throwIfAborted()
        if (error instanceof Error && 'syscall' in error)
          throw new Error('无法读写视频编辑文件，请检查磁盘空间和目录权限', { cause: error })
        throw error
      } finally {
        await rm(work, { recursive: true, force: true })
      }
    }
  }

  async #render(
    job: JobContext,
    spec: FilmSpec,
    seed: number,
    root: string,
    media: FilmMedia,
    footage: Footage,
    paths: string[],
    prompt: string,
    work: string,
  ) {
    const { source, grid } = footage
    const dub = spec.kind === 'videoEdit' && spec.mode === 'dub'
    const out = join(work, dub ? 'render.wav' : 'render.mp4')
    const args = [
      'render',
      '--offline',
      '--metadata',
      'none',
      '--preview',
      'off',
      '--device',
      this.#install.build.device.slice('cuda:'.length),
      '--models',
      root,
      ...filmWeights(spec.kind),
      '--size',
      `${grid.width}x${grid.height}`,
      '--frames',
      String(grid.frames),
      ...inputs(spec, paths, !!source.audio),
      '--seed',
      String(seed),
      '--prompt',
      `@${prompt}`,
      '--video-codec',
      'auto',
      '-o',
      out,
    ]
    let oom = false,
      disk = false,
      mask = false,
      encoder = false
    job.progress({
      phase: spec.kind === 'remake' ? '按关键帧改片' : dub ? '重建声音' : spec.mode === 'repair' ? '修复蒙版区域' : '重绘蒙版区域',
    })
    const result = await this.#host.process
      .run({
        command: this.#command,
        name: 'Tela 视频编辑',
        args,
        cwd: this.#install.dir,
        log: { skip: true },
        signal: job.signal,
        env: {
          TELA_CACHE: join(this.#host.dataDir, 'tela', 'cache'),
          TELA_OFFLINE: '1',
          HF_HUB_CACHE: 'off',
          COMFYUI_MODELS: 'off',
          TELA_FFMPEG: media.ffmpeg,
          TELA_FFPROBE: media.ffprobe,
          TELA_OUTPUT_DIR: work,
          TELA_OVERWRITE: '0',
        },
        onLine(_, line) {
          oom ||= /out[ _]of[ _]memory|bad_alloc|failed to allocate|insufficient (?:v?ram|memory)/i.test(line)
          disk ||= /no space left|disk (?:is )?full/i.test(line)
          mask ||= /mask.*(?:empty|active pixels|all.black)/i.test(line)
          encoder ||= /libx264|nvenc.*(?:fail|error|not found)/i.test(line)
          const step = /\bstep\s+(\d+)\s*\/\s*(\d+)\b/i.exec(line)
          if (step && Number(step[2]) > 0) job.progress({ fraction: Math.min(0.9, 0.1 + (0.8 * Number(step[1])) / Number(step[2])) })
        },
      })
      .catch(() => undefined)
    if (job.signal.aborted) throw job.signal.reason
    if (result?.code === 0) return out
    if (oom) throw Object.assign(new Error('Tela 内存或显存不足，请释放显存、缩小画面或缩短片段'), { code: 'out_of_memory' })
    if (disk) throw new Error('视频编辑磁盘空间不足，请清理缓存或更换目录')
    if (mask) throw new Error('请在蒙版上用白色指定要重绘的区域，透明度不参与计算')
    if (encoder) throw new Error('请使用支持 libx264 或 H.264 NVENC 的 FFmpeg，并检查显卡驱动')
    throw new Error('Tela 本机视频编辑失败，请检查导入的配套文件、蒙版和显卡驱动')
  }
}
