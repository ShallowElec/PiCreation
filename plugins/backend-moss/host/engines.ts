/**
 * MOSS engine builds: the releases of mossimage-cpp/mossimage.cpp on GitHub, which build fits this machine's GPU, and
 * installing one. Only the CUDA builds carry moss-server (the Vulkan and HIP builds are one-shot command-line tools),
 * so only those are offered. Build facts (from the engine's CMake presets and probe.cpp):
 * - the standard build runs on compute capability 8.x and 12.x and newer, not 9.x–11.x;
 * - `-sm75` (Windows, CUDA 13) adds Turing; `-sm70` (Linux, CUDA 12) adds Volta and Turing;
 * - CUDA 12 needs driver ≥ 525.60.13 on Linux, ≥ 527.41 on Windows; CUDA 13 ≥ 580.65.06 and ≥ 580.88;
 * - `-system-cuda` builds load cuBLASLt from the computer instead of shipping it (the rest of CUDA is linked in).
 */
import { execFile } from 'node:child_process'
import { access, chmod, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { PluginServices } from '@picreation/plugin-api'

const run = promisify(execFile)
const RELEASES = 'https://api.github.com/repos/mossimage-cpp/mossimage.cpp/releases/latest'

export type Os = 'linux' | 'windows'
interface Asset {
  name: string
  url: string
  size: number
  sha256?: string
}
export interface Release {
  tag: string
  assets: Asset[]
}

/** The build an asset holds, e.g. `cu13`, `cu13-sm75-system-cuda`; null for assets that are not a moss-server build for `os`. */
export function variantOf(name: string, os: Os): string | null {
  const match = /^mossinfer-[\d.]+-(linux|windows)-(cu12|cu13)-x86_64(-sm75|-sm70)?(-system-cuda)?\.(zip|tar\.gz)$/.exec(name)
  if (!match || match[1] !== os || match[5] !== (os === 'windows' ? 'zip' : 'tar.gz')) return null
  return `${match[2]}${match[3] ?? ''}${match[4] ?? ''}`
}

/** `cu13-sm75-system-cuda` in words. */
export function variantName(variant: string): string {
  const arch = variant.includes('-sm75') ? '，支持 RTX 20 / GTX 16' : variant.includes('-sm70') ? '，支持 Volta / Turing' : ''
  const runtime = variant.endsWith('-system-cuda') ? '使用本机 CUDA' : '内置 CUDA 运行库'
  return `CUDA ${variant.slice(2, 4)}${arch}，${runtime}`
}

/** Whether tag `a` is a newer version than `b` (`v2.3.0` > `v2.2.1`). */
export function newer(a: string, b: string): boolean {
  const parts = (tag: string) => tag.replace(/^v/i, '').split(/[.-]/).map(Number)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0)
    if (d) return d > 0
  }
  return false
}

/** What decides the build: the first NVIDIA GPU. */
export interface Machine {
  os: Os
  gpu?: { name: string; major: number; minor: number; driver: string }
}

const DRIVER_MINIMUM = { cu12: { linux: [525, 60, 13], windows: [527, 41] }, cu13: { linux: [580, 65, 6], windows: [580, 88] } }

function driverRuns(flavour: 'cu12' | 'cu13', os: Os, driver: string): boolean {
  const have = driver.split('.').map(Number)
  const need = DRIVER_MINIMUM[flavour][os]
  for (let i = 0; i < need.length; i++) if ((have[i] ?? 0) !== need[i]) return (have[i] ?? 0) > need[i]!
  return true
}

/**
 * The build to suggest for this machine, or null when there is no GPU that a moss-server build runs on. It is always a
 * `-system-cuda` build: the app finds cuBLASLt on the machine or downloads it once, so every engine version after the
 * first is a small download instead of carrying its own copy.
 */
export function recommend(machine: Machine): string | null {
  const { gpu, os } = machine
  if (!gpu) return null
  const cu13 = driverRuns('cu13', os, gpu.driver)
  const cu12 = driverRuns('cu12', os, gpu.driver)
  let base: string | null = null
  if (gpu.major === 8 || gpu.major >= 12) base = cu13 ? 'cu13' : cu12 ? 'cu12' : null
  else if (gpu.major === 7 && gpu.minor >= 5 && os === 'windows') base = cu13 ? 'cu13-sm75' : null
  else if (gpu.major === 7 && os === 'linux') base = cu12 ? 'cu12-sm70' : null
  return base && `${base}-system-cuda`
}

/** Looks for an NVIDIA GPU with nvidia-smi; without one (or without the tool) there is no GPU to name. */
export async function probeMachine(): Promise<Machine> {
  const os: Os = process.platform === 'win32' ? 'windows' : 'linux'
  const smi = await run('nvidia-smi', ['--query-gpu=name,compute_cap,driver_version', '--format=csv,noheader'], { timeout: 6000 }).catch(
    () => null,
  )
  const [name, cap, driver] =
    smi?.stdout
      .split(/\r?\n/)[0]
      ?.split(',')
      .map((s) => s.trim()) ?? []
  const [major, minor] = (cap ?? '').split('.').map(Number)
  return name && driver && Number.isInteger(major) && Number.isInteger(minor)
    ? { os, gpu: { name, major: major!, minor: minor!, driver } }
    : { os }
}

/** The latest release, with each asset's SHA-256 from GitHub's digest or else the release's SHA256SUMS. */
export async function latestRelease(signal: AbortSignal): Promise<Release> {
  const response = await fetch(RELEASES, { headers: { accept: 'application/vnd.github+json' }, signal })
  if (!response.ok) throw new Error(`GitHub 返回 HTTP ${response.status}`)
  const body = (await response.json()) as {
    tag_name: string
    assets: { name: string; browser_download_url: string; size: number; digest?: string | null }[]
  }
  const assets: Asset[] = body.assets.map((a) => {
    const sha256 = /^sha256:([a-f0-9]{64})$/.exec(a.digest ?? '')?.[1]
    return { name: a.name, url: a.browser_download_url, size: a.size, ...(sha256 ? { sha256 } : {}) }
  })
  const sums = assets.find((a) => a.name === 'SHA256SUMS')
  if (sums && assets.some((a) => !a.sha256)) {
    const text = await (await fetch(sums.url, { signal })).text()
    for (const line of text.split(/\r?\n/)) {
      const [hash, name] = line.trim().split(/\s+\*?/)
      const asset = assets.find((a) => a.name === name)
      if (asset && hash && /^[a-f0-9]{64}$/.test(hash)) asset.sha256 = hash
    }
  }
  return { tag: body.tag_name, assets }
}

export const serverIn = (dir: string) => join(dir, 'bin', process.platform === 'win32' ? 'moss-server.exe' : 'moss-server')

/**
 * Unpacks a downloaded build into `<engines>/<name>`: extracted by the app into a staging folder, moved into place,
 * and its moss-server tried with `test`; a build that fails the test is removed again. The test runs after the move
 * because Windows cannot move a folder whose program is still exiting.
 */
export async function install(
  archive: string,
  engines: string,
  name: string,
  test: (server: string) => Promise<void>,
  unpack: PluginServices['archive'],
): Promise<void> {
  const staging = join(engines, '.staging', name)
  const target = join(engines, name)
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  try {
    await unpack.extract(archive, staging)
    const entries = await readdir(staging, { withFileTypes: true })
    const top = entries.length === 1 && entries[0]!.isDirectory() ? join(staging, entries[0]!.name) : staging
    await access(serverIn(top)).catch(() => {
      throw new Error('引擎包中缺少 bin/moss-server')
    })
    await rm(target, { recursive: true, force: true })
    await rename(top, target)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
  try {
    if (process.platform !== 'win32') await chmod(serverIn(target), 0o755)
    await test(serverIn(target))
  } catch (error) {
    await rm(target, { recursive: true, force: true })
    throw error
  }
}
