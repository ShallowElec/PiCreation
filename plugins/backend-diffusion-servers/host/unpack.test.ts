import { createHash } from 'node:crypto'
import { createReadStream, existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { engineProbe, extractEngine, localProcesses } from '@picreation/kernel/testing'
import type { RunSpec } from '@picreation/plugin-api'
import { TELA_VERSION, audioChoices, type Build } from './release.ts'
import { executable, unpack } from './unpack.ts'

const root = 'libexec/multimodal'
const result = (code: number) => ({ code, tail: [] })
const working = async ({ command, args, onLine }: RunSpec) => {
  const kind = await readFile(command, 'utf8')
  if (kind === 'cli') return result(args[0] === '--help' || args[0] === '--check-cuda-runtime' ? 0 : 1)
  if (kind === 'runner' && args[0] === '--help') onLine?.('stderr', 'usage: multimodal-server [options]')
  return result(2)
}

async function fixture(platform: 'linux' | 'win32', variant: Build['variant'] = 'cuda') {
  const dir = await mkdtemp(join(tmpdir(), 'multimodal-'))
  const own = Object.getOwnPropertyDescriptor(process, 'platform')!
  onTestFinished(async () => {
    Object.defineProperty(process, 'platform', own)
    await rm(dir, { recursive: true, force: true })
  })
  Object.defineProperty(process, 'platform', { value: platform })
  const stage = join(dir, 'stage')
  await mkdir(stage)
  const suffix = platform === 'win32' ? '.exe' : ''
  const id = variant === 'cu134' || variant === 'cu128' ? 'tela' : 'multimodal'
  const base: Record<string, string> =
    id === 'tela'
      ? { [`bin/tela${suffix}`]: 'tela', 'presets/recipes.json': '{}' }
      : {
          [`bin/multimodal${suffix}`]: 'cli',
          [`${root}/flux/multimodal-server${suffix}`]: 'runner',
          [`${root}/qwen/multimodal-server${suffix}`]: 'runner',
          [`${root}/runtime/cuda-libraries.txt`]: 'cudart',
          [`${root}/runtime/cuda-runners.txt`]: 'flux\r\nqwen\r\n',
        }
  const extra: Record<string, string> = {}
  const controller = new AbortController()
  const parts = variant === 'rocm' ? ['ba', 'se'] : ['base']
  const asset = (name: string) => ({ name, size: name.length, sha256: '' })
  const build: Build = { variant, device: variant, note: '', tip: '', recommended: true, files: parts.map(asset), runtime: asset('extra') }
  for (const part of [...parts, 'extra']) await writeFile(join(dir, part), part)
  const archive = {
    async extract(path: string, into: string) {
      const name = await readFile(path, 'utf8')
      if (name !== 'base' && name !== 'extra') throw new Error('Incomplete archive')
      for (const [file, data] of Object.entries(name === 'base' ? base : extra)) {
        await mkdir(dirname(join(into, file)), { recursive: true })
        await writeFile(join(into, file), data)
      }
    },
  }
  const runtime = vi.fn(async () => archive.extract(join(dir, 'extra'), stage))
  const prepare = async (run = working) => {
    const { signal } = controller
    await extractEngine(
      parts.map((part) => join(dir, part)),
      stage,
      parts.length > 1,
      signal,
      archive,
    )
    return unpack(build, { stage, signal, companion: runtime, probe: engineProbe({ run }, signal) }, id)
  }
  return { archive, base, controller, extra, prepare, runtime, stage }
}

const fixtures = process.env['PICREATION_MEDIA_FIXTURES']
it.skipIf(!fixtures || process.platform !== 'linux' || process.arch !== 'x64')(
  'loads the pinned audio.cpp CPU archive and its ggml backend without system library overrides',
  async ({ signal }) => {
    const build = audioChoices().builds.find((b) => b.device === 'cpu')!
    const asset = build.files[0]!
    const path = join(fixtures!, asset.name)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path, { signal })) hash.update(chunk)
    expect(hash.digest('hex')).toBe(asset.sha256)
    const stage = await mkdtemp(join(tmpdir(), 'audio-cpp-'))
    const processes = localProcesses(() => {})
    onTestFinished(async () => {
      await processes.close()
      await rm(stage, { recursive: true, force: true })
    })
    const archive = {
      async extract(file: string, into: string) {
        const { code } = await processes.run({ name: 'tar', command: 'tar', args: ['-xzf', file, '-C', into], signal, log: { skip: true } })
        expect(code).toBe(0)
      },
    }
    await extractEngine([path], stage, false, signal, archive)
    await unpack(build, { stage, signal, companion: vi.fn(), probe: engineProbe(processes, signal) }, 'audio-cpp')
    expect(existsSync(join(stage, 'libggml.so.0'))).toBe(true)
  },
)

it.each(['linux', 'win32'] as const)('probes Tela on %s without Multimodal.cpp runners or a companion download', async (os) => {
  const f = await fixture(os, 'cu134')
  const bin = os === 'win32' ? 'bin/tela.exe' : 'bin/tela'
  const probe = vi.fn(async ({ onLine }: RunSpec) => {
    onLine?.('stdout', `sfumato tela ${TELA_VERSION.slice(1)} (abi v1)`)
    return result(0)
  })
  await f.prepare(probe)
  expect(probe).toHaveBeenCalledWith(expect.objectContaining({ command: join(f.stage, bin), args: ['--version'], cwd: f.stage }))
  expect(f.runtime).not.toHaveBeenCalled()
})

it('rejects a different Tela CLI version even when the process exits successfully', async () => {
  const f = await fixture('linux', 'cu128')
  await expect(
    f.prepare(async ({ onLine }) => {
      onLine?.('stdout', 'sfumato tela 0.4.0 (abi v1)')
      return result(0)
    }),
  ).rejects.toThrow('版本不匹配')
})

it('rejects a Tela archive without the model manifest before running its CLI', async () => {
  const f = await fixture('linux', 'cu134')
  delete f.base['presets/recipes.json']
  const probe = vi.fn(working)
  await expect(f.prepare(probe)).rejects.toThrow('模型清单')
  expect(probe).not.toHaveBeenCalled()
})

it('assembles the ROCm parts in order and leaves only the extracted release in staging', async () => {
  const f = await fixture('linux', 'rocm')
  await f.prepare()
  expect(await readFile(executable(f.stage), 'utf8')).toBe('cli')
  expect((await readdir(f.stage)).sort()).toEqual(['bin', 'libexec'])
  expect(f.runtime).not.toHaveBeenCalled()
})

it('removes the joined archive and starts no programs when cancelled during extraction', async () => {
  const f = await fixture('linux', 'rocm')
  const stop = new Error('stopped')
  f.archive.extract = async () => f.controller.abort(stop)
  const probe = vi.fn(working)
  await expect(f.prepare(probe)).rejects.toBe(stop)
  expect(await readdir(f.stage)).toEqual([])
  expect(probe).not.toHaveBeenCalled()
})

it('rejects a CLI that cannot start before requesting any companion', async () => {
  const f = await fixture('linux')
  await expect(f.prepare(async () => result(127))).rejects.toThrow('无法启动')
  expect(f.runtime).not.toHaveBeenCalled()
})

it.each(['linux', 'win32'] as const)('keeps working system CUDA on %s when runners print help on stderr and exit 2', async (platform) => {
  const f = await fixture(platform)
  await f.prepare()
  expect(f.runtime).not.toHaveBeenCalled()
})

it('installs Linux CUDA when the system check passes but one runner exits without usage, then probes it again', async () => {
  const f = await fixture('linux')
  const lib = `${root}/runtime/libcudart.so.12`
  f.extra[lib] = 'bundled'
  const qwen = join(f.stage, root, 'qwen', 'multimodal-server')
  const attempts: boolean[] = []
  await f.prepare(async (spec) => {
    if (spec.command === qwen) {
      const bundled = existsSync(join(f.stage, lib))
      attempts.push(bundled)
      if (!bundled) return result(0)
    }
    return working(spec)
  })
  expect(attempts).toEqual([false, true])
})

it('rejects a runner that still cannot load with the companion instead of publishing a broken engine', async () => {
  const f = await fixture('linux')
  f.base[`${root}/flux/multimodal-server`] = 'broken'
  await expect(f.prepare()).rejects.toThrow('CUDA 运行库')
  expect(f.runtime).toHaveBeenCalledTimes(1)
})

it('restores Windows shared, ggml and companion DLLs only beside their listed runners', async () => {
  const f = await fixture('win32')
  f.base[`${root}/flux/shared-dlls.txt`] = '\uFEFF1/image-core.dll\r\n'
  f.base[`${root}/runtime/dlls/1/image-core.dll`] = 'shared'
  f.base[`${root}/runtime/ggml/cuda/runners.txt`] = 'qwen\n'
  f.base[`${root}/runtime/ggml/cuda/ggml.dll`] = 'ggml'
  const dlls = ['cudart64_13.dll', 'cublas64_13.dll', 'cublasLt64_13.dll', 'cufft64_12.dll']
  for (const dll of dlls) f.extra[`${root}/runtime/${dll}`] = dll
  await f.prepare(async (spec) => (spec.args[0] === '--check-cuda-runtime' ? result(1) : working(spec)))
  const flux = join(f.stage, root, 'flux')
  const qwen = join(f.stage, root, 'qwen')
  expect(await readFile(join(flux, 'image-core.dll'), 'utf8')).toBe('shared')
  expect(await readFile(join(qwen, 'ggml.dll'), 'utf8')).toBe('ggml')
  expect(existsSync(join(qwen, 'image-core.dll'))).toBe(false)
  expect(existsSync(join(flux, 'ggml.dll'))).toBe(false)
  for (const dir of [flux, qwen]) for (const dll of dlls) expect(await readFile(join(dir, dll), 'utf8')).toBe(dll)
})

it('never replaces a DLL already bundled beside the Windows runner', async () => {
  const f = await fixture('win32')
  f.base[`${root}/flux/shared-dlls.txt`] = '1/image.dll'
  f.base[`${root}/runtime/dlls/1/image.dll`] = 'shared'
  f.base[`${root}/flux/image.dll`] = 'private'
  await expect(f.prepare()).rejects.toThrow('清单')
  expect(await readFile(join(f.stage, root, 'flux/image.dll'), 'utf8')).toBe('private')
})

it.each([
  ['flux/shared-dlls.txt', '1/../../outside.dll'],
  ['runtime/cuda-runners.txt', '../other'],
  ['runtime/cuda-runners.txt', 'flux\nflux\n'],
])('rejects invalid Windows library manifests (%s: %s) before fetching CUDA', async (path, content) => {
  const f = await fixture('win32')
  f.base[`${root}/${path}`] = content
  await expect(f.prepare()).rejects.toThrow('清单')
  expect(f.runtime).not.toHaveBeenCalled()
})
