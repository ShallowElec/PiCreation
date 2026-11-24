import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ComponentInfo } from './shared/api'
import { Components } from './components'
import { pickWheel, uvAsset, type Machine } from './runtimes'

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-components-'))
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

/** A machine with these files (and what some of them hold) and these programs' answers; nothing else is there. */
const machine = (
  files: string[],
  answers: Record<string, string>,
  env: Record<string, string> = {},
  platform = 'linux',
  texts: Record<string, string> = {},
): Machine => ({
  platform: platform as NodeJS.Platform,
  arch: 'x64',
  env: { PATH: '/usr/bin', ...env },
  run: async (command, args) => answers[[command, ...args].join(' ')] ?? null,
  contains: async (path, text) => texts[path]?.includes(text) ?? false,
  // Only the test's own folder is looked at for real, never this machine's CUDA or Python.
  exists: async (path) =>
    files.includes(path) ||
    (path.startsWith(root) &&
      access(path).then(
        () => true,
        () => false,
      )),
})

/** nvidia-smi's answer on a machine with an NVIDIA driver of this version. */
const driver = (version: string) => ({ 'nvidia-smi --query-gpu=driver_version --format=csv,noheader': `${version}\n` })

async function states(m: Machine): Promise<Record<string, Pick<ComponentInfo, 'state' | 'path'>>> {
  const components = new Components(root, () => {}, m)
  await components.detect()
  return Object.fromEntries(components.list().map((c) => [c.id, { state: c.state, ...(c.path ? { path: c.path } : {}) }]))
}

describe('Components', () => {
  it.each<[string, Machine, string, Pick<ComponentInfo, 'state' | 'path'>]>([
    ['uv on PATH', machine(['/usr/bin/uv'], { '/usr/bin/uv --version': 'uv 0.9.7 (x)' }), 'uv', { state: 'system', path: '/usr/bin/uv' }],
    ['no uv', machine([], {}), 'uv', { state: 'missing' }],
    [
      'a Python that uv finds',
      machine(['/usr/bin/uv'], {
        '/usr/bin/uv --version': 'uv 0.9.7',
        '/usr/bin/uv python find --system >=3.10': '/py/bin/python3.13\n',
        '/py/bin/python3.13 --version': 'Python 3.13.9',
      }),
      'python',
      { state: 'system', path: '/py/bin/python3.13' },
    ],
    [
      'only a virtual environment’s python3 on PATH',
      machine(
        ['/proj/.venv/bin/python3', '/proj/.venv/pyvenv.cfg'],
        { '/proj/.venv/bin/python3 --version': 'Python 3.12.3' },
        { PATH: '/proj/.venv/bin' },
      ),
      'python',
      { state: 'missing' },
    ],
    ['a python3 too old', machine(['/usr/bin/python3'], { '/usr/bin/python3 --version': 'Python 3.8.10' }), 'python', { state: 'missing' }],
    [
      'cuBLASLt in the loader cache',
      machine([], { ...driver('590.48.01'), 'ldconfig -p': '\tlibcublasLt.so.13 (libc6,x86-64) => /opt/cuda/lib64/libcublasLt.so.13\n' }),
      'cuda-13',
      { state: 'system', path: '/opt/cuda/lib64' },
    ],
    [
      'cuBLASLt of another major only',
      machine(['/usr/local/cuda/lib64/libcublasLt.so.12'], driver('590.48.01')),
      'cuda-13',
      { state: 'missing' },
    ],
    [
      'cuDNN built for CUDA 12',
      machine(['/usr/lib/libcudnn.so.9'], driver('590.48.01'), {}, 'linux', { '/usr/lib/libcudnn_adv.so.9': 'libcublasLt.so.12' }),
      'cudnn-12',
      { state: 'system', path: '/usr/lib' },
    ],
    [
      'cuDNN built for CUDA 13, for CUDA 12',
      machine(['/usr/lib/libcudnn.so.9'], driver('590.48.01'), {}, 'linux', { '/usr/lib/libcudnn_adv.so.9': 'libcublasLt.so.13' }),
      'cudnn-12',
      { state: 'missing' },
    ],
    ['no NVIDIA driver, for CUDA', machine([], {}), 'cuda-12', { state: 'unavailable' }],
    ['a driver too old for CUDA 13', machine([], driver('550.54.14')), 'cudnn-13', { state: 'unavailable' }],
    [
      'cuBLASLt under CUDA_PATH_V12_8 on Windows',
      machine(['C:\\cuda/bin/cublasLt64_12.dll'], driver('560.94'), { CUDA_PATH_V12_8: 'C:\\cuda' }, 'win32'),
      'cuda-12',
      { state: 'system', path: 'C:\\cuda/bin' },
    ],
  ])('finds %s', async (_, m, id, expected) => {
    expect((await states(m))[id]).toEqual(expected)
  })

  it('gives what it found on the machine without downloading anything', async () => {
    const components = new Components(root, () => {}, machine(['/usr/bin/uv'], { '/usr/bin/uv --version': 'uv 0.9.7' }))
    expect(await components.need('uv')).toBe('/usr/bin/uv')
  })

  it('removes only what it downloaded', async () => {
    await mkdir(join(root, 'uv', '0.13.9'), { recursive: true })
    await writeFile(join(root, 'uv', '0.13.9', 'uv'), '')
    const m = machine(['/usr/bin/uv'], { '/usr/bin/uv --version': 'uv 0.9.7' })
    const components = new Components(root, () => {}, m)
    await components.detect()
    expect(components.list()[0]).toMatchObject({ state: 'installed', path: join(root, 'uv', '0.13.9', 'uv') })
    await components.remove('uv')
    expect(components.list()[0]).toMatchObject({ state: 'system', path: '/usr/bin/uv' })
  })
})

describe('uvAsset', () => {
  it.each([
    ['linux', 'x64', 'uv-x86_64-unknown-linux-gnu.tar.gz'],
    ['linux', 'arm64', 'uv-aarch64-unknown-linux-gnu.tar.gz'],
    ['win32', 'x64', 'uv-x86_64-pc-windows-msvc.zip'],
    ['darwin', 'arm64', 'uv-aarch64-apple-darwin.tar.gz'],
    ['linux', 'ia32', null],
    ['freebsd', 'x64', null],
  ])('picks the uv build for %s on %s', (platform, arch, asset) => {
    expect(uvAsset(platform, arch)).toBe(asset)
  })
})

describe('pickWheel', () => {
  const file = (filename: string) => ({ filename, url: `https://files/${filename}`, size: 1, digests: { sha256: 'a' } })
  const releases = {
    '13.8.0.4': [file('nvidia_cublas-13.8.0.4-py3-none-manylinux_2_27_x86_64.whl'), file('nvidia_cublas-13.8.0.4-py3-none-win_amd64.whl')],
    '13.10.1.6': [file('nvidia_cublas-13.10.1.6-py3-none-manylinux1_x86_64.manylinux_2_5_x86_64.whl')],
    '13.11.0.1rc1': [file('nvidia_cublas-13.11.0.1rc1-py3-none-win_amd64.whl')],
  }

  it.each([
    ['linux', 'x64', '13.10.1.6'],
    ['win32', 'x64', '13.8.0.4'],
    ['linux', 'arm64', null],
    ['darwin', 'arm64', null],
  ])('takes the newest released wheel for %s on %s', (platform, arch, version) => {
    expect(pickWheel(releases, platform, arch)?.version ?? null).toBe(version)
  })
})
