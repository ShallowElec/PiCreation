import { lstatSync, statSync } from 'node:fs'
import { chmod, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { EngineInstall, PluginContext } from '@picreation/plugin-api'
import { probe, run } from './run.ts'

const repo = 'AIGCPP/Pi3D.cpp'
export const variants = ['cu13', 'cu12'] as const
export type Variant = (typeof variants)[number]
export const tagPattern = /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/
export const compare = new Intl.Collator('en', { numeric: true }).compare
export const archiveName = (tag: string, variant: Variant) => `pi3d-${tag.slice(1)}-linux-${variant}-x86_64.tar.gz`
export const releaseUrl = (tag: string, name: string) => `https://github.com/${repo}/releases/download/${tag}/${name}`

export interface Support {
  compatible: readonly Variant[]
  unsupported?: string
}

/** The CLI probes the default CUDA device. The release ships sm_75, 80, 89, 90 and 120, not sm_70 or sm_100. */
export async function support(host: PluginContext): Promise<Support> {
  const none = (unsupported: string) => ({ compatible: [], unsupported })
  if (process.platform !== 'linux' || process.arch !== 'x64') return none('Pi3D 需要 Linux x86_64 系统')
  const devices = await host.gpu.devices().catch(() => undefined)
  if (!devices) return none('无法检测显卡，请检查 NVIDIA 驱动后重试')
  const gpu = devices.find((d) => d.vendor === 'nvidia')
  if (!gpu) return none('Pi3D 需要 NVIDIA 显卡')
  const { computeCapability: cc, driver } = gpu
  if (!cc || !/^(?:7\.5|[89]\.\d|12\.\d)$/.test(cc)) return none('Pi3D 需要计算能力为 7.5、8.x、9.x 或 12.x 的 NVIDIA 显卡')
  // Blackwell needs the 570 driver branch even with CUDA 12 minor-version compatibility.
  const minimum = cc.startsWith('12.') ? '570' : '525.60.13'
  if (!driver || !/^\d+\.\d+(?:\.\d+)?$/.test(driver) || compare(driver, minimum) < 0)
    return none(`请将 NVIDIA 驱动更新至 ${minimum} 或更高版本`)
  return { compatible: compare(driver, '580.65.06') >= 0 ? variants : ['cu12'] }
}

export interface Release {
  tag: string
  refreshed: string
  files: { variant: Variant; size: number; sha256: string }[]
}

export class ReleaseError extends Error {}
const invalid = 'Pi3D 发布信息不完整，请重新获取引擎版本'
const checksum = 'Pi3D 引擎包校验值缺失或不一致，请重新获取引擎版本'

/** The cache stores no URLs or paths: only the same validated inputs as a fresh release. */
export function checked(release: Release): Release {
  const { tag, files, refreshed } = release
  if (typeof tag !== 'string' || !tagPattern.test(tag) || !Array.isArray(files) || !files.length) throw new ReleaseError(invalid)
  if (typeof refreshed !== 'string' || new Date(refreshed).toISOString() !== refreshed) throw new ReleaseError(invalid)
  for (const file of files) {
    if (!variants.includes(file.variant) || !Number.isSafeInteger(file.size) || file.size <= 0) throw new ReleaseError(invalid)
    if (typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)) throw new ReleaseError(checksum)
  }
  return release
}

interface Asset {
  name: string
  size: number
  browser_download_url: string
  digest?: string | null
}

/** Only the origin can vouch for an archive. A mirror may serve the bytes later through the verified download queue. */
export async function latest(host: PluginContext, signal: AbortSignal): Promise<Release> {
  const response = await host.net.fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { accept: 'application/vnd.github+json' },
    signal,
  })
  if (response.status !== 200) throw new ReleaseError(`无法获取 Pi3D 引擎版本（状态码 ${response.status}），请稍后重试`)
  const {
    tag_name: tag,
    assets,
    draft,
    prerelease,
  } = response.json<{
    tag_name: string
    assets: Asset[]
    draft?: boolean
    prerelease?: boolean
  }>()
  if (draft || prerelease || typeof tag !== 'string' || !tagPattern.test(tag) || !Array.isArray(assets)) throw new ReleaseError(invalid)
  const find = (name: string) => {
    const [asset, duplicate] = assets.filter((a) => a?.name === name)
    if (duplicate || (asset && asset.browser_download_url !== releaseUrl(tag, name))) throw new ReleaseError(invalid)
    return asset
  }
  const sums = find('SHA256SUMS')
  let rows: string[][] | undefined
  if (sums) {
    const answer = await host.net.fetch(sums.browser_download_url, { signal })
    if (answer.status !== 200) throw new ReleaseError(checksum)
    rows = answer
      .text()
      .split(/\r?\n/)
      .map((line) => line.trim().split(/\s+\*?/))
  }
  const files: Release['files'] = []
  for (const variant of variants) {
    const asset = find(archiveName(tag, variant))
    if (!asset) continue
    const matches = rows?.filter((row) => row.length === 2 && row[1] === asset.name)
    const sha256 = matches ? matches[0]?.[0] : /^sha256:([a-f0-9]{64})$/.exec(asset.digest ?? '')?.[1]
    if (!sha256 || (matches && matches.length !== 1) || (asset.digest != null && asset.digest !== `sha256:${sha256}`))
      throw new ReleaseError(checksum)
    files.push({ variant, size: asset.size, sha256 })
  }
  return checked({ tag, files, refreshed: new Date().toISOString() })
}

export const server = (dir: string) => join(dir, 'bin', 'pi3d-server')
const cli = (dir: string) => join(dir, 'bin', 'pi3d')

export function programs(dir: string) {
  return (
    lstatSync(join(dir, 'bin'), { throwIfNoEntry: false })?.isDirectory() &&
    lstatSync(cli(dir), { throwIfNoEntry: false })?.isFile() &&
    lstatSync(server(dir), { throwIfNoEntry: false })?.isFile()
  )
}

/** Neither startup check may disturb the current sidecar or run out of a published directory. */
export async function prepare(host: PluginContext, { stage, signal }: EngineInstall, tag: string, variant: Variant): Promise<string> {
  const [top, extra] = await readdir(stage, { withFileTypes: true })
  if (extra || !top?.isDirectory() || `${top.name}.tar.gz` !== archiveName(tag, variant))
    throw new Error('Pi3D 引擎包目录不匹配，请重新下载')
  const dir = join(stage, top.name)
  if (!programs(dir)) throw new Error('Pi3D 引擎包中缺少 pi3d 或 pi3d-server，请重新下载')
  const lib = join(dir, 'lib', 'libpi3d.so.1')
  const shared = [lib, ...['cublas', 'cublasLt', 'cudart'].map((name) => join(dir, 'lib', `lib${name}.so.${variant.slice(2)}`))]
  if (!shared.every((path) => statSync(path, { throwIfNoEntry: false })?.isFile()))
    throw new Error('Pi3D 引擎包中缺少共享库或 CUDA 运行库，请重新下载')
  try {
    await chmod(cli(dir), 0o755)
    await chmod(server(dir), 0o755)
    await chmod(lib, 0o644)
  } catch {
    throw new Error('无法设置 Pi3D 程序和共享库的权限，请检查安装目录后重试')
  }
  await probe(host, cli(dir), signal)
  const version = await run(host, server(dir), ['--version'], signal)
  if (version.trim() !== `pi3d-server ${tag.slice(1)} (protocol 2, ABI 1)`) throw new Error('Pi3D 服务版本或协议不匹配，请重新下载引擎')
  return dir
}
