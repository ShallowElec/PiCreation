import { createReadStream, createWriteStream, lstatSync, statSync } from 'node:fs'
import { link, readFile, readdir, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { PluginContext, RunSpec } from '@picreation/plugin-api'
import { TELA_VERSION, type Build, type LocalEngine } from './release.ts'

const binary = (name: string) => (process.platform === 'win32' ? `${name}.exe` : name)
const file = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile()
const incomplete = (what: string) => new Error(`Multimodal.cpp 安装包的${what}缺失或无效，请重新下载`)

export function executable(dir: string, id: LocalEngine = 'multimodal'): string {
  return id === 'audio-cpp' ? join(dir, binary('audiocpp_cli')) : join(dir, 'bin', binary(id))
}

async function entries(path: string, valid: RegExp, signal: AbortSignal) {
  const text = await readFile(path, { encoding: 'utf8', signal })
  const lines = text
    .replace(/^\uFEFF/, '')
    .replace(/\r?\n$/, '')
    .split(/\r?\n/)
  if (lines.some((line) => !valid.test(line)) || new Set(lines).size !== lines.length) throw incomplete('运行库清单')
  return lines
}

async function runners(root: string, manifest: string, signal: AbortSignal) {
  if (!file(manifest)) throw incomplete('运行器清单')
  const names = await entries(manifest, /^[a-z0-9][a-z0-9-]*$/, signal)
  return names.map((name) => {
    const dir = join(root, name)
    if (!file(join(dir, binary('multimodal-server')))) throw incomplete(`运行器 ${name}`)
    return dir
  })
}

/** Windows loads DLLs beside each runner. Keep large libraries shared unless the volume cannot make hard links. */
async function install(dirs: string[], libraries: string[], signal: AbortSignal) {
  for (const dir of dirs) {
    for (const source of libraries) {
      signal.throwIfAborted()
      const to = join(dir, basename(source))
      try {
        await link(source, to)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw incomplete('运行库清单')
        await pipeline(createReadStream(source), createWriteStream(to, { flags: 'wx' }), { signal })
      }
    }
  }
}

async function windowsLibraries(root: string, signal: AbortSignal) {
  for (const backend of ['cpu', 'cuda']) {
    const dir = join(root, 'runtime', 'ggml', backend)
    const manifest = join(dir, 'runners.txt')
    if (!file(manifest)) continue
    const dlls = (await readdir(dir, { withFileTypes: true })).filter((f) => f.isFile() && /^ggml.*\.dll$/i.test(f.name))
    if (!dlls.some((f) => f.name.toLowerCase() === 'ggml.dll')) throw incomplete(`${backend} 版 ggml.dll`)
    await install(
      await runners(root, manifest, signal),
      dlls.map((f) => join(dir, f.name)),
      signal,
    )
  }
  for (const runner of await readdir(root, { withFileTypes: true })) {
    if (!runner.isDirectory()) continue
    const dir = join(root, runner.name)
    const manifest = join(dir, 'shared-dlls.txt')
    if (!file(manifest)) continue
    const dlls = await entries(manifest, /^[1-9]\d*\/[a-z0-9_][a-z0-9._+-]*\.dll$/i, signal)
    const sources = dlls.map((name) => join(root, 'runtime', 'dlls', name))
    // A relative symlink could point elsewhere once linked into a different directory.
    if (sources.some((path) => !lstatSync(path, { throwIfNoEntry: false })?.isFile())) throw incomplete('共享运行库')
    await install([dir], sources, signal)
  }
}

async function cudaLibraries(dir: string) {
  const files = await readdir(dir, { withFileTypes: true })
  return ['cudart', 'cublas', 'cublasLt', 'cufft'].flatMap((family) => {
    const pattern = new RegExp(`^${family}64_[0-9]+\\.dll$`)
    const dlls = files.filter((f) => f.isFile() && pattern.test(f.name))
    if (!dlls.length && family === 'cufft') return []
    if (dlls.length !== 1) throw incomplete(`CUDA 运行库 ${family}`)
    return [join(dir, dlls[0]!.name)]
  })
}

/** The caller owns the verified downloads and a fresh staging directory. Never publish a build before its probes finish. */
export async function unpack(
  ctx: Pick<PluginContext, 'archive' | 'process'>,
  build: Build,
  archives: string[],
  stage: string,
  runtime: () => Promise<string>,
  signal: AbortSignal,
  id: LocalEngine,
): Promise<void> {
  const extract = async (path: string) => {
    signal.throwIfAborted()
    // Extraction cannot be interrupted: wait for its writes to finish before the caller removes staging.
    await ctx.archive.extract(path, stage)
    signal.throwIfAborted()
  }
  if (archives.length === 1) await extract(archives[0]!)
  else {
    const joined = join(stage, '.rocm.tar.gz')
    try {
      for (const [i, part] of archives.entries()) {
        signal.throwIfAborted()
        await pipeline(createReadStream(part), createWriteStream(joined, { flags: i ? 'a' : 'wx' }), { signal })
      }
      await extract(joined)
    } finally {
      await rm(joined, { force: true })
    }
  }

  const cli = executable(stage, id)
  if (id === 'audio-cpp') {
    if (!file(cli)) throw new Error('audio.cpp 安装包缺少主程序，请重新下载')
    const probe = async (arg: string, prefix: string) => {
      let found = false
      const { code } = await ctx.process.run({
        name: 'audio.cpp 环境检查',
        command: cli,
        args: [arg],
        cwd: stage,
        log: { skip: true },
        timeoutMs: 15_000,
        signal,
        onLine: (stream, line) => {
          found ||= stream === 'stdout' && line.startsWith(prefix)
        },
      })
      signal.throwIfAborted()
      return code === 0 && found
    }
    if (!(await probe('--help', 'audiocpp_cli --task '))) throw new Error('audio.cpp 无法启动，请检查系统版本和运行库后重试')
    // Help loads the CLI's dependencies, but ggml only loads the portable backends when enumerating devices.
    const registry = build.variant === 'metal' ? 'MTL' : build.variant === 'vulkan' ? 'Vulkan' : 'CPU'
    if (!(await probe('--list-devices', `${registry}:0 `)))
      throw new Error(
        build.variant === 'vulkan'
          ? 'audio.cpp 未找到可用的 Vulkan 设备，请更新显卡驱动或改用 CPU 版'
          : `audio.cpp 无法加载 ${build.note} 运行库，请检查系统版本后重新安装`,
      )
    return
  }
  if (id === 'tela') {
    if (!file(cli) || !file(join(stage, 'presets', 'recipes.json'))) throw new Error('Tela 安装包缺少主程序或模型清单，请重新下载')
    let version: string | undefined
    const { code } = await ctx.process.run({
      name: 'Tela 环境检查',
      command: cli,
      args: ['--version'],
      cwd: stage,
      timeoutMs: 15_000,
      signal,
      onLine: (_, line) => {
        version ??= /^sfumato tela v?(\S+)/.exec(line)?.[1]
      },
    })
    signal.throwIfAborted()
    if (code !== 0) throw new Error('Tela 无法启动，请检查系统版本和 NVIDIA 驱动后重试')
    if (version !== TELA_VERSION.slice(1)) throw new Error('Tela 主程序版本不匹配，请重新下载')
    return
  }

  const root = join(stage, 'libexec', 'multimodal')
  if (!file(cli) || !statSync(root, { throwIfNoEntry: false })?.isDirectory()) throw incomplete('主程序或运行器')
  const windows = process.platform === 'win32'
  if (windows) await windowsLibraries(root, signal)
  const probe = async (command: string, arg: string, onLine?: RunSpec['onLine']) => {
    signal.throwIfAborted()
    const { code } = await ctx.process.run({
      name: 'Multimodal.cpp 环境检查',
      command,
      args: [arg],
      cwd: command === cli ? stage : root,
      env: { MULTIMODAL_HOME: join(stage, '.probe') },
      timeoutMs: 15_000,
      signal,
      onLine,
    })
    signal.throwIfAborted()
    return code
  }
  if ((await probe(cli, '--help')) !== 0) throw new Error('Multimodal.cpp 无法启动，请检查系统版本与引擎要求是否相符')
  if (build.variant !== 'cuda') return

  const dir = join(root, 'runtime')
  const dirs = await runners(root, join(dir, 'cuda-runners.txt'), signal)
  const ready = async () => {
    for (const runner of dirs) {
      let usage = false
      const code = await probe(join(runner, binary('multimodal-server')), '--help', (_, line) => {
        usage ||= line.startsWith('usage: multimodal-server ')
      }).catch(() => {
        // A missing DLL can prevent the process from starting at all.
        signal.throwIfAborted()
        return null
      })
      if (!usage || (code !== 0 && code !== 2)) return false
    }
    return true
  }
  if (file(join(dir, 'cuda-libraries.txt'))) {
    if ((await probe(cli, '--check-cuda-runtime')) === 0 && (await ready())) return
    signal.throwIfAborted()
    await extract(await runtime())
  }
  if (windows) await install(dirs, await cudaLibraries(dir), signal)
  if (!(await ready())) throw new Error('Multimodal.cpp 无法加载 CUDA 运行库，请检查 NVIDIA 驱动后重试')
}
