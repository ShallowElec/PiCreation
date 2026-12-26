import { access, constants, readdir, readFile } from 'node:fs/promises'
import { release } from 'node:os'
import type { GpuDevice, PluginContext } from '@picreation/plugin-api'

export const VERSION = 'v0.1.5'
export const TELA_VERSION = 'v0.5.26'
export const AUDIO_VERSION = 'v0.9.9'
export type LocalEngine = 'multimodal' | 'tela' | 'audio-cpp'
export type Variant = 'cpu' | 'cuda' | 'metal' | 'rocm' | 'cu134' | 'cu128' | 'vulkan'
export interface Asset {
  name: string
  size: number
  sha256: string
}
export interface Build {
  variant: Variant
  note: string
  tip: string
  files: Asset[]
  runtime?: Asset
  recommended: boolean
  device: string
}
export interface Choices {
  builds: Build[]
  unsupported?: string
}

// Sizes and SHA-256 digests from github.com/KittenML/multimodal.cpp/releases/tag/v0.1.5, including each ROCm part.
const asset = (name: string, size: number, sha256: string): Asset => ({ name: `multimodal-${VERSION}-${name}`, size, sha256 })
const metal = asset('macos-arm64-metal.tar.gz', 132288402, 'f631b9823063841b8560c7876adced85f42ec610142215fa3188e5034f293013')
const arm = asset('linux-arm64-cpu.tar.gz', 106250427, '5068f61cd4297a39444284e2e0656c054de32d2022b8718d4d0fb9daab38c06c')
const cpu = asset('linux-x64-cpu.tar.gz', 124481562, '1f588abc48439dac0d431461da636e234ee904037832af1e7d2c6fdc20d444ae')
const cuda = asset('linux-x64-cuda.tar.gz', 1459734528, 'fa7ccac04751d0eb4e3a032df4a5e94b08031e1cd9c29d09705e01828d24dbd8')
const runtime = asset('linux-x64-cuda-runtime.tar.gz', 1920998486, 'f32efc13ab8eb2812b72553d5d46b797863bc271758235f21a52d6d6181a9083')
const winCuda = asset('windows-x64-cuda.zip', 290420506, '509aae8495b95c54347a05c72a99e2535307e08f8dd473ed8730f018cda0f3cd')
const winRuntime = asset('windows-x64-cuda-runtime.zip', 613753984, '7e9abb2d4ea7ed68dacc1c4620c1d485d629bda1e51c485626c0442c2bd3bf10')
const rocm = [
  asset('linux-x64-rocm.tar.gz.part001', 1992294400, '4a3bafe6c9c5af7f6364c5d5b7af647219ac0eb44b8738094898b0ae2a0c9f26'),
  asset('linux-x64-rocm.tar.gz.part002', 1320389904, 'c3d923c0a03dfc9a0edb74c9c69dafa90d6092404544d78042d76b30601318e4'),
]

// github.com/sfumato-ai/tela/releases/tag/v0.5.26. The unsuffixed archives are aliases for cu128.
const portable = (name: string, size: number, sha256: string): Asset => ({ name, size, sha256 })
const tela = {
  linux: {
    cu134: portable('tela-linux-x86_64-cu134.tar.gz', 504127529, '72379e49013b21d967f68a9345c20fce5f6837e4ef264fb8cfe7caaa52f07195'),
    cu128: portable('tela-linux-x86_64-cu128.tar.gz', 638372820, '45df100348c17cee1694fc9aae578643d15cd3c862dc28ba13f40101ecb194cb'),
  },
  win32: {
    cu134: portable('tela-windows-x86_64-cu134.zip', 485257715, '2c7bd3c4231fe8b67dcc29606f2ab6118b900084d6b5ede31d9263126f03fd8e'),
    cu128: portable('tela-windows-x86_64-cu128.zip', 610860259, 'f951161e9a1dea9ba27caf9b4a82908fda457a89844a6ff51af9736aeae5a25b'),
  },
}

// github.com/0xShug0/audio.cpp/releases/tag/v0.9.9. Portable builds select the CPU instruction set at runtime.
const audioAsset = (name: string, size: number, sha256: string) => portable(`audio-${AUDIO_VERSION}-bin-${name}`, size, sha256)
const audio = {
  linux: {
    cpu: audioAsset('ubuntu-x64-cpu-portable.tar.gz', 81688095, 'a5bd44b4b24f59fd2ad04f9ae9910c53ed6212cfda90ccdf045bad4fc2ad388f'),
    vulkan: audioAsset('ubuntu-x64-vulkan-portable.tar.gz', 95517504, '6c01ed5f6a6a6add1d15978ed91f4e229f0f10bbaa7f4a7eb1dd98f7ad8a4564'),
  },
  win32: {
    cpu: audioAsset('windows-x64-cpu-portable.zip', 42075187, 'ff5bd6f59d5ab11b765f0b1253df74da63b4edf153845d68064ddfa2decc410f'),
    vulkan: audioAsset('windows-x64-vulkan-portable.zip', 59411087, '99e8a05111441e504b9c3df7a4f8c4a3d79abc3fd2c4ea14e50d09e11718295f'),
  },
  darwin: {
    cpu: audioAsset('macos-x64-cpu.tar.gz', 49718387, '41bcd24b96cfc76e8e7fbe3622cbae846008826d15da76f737f89adffda185fc'),
    metal: audioAsset('macos-arm64-metal.tar.gz', 46786811, 'bf02f66333e74a22cf30423e9780e4a00f6de9c61ca3236073895c3ef4098e25'),
  },
}

interface Machine {
  platform: string
  arch: string
  darwin?: number
  glibc?: string
  cpuinfo?: string
  /** AMD targets in KFD order; undefined without access to /dev/kfd. */
  kfd?: number[]
  gpuProblem?: string
}

function atLeast(version: string | undefined, ...minimum: number[]): boolean {
  if (!version) return false
  const parts = version.split('.').map(Number)
  for (const [i, need] of minimum.entries()) {
    const have = parts[i] ?? 0
    if (have !== need) return have > need
  }
  return true
}

// The release's compiled targets, not every newer chip. Blackwell needs the 570 branch even with CUDA 12 minor compatibility.
const CUDA = ['7.5', '8.0', '8.6', '8.9', '9.0', '10.0', '12.0']
function runsCuda({ vendor, computeCapability: cap, driver }: GpuDevice, windows: boolean): boolean {
  if (vendor !== 'nvidia' || !cap) return false
  if (windows) return cap === '8.9' && atLeast(driver, 580, 88)
  return CUDA.includes(cap) && (Number(cap) >= 10 ? atLeast(driver, 570) : atLeast(driver, 525, 60, 13))
}

// gfx_target_version is major/minor/stepping. KFD includes APUs that the kernel's discrete-card list leaves out.
const ROCM = [9_04_02, 9_05_00, 10_03_00, 11_00_00, 11_00_01, 11_00_02, 11_05_00, 11_05_01, 12_00_00, 12_00_01]
function rocmIndex(targets: number[] | undefined, devices: GpuDevice[]): number {
  if (!targets) return -1
  if (targets.length) return targets.findIndex((t) => ROCM.includes(t))
  // Without sysfs target IDs only use known card families. Intel and NVIDIA do not count towards the HIP ordinal.
  const amd = devices.filter((d) => d.vendor === 'other' && /\b(AMD|Radeon|Instinct)\b/i.test(d.name))
  return amd.findIndex((d) => /\b(RX\s*(6800|6900|6950|7[6-9]00|90[67]0)|W(6800|7[6-9]00)|MI3(00|25|50|55)[AX]?)\b/i.test(d.name))
}

export function buildsFor({ platform, arch, darwin, glibc, cpuinfo, kfd, gpuProblem }: Machine, devices: GpuDevice[]): Choices {
  const builds: Build[] = []
  if (platform === 'darwin') {
    const apple = arch === 'arm64' || (arch === 'x64' && devices.some((d) => d.vendor === 'apple' && /^Apple M\d/.test(d.name)))
    if (!apple || !darwin || darwin < 24) return { builds, unsupported: '本机安装需要 Apple 芯片和 macOS 15 或更新版本' }
    return {
      builds: [{ variant: 'metal', note: 'Metal', tip: '使用 Apple 芯片的图形处理器', files: [metal], recommended: true, device: 'metal' }],
    }
  }
  const windows = platform === 'win32'
  const linux = platform === 'linux'
  if (!(linux && (arch === 'x64' || arch === 'arm64')) && !(windows && arch === 'x64'))
    return { builds, unsupported: '此系统或处理器没有可安装的 Multimodal.cpp 版本，请连接外部服务' }
  if (linux) {
    if (!atLeast(glibc, 2, 36)) return { builds, unsupported: '本机安装需要 glibc 2.36 或更新版本，请更新系统或连接外部服务' }
    const flags = /^\s*(?:flags|Features)\s*:(.*)$/m.exec(cpuinfo ?? '')?.[1]
    if (flags !== undefined) {
      if (arch === 'x64' && !/\bavx2\b/.test(flags)) return { builds, unsupported: '本机安装需要支持 AVX2 的处理器' }
      if (arch === 'arm64' && !/\basimd\b/.test(flags)) return { builds, unsupported: '本机安装需要支持 NEON 的处理器' }
    }
  }
  const accelerated = arch === 'x64' && (windows || atLeast(glibc, 2, 38))
  const card = accelerated && devices.find((d) => runsCuda(d, windows))
  if (card) {
    builds.push({
      variant: 'cuda',
      note: windows ? 'CUDA 13.0' : 'CUDA 12.8',
      tip: `${card.name}${windows ? '，仅支持图片' : ''}；缺少运行库时另下载约 ${windows ? '614 MB' : '1.9 GB'}`,
      files: [windows ? winCuda : cuda],
      runtime: windows ? winRuntime : runtime,
      recommended: true,
      device: `cuda:${card.index}`,
    })
  }
  // The Windows CPU archive contains no image or video runners.
  if (windows) {
    if (card) return { builds }
    return {
      builds,
      unsupported: gpuProblem ?? 'Windows 版仅支持图片，需要计算能力 8.9 的 NVIDIA 显卡（如 RTX 40 系列）和 580.88 或更新的驱动',
    }
  }
  const index = accelerated ? rocmIndex(kfd, devices) : -1
  if (index >= 0) {
    builds.push({
      variant: 'rocm',
      note: 'ROCm 7.2',
      tip: '用于 AMD 显卡，已包含运行库',
      files: rocm,
      recommended: !builds.length,
      device: `rocm:${index}`,
    })
  }
  const reason = gpuProblem ?? (arch === 'x64' && !accelerated ? '显卡版需要 glibc 2.38 或更新版本' : undefined)
  builds.push({
    variant: 'cpu',
    note: 'CPU',
    tip: reason ? `仅使用处理器，生成较慢；${reason}` : '仅使用处理器，生成较慢',
    files: [arch === 'arm64' ? arm : cpu],
    recommended: !builds.length,
    device: 'cpu',
  })
  return { builds }
}

// The portable build omits Turing and A100, even though a source build can target Turing.
const TELA_CUDA = ['8.6', '8.9', '12.0']
function telaPlatform({ platform, arch }: Machine): keyof typeof tela | undefined {
  if (arch === 'x64' && (platform === 'linux' || platform === 'win32')) return platform
}

export function telaBuildsFor(machine: Machine, devices: GpuDevice[]): Choices {
  const platform = telaPlatform(machine)
  if (!platform) return { builds: [], unsupported: 'Tela 本机安装仅支持 x64 版 Windows 和 Linux，请连接外部服务' }
  if (machine.gpuProblem) return { builds: [], unsupported: `${machine.gpuProblem}，也可连接外部 Tela 服务` }
  const card = devices.find((d) => d.vendor === 'nvidia' && TELA_CUDA.includes(d.computeCapability ?? '') && atLeast(d.driver, 570))
  if (!card)
    return {
      builds: [],
      unsupported: 'Tela 需要计算能力 8.6、8.9 或 12.0 的 NVIDIA 显卡和 570 或更新的驱动，请检查显卡、更新驱动或连接外部服务',
    }

  const { cu134, cu128 } = tela[platform]
  const device = `cuda:${card.index}`
  const tip = `${card.name}；Tela 采用 BUSL-1.1 许可，商用前请确认授权条件`
  const builds: Build[] = []
  if (atLeast(card.driver, 580)) builds.push({ variant: 'cu134', note: 'CUDA 13.4', files: [cu134], recommended: true, device, tip })
  // Keep a previously installed cu128 selectable after a driver upgrade.
  builds.push({ variant: 'cu128', note: 'CUDA 12.8', files: [cu128], recommended: !builds.length, device, tip })
  return { builds }
}

export function audioBuildsFor({ platform, arch, glibc }: Machine): Choices {
  const build = (variant: 'cpu' | 'metal' | 'vulkan', file: Asset, note: string, tip: string): Build => ({
    variant,
    device: variant,
    note,
    tip,
    files: [file],
    recommended: variant !== 'vulkan',
  })
  const processor = (file: Asset) => build('cpu', file, 'CPU', '仅使用处理器，无需独立显卡，生成较慢')
  if (platform === 'darwin') {
    if (arch === 'x64') return { builds: [processor(audio.darwin.cpu)] }
    if (arch === 'arm64') return { builds: [build('metal', audio.darwin.metal, 'Metal', '使用 Apple 芯片的图形处理器')] }
  }
  if (arch !== 'x64' || (platform !== 'linux' && platform !== 'win32'))
    return { builds: [], unsupported: 'audio.cpp 仅支持 x64 版 Windows、Linux 和搭载 Intel 或 Apple 芯片的 Mac' }
  if (platform === 'linux' && !atLeast(glibc, 2, 38)) return { builds: [], unsupported: 'audio.cpp 需要 glibc 2.38 或更新版本，请更新系统' }
  const { cpu, vulkan } = audio[platform]
  return {
    builds: [processor(cpu), build('vulkan', vulkan, 'Vulkan', '使用支持 Vulkan 的显卡，无需 CUDA；如遇兼容问题请改用 CPU 版')],
  }
}

export function audioChoices(): Choices {
  const { platform, arch } = process
  if (platform === 'darwin' && !atLeast(release(), 22, 4))
    return { builds: [], unsupported: 'audio.cpp 需要 macOS 13.3 或更新版本，请更新系统' }
  return audioBuildsFor({ platform, arch, glibc: platform === 'linux' ? glibcVersion() : undefined })
}

function glibcVersion(): string | undefined {
  // A diagnostic report would otherwise do reverse DNS lookups. Don't change the host's report settings after this call.
  const report = process.report as typeof process.report & { excludeNetwork: boolean }
  const { excludeNetwork } = report
  try {
    report.excludeNetwork = true
    return (report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime
  } finally {
    report.excludeNetwork = excludeNetwork
  }
}

async function targets(): Promise<number[] | undefined> {
  const usable = await access('/dev/kfd', constants.R_OK | constants.W_OK).then(
    () => true,
    () => false,
  )
  if (!usable) return
  const root = '/sys/class/kfd/kfd/topology/nodes'
  try {
    const nodes = (await readdir(root)).sort((a, b) => Number(a) - Number(b))
    const ids = await Promise.all(
      nodes.map(async (node) => {
        const properties = await readFile(`${root}/${node}/properties`, 'utf8')
        return Number(/^gfx_target_version\s+(\d+)/m.exec(properties)?.[1])
      }),
    )
    return ids.filter((t) => t > 0)
  } catch {
    return [] // Some containers expose /dev/kfd but not its topology. Use the kernel's card names.
  }
}

async function cards(gpu: Pick<PluginContext['gpu'], 'devices'>, machine: Machine) {
  return gpu.devices().catch((error: Error) => {
    machine.gpuProblem = error.message
    return []
  })
}

export async function telaChoices(gpu: Pick<PluginContext['gpu'], 'devices'>): Promise<Choices> {
  const { platform, arch } = process
  const machine: Machine = { platform, arch }
  return telaBuildsFor(machine, telaPlatform(machine) ? await cards(gpu, machine) : [])
}

export async function choices(gpu: Pick<PluginContext['gpu'], 'devices'>): Promise<Choices> {
  const { platform, arch } = process
  const machine: Machine = { platform, arch }
  if (platform === 'darwin') machine.darwin = parseInt(release())
  if (platform === 'linux') {
    machine.glibc = glibcVersion()
    machine.cpuinfo = await readFile('/proc/cpuinfo', 'utf8').catch(() => undefined)
    if (arch !== 'x64' || !atLeast(machine.glibc, 2, 38)) return buildsFor(machine, [])
    machine.kfd = await targets()
  } else if (arch !== 'x64' || (platform !== 'win32' && platform !== 'darwin')) return buildsFor(machine, [])
  return buildsFor(machine, await cards(gpu, machine))
}
