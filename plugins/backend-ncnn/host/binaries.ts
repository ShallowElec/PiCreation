import { lstatSync } from 'node:fs'
import { chmod, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { EngineBuild, EngineInstall, EngineLibrary, Library, OfferedFile, PluginContext } from '@picreation/plugin-api'
import type { H3Features, Tool } from './types.ts'

type OS = 'linux' | 'macos' | 'windows'
type Release = { tag: string } & Record<OS, [size: number, sha256: string]>

// Official release archives, including the models shipped with the optional tools.
const releases: Record<Tool, Release> = {
  zimage: {
    tag: '20260626',
    linux: [5086786, '8764381e2c603e33e7df4b3e92c0d9fca81a2a3372d6f35508414b0d92d729be'],
    macos: [11238515, '84ad1d4163b9d0fe2e40b15fd1c8def7d9e11471f4014bfba8a54b057e63d5db'],
    windows: [3530921, 'c24bb4c91ecbadca0958b5524c0edef77543962b42a2e8eaee59108b61c6951a'],
  },
  qwenimage: {
    tag: '20261010',
    linux: [7305696, '8bcc171133e4fa28cec621e56ccca20e2b2f4a92739b537bf39f2e2abd551e5b'],
    macos: [13869057, 'd764ab81fa51507bd9c67613a343976323e2a33591e295b2a77943ade365c89e'],
    windows: [5075299, '0cdefdb7f14edfb9c83e8fdc96068380e9986f6420091cec6960bd4d7b11355e'],
  },
  h3image: {
    tag: '20261118',
    linux: [7737616, '7e4ff92fe767f2aac73601c2cea1113ec13ab618ff698fd188b97ead8eca860e'],
    macos: [14419714, 'c1c1f365f8c719f669c29bbf6fb9438081898438cfbcd668c2e25df0b9e46b2b'],
    windows: [5414650, 'f1f6120f14e1b70e2b8b246fa957d08c90563a2655147b53ec825f5c0d9e5aac'],
  },
  h3: {
    tag: '20261222',
    linux: [13574313, '46679b6d41847b010ad926dd465c63bd871a1fef3e47674224475faae31b6058'],
    macos: [20489380, '17ce280849db22d08711b7737b4fb4bd91326a8c6af44de252e24f1459de48ab'],
    windows: [13591316, 'b20528d369dd4dc57709665dbac0e589804d1e4d275450e578a5dc2d436641b4'],
  },
  rife: {
    tag: '20221029',
    linux: [431302796, '1e2c7ee7fa7daa326542d50622f0afedc80cf6f1858bda411d16385ffa5cdf68'],
    macos: [436537917, '4a63a1f3c9c715773c57d2ee51df1b315ed20cd6c63103e45c483ecc4400b595'],
    windows: [431540241, 'd8e4d772d26cd8006ef0ad0bc82eb191b53c68677d1ae2f42506d74cbbbea606'],
  },
  realesrgan: {
    tag: 'v0.2.5.0',
    linux: [46931474, 'e5aa6eb131234b87c0c51f82b89390f5e3e642b7b70f2b9bbe95b6a285a40c96'],
    macos: [51817124, 'e0ad05580abfeb25f8d8fb55aaf7bedf552c375b5b4d9bd3c8d59764d2cc333a'],
    windows: [45474481, 'abc02804e17982a3be33675e4d471e91ea374e65b70167abc09e31acb412802d'],
  },
  realcugan: {
    tag: '20220728',
    linux: [46704187, 'd745174bd04c0232c89d935b74799311008fda06bea4195f61be5f0f3cc087cb'],
    macos: [51934717, '0df908cbb98b480f85897221b96d37b0bdb70f82d81b2c7037fe950dd5c0fa33'],
    windows: [45977449, 'c6e08d46c11704b1e3a1ada9ddd591cb5005f52f132136c8633ba25def400e01'],
  },
}

const bundledModels: Partial<Record<Tool, string[]>> = {
  rife: ['rife-v4.6/flownet'],
  realesrgan: ['models/realesrgan-x4plus'],
  realcugan: [2, 3, 4].map((scale) => `models-se/up${scale}x-conservative`),
}

function platform(): OS | undefined {
  if (process.platform === 'darwin' && (process.arch === 'arm64' || process.arch === 'x64')) return 'macos'
  if (process.arch !== 'x64') return
  if (process.platform === 'linux') return 'linux'
  if (process.platform === 'win32') return 'windows'
}

type Host = Pick<PluginContext, 'dataDir' | 'engines'> & { process: Pick<PluginContext['process'], 'run'> }
interface Asset {
  tool: Tool
  cli: string
  request: OfferedFile
}

function asset(os: OS, tool: Tool): Asset {
  const program = `${tool}-ncnn-vulkan`
  const { tag } = releases[tool]
  const [size, sha256] = releases[tool][os]
  const esrgan = tool === 'realesrgan'
  const repo = esrgan ? 'xinntao/Real-ESRGAN' : `nihui/${program}`
  const target = os === 'linux' && (tool === 'rife' || tool === 'realcugan' || esrgan) ? 'ubuntu' : os
  const base = `${program}-${esrgan ? '20220424' : tag}-${target}`
  const name = `${base}.zip`
  const file = `downloads/${name}`
  const urls = [`https://github.com/${repo}/releases/download/${tag}/${name}`]
  return {
    tool,
    cli: join(esrgan ? '' : base, os === 'windows' ? `${program}.exe` : program),
    request: { urls, name, file, into: 'data', size, sha256 },
  }
}

function present(file: string, executable = false): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  return !!stat?.isFile() && stat.size > 0 && (!executable || process.platform === 'win32' || !!(stat.mode & 0o100))
}

function complete(dir: string, { cli, tool }: Asset): boolean {
  const folder = join(dir, dirname(cli))
  if (!present(join(dir, cli), true)) return false
  if (process.platform === 'win32' && tool !== 'h3' && !present(join(folder, 'vcomp140.dll'))) return false
  const models = bundledModels[tool]
  return !models || models.every((model) => present(join(folder, `${model}.bin`)) && present(join(folder, `${model}.param`)))
}

async function prepare(files: Asset[], work: EngineInstall) {
  const { stage, signal } = work
  for (const file of files) {
    signal.throwIfAborted()
    const command = join(stage, file.cli)
    const cwd = dirname(command)
    if (process.platform !== 'win32' && present(command)) await chmod(command, 0o755)
    if (!complete(stage, file)) throw new Error(`${file.request.name} 缺少程序或模型文件，请重新下载`)
    if (file.tool === 'rife') {
      for (const dir of await readdir(cwd, { withFileTypes: true })) {
        if (dir.isDirectory() && dir.name !== 'rife-v4.6') await rm(join(cwd, dir.name), { recursive: true })
      }
    } else if (file.tool === 'realesrgan') {
      for (const sample of ['input.jpg', 'input2.jpg', 'onepiece_demo.mp4']) await rm(join(cwd, sample), { force: true })
    }
    const name = `${file.tool}-ncnn-vulkan`
    let help = false
    const code = await work.probe({
      name,
      command,
      cwd,
      args: ['-h'],
      onLine: (_, line) => {
        help ||= line.startsWith(`Usage: ${name}`)
      },
    })
    // Some builds return a non-zero exit code even for -h.
    if (!help || code === null) throw new Error(`${name} 无法启动，请检查系统版本和显卡驱动后重试`)
  }
}

const revision = (files: Asset[]) => files.map((file) => file.request.sha256).join('\n')

/** Previous releases used the upstream folder names, without a receipt. Keep those programs usable during upgrades. */
async function installed(dir: string, files: Asset[]) {
  if (!files.length) return
  const found: Asset[] = []
  let folders: string[] | undefined
  for (const file of files) {
    if (complete(dir, file)) {
      found.push(file)
      continue
    }
    if (dirname(file.cli) === '.') return
    folders ??= (
      await readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return []
      })
    )
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .reverse()
    const folder = dirname(file.cli).replace(/-\d{8}-/, '-(\\d{8})-')
    const matches = new RegExp(`^${folder}$`)
    const previous = folders
      .filter((name) => matches.test(name))
      .map((name) => ({ ...file, cli: join(name, basename(file.cli)) }))
      .find((candidate) => complete(dir, candidate))
    if (!previous) return
    found.push(previous)
  }
  const receipt = await readFile(join(dir, '.release'), 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
  const update = found.some((f, i) => f.cli !== files[i]!.cli) || (receipt !== undefined && receipt !== revision(files))
  return { files: found, update }
}

const noDirector: H3Features = { direct: false, reference: false, audio: false, video: false }

/** A previous install may still be callable without supporting the new workflows. Don't infer flags from its folder. */
async function probe(ctx: Host, command: string, args: string[], signal: AbortSignal) {
  const lines: string[] = []
  const { code } = await ctx.process.run({
    name: basename(command),
    command,
    args,
    cwd: dirname(command),
    signal,
    timeoutMs: 3000,
    log: { skip: true },
    onLine: (_, line) => lines.push(line),
  })
  return code === null ? '' : lines.join('\n')
}

async function h3Features(ctx: Host, command: string, signal: AbortSignal): Promise<H3Features> {
  const help = await probe(ctx, command, ['-h'], signal)
  if (!help.includes('Usage: h3-ncnn-vulkan')) return { ...noDirector, problem: 'H3 无法启动，请更新或重新安装 NCNN 引擎' }
  if (!help.includes('--estimate-memory')) return noDirector
  // Even an integrated Vulkan GPU can be absent from gpu.devices(). This dry run reaches device selection
  // before the tokenizer. Use the executable itself as -m so no model files can be opened or written.
  const output = await probe(ctx, command, ['--estimate-memory', '-m', command, '-s', '32,32', '-f', '22', '-p', 'device'], signal)
  const gpu = /^gpu-id = (\d+)$/m.exec(output)?.[1]
  if (!gpu || !/^canvas 32x32, 22 frames at 24 fps$/m.test(output))
    return { ...noDirector, problem: 'H3 未能启动 Vulkan 设备，请检查显卡驱动并刷新引擎' }
  const device = output
    .split('\n')
    .filter((line) => line.startsWith(`[${gpu} `))
    .join('\n')
  if (/bf16-p\/s=0\/0|llvmpipe|lavapipe|swiftshader/i.test(device))
    return { ...noDirector, problem: 'H3 需要支持 BF16 缓冲区的 Vulkan 显卡' }
  return {
    direct: help.includes('repeat per FL2VA segment'),
    reference: help.includes('ref2va') && help.includes('--reference-short-edge'),
    audio: help.includes('--reference-audio'),
    video: help.includes('--reference-video ') && help.includes('--reference-video-short-edge'),
  }
}

export class Binaries implements Library {
  readonly #library: EngineLibrary
  readonly #commands = new Map<Tool, { id: string; path: string }>()
  #disposed = false
  readonly #stop = new AbortController()
  annotation = false
  h3 = noDirector

  constructor(ctx: Host, busy: () => boolean, cpu: () => boolean) {
    const os = platform()
    const bundles: { build: EngineBuild; files: Asset[] }[] = []
    const add = (item: EngineBuild['item'], folder: string, ...tools: Tool[]) => {
      const files = os ? tools.map((tool) => asset(os, tool)) : []
      const build: EngineBuild = {
        item,
        dir: join(ctx.dataDir, folder),
        installed: [],
        files: files.map((f) => f.request),
        prepare: async (work) => {
          await prepare(files, work)
          await writeFile(join(work.stage, '.release'), revision(files), { flag: 'wx' })
        },
      }
      bundles.push({ build, files })
    }
    add(
      { id: 'engine:ncnn', kind: 'engine', name: 'NCNN Vulkan', recommended: true, note: '图像与视频生成' },
      'engine',
      'zimage',
      'qwenimage',
      'h3image',
      'h3',
    )
    add({ id: 'rife', kind: 'model', name: 'RIFE 4.6', capabilities: ['video-interpolate'], note: '含补帧程序' }, 'rife', 'rife')
    add(
      {
        id: 'realesrgan',
        kind: 'model',
        name: 'Real-ESRGAN',
        capabilities: ['upscale', 'video-upscale'],
        note: '照片与实拍视频超分，需要 Vulkan',
      },
      'realesrgan',
      'realesrgan',
    )
    add(
      {
        id: 'realcugan',
        kind: 'model',
        name: 'Real-CUGAN',
        capabilities: ['upscale', 'video-upscale'],
        note: '插画与动画超分，支持 CPU 和 Vulkan',
      },
      'realcugan',
      'realcugan',
    )
    const builds = bundles.map(({ build }) => build)
    this.#library = ctx.engines({
      staging: join(ctx.dataDir, '.binary-staging'),
      builds: () => builds,
      guard: (build, action) => {
        if ((action === 'remove' || build.installed.length) && busy()) throw new Error('正在生成，请稍后再卸载或更新')
      },
      scan: async () => {
        for (const { build, files } of bundles) {
          const found = await installed(build.dir, files)
          build.installed = found ? [build.dir] : []
          build.update = found?.update ?? false
          if (found && build.item.kind === 'engine') build.item.active = true
          else delete build.item.active
          for (const f of files) this.#commands.delete(f.tool)
          for (const f of found?.files ?? []) this.#commands.set(f.tool, { id: build.item.id, path: join(build.dir, f.cli) })
        }
        const { signal } = this.#stop
        const qwen = this.#commands.get('qwenimage')
        const h3 = this.#commands.get('h3')
        const [help, features] = await Promise.all([
          qwen ? probe(ctx, qwen.path, ['-h'], signal).catch(() => '') : '',
          h3 && !cpu()
            ? h3Features(ctx, h3.path, signal).catch(() => ({ ...noDirector, problem: 'H3 设备检测失败，请刷新或重新安装 NCNN 引擎' }))
            : noDirector,
        ])
        this.annotation = /-i input-image\s+reference image for editing \(repeat 1 to 10 times\)/.test(help)
        this.h3 = features
      },
    })
  }

  command(tool: Tool): string | undefined {
    const command = this.#commands.get(tool)
    if (!this.#disposed && command && !this.#library.changing(command.id)) return command.path
  }

  state() {
    const state = this.#library.state()
    return platform() ? state : { ...state, unsupported: '仅支持 Windows / Linux x64 和 macOS（Intel 或 Apple 芯片）' }
  }

  start() {
    return this.#library.start()
  }
  dispose() {
    this.#disposed = true
    this.#stop.abort()
    this.#library.dispose()
  }
  onChange(listener: () => void) {
    return this.#library.onChange(listener)
  }
  download(id: string) {
    this.#library.download(id)
  }
  cancel(id: string) {
    this.#library.cancel(id)
  }
  remove(id: string) {
    return this.#library.remove(id)
  }
  refresh() {
    return this.#library.refresh()
  }
}
