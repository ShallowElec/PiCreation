/**
 * Which CUDA a machine's NVIDIA driver runs, and which PyTorch build a Python environment gets: one table for the
 * app's CUDA libraries (`runtimes.ts`) and for every runtime that installs PyTorch.
 */
import type { GpuDevice } from '@picreation/plugin-api'
import { newer } from '../runtimes'

/**
 * The oldest driver each CUDA release runs on: 12 and 13 are the CUDA release notes' minor version compatibility
 * floors; 12.8 is the 570 branch, the first with Blackwell, which is what a cu128 build is picked for over cu126.
 */
const MIN_DRIVER = {
  '12': { linux: '525.60.13', win32: '528.33' },
  '12.8': { linux: '570', win32: '570' },
  '13': { linux: '580.65.06', win32: '580.88' },
} as const
type Cuda = keyof typeof MIN_DRIVER

const minDriver = (cuda: Cuda, platform: string) => MIN_DRIVER[cuda][platform === 'win32' ? 'win32' : 'linux']

/** Why CUDA `cuda` cannot run with `driver` (null without an NVIDIA driver), or null when it can. */
export function driverProblem(driver: string | null, cuda: Cuda, platform: string): string | null {
  if (!driver) return '没有找到 NVIDIA 显卡驱动；CUDA 只能用在 NVIDIA 显卡上'
  const needs = minDriver(cuda, platform)
  return newer(needs, driver) ? `显卡驱动 ${driver} 太旧，CUDA ${cuda} 需要 ${needs} 或更新` : null
}

/**
 * PyTorch's CUDA builds, newest first, with the compute capabilities each is built for (PyTorch's CUDA support matrix:
 * 13.0 and, from 2.11, 12.8 start at Turing; 12.6 keeps Maxwell to Volta and ends at Hopper).
 */
const BUILDS: { extra: string; cuda: Cuda; from: number; to?: number }[] = [
  { extra: 'cu130', cuda: '13', from: 7.5 },
  { extra: 'cu128', cuda: '12.8', from: 7.5 },
  { extra: 'cu126', cuda: '12', from: 5.0, to: 9.0 },
]

/**
 * The newest of the `offered` extras that this machine runs, `null` for the platform's default build (macOS, where
 * PyTorch uses Metal), or why none runs. Without an NVIDIA GPU only `cpu` runs; with one whose driver is too old the
 * answer is to update the driver, not to fall back to the CPU.
 */
export function torchBuild(
  device: GpuDevice | undefined,
  platform: NodeJS.Platform,
  offered: string[],
): { extra: string | null } | { problem: string } {
  if (platform === 'darwin') return { extra: null }
  if (device?.vendor !== 'nvidia' || !device.driver) {
    return offered.includes('cpu') ? { extra: 'cpu' } : { problem: '没有找到 NVIDIA 显卡：这个运行环境需要 NVIDIA 显卡和驱动' }
  }
  const { driver, computeCapability } = device
  // A driver too old to report the capability is too old for every build, which the driver check below says.
  const capability = computeCapability === undefined ? undefined : Number(computeCapability)
  const built = BUILDS.filter(
    (b) => offered.includes(b.extra) && (capability === undefined || (capability >= b.from && capability <= (b.to ?? Infinity))),
  )
  const runs = built.find((b) => !newer(minDriver(b.cuda, platform), driver))
  if (runs) return { extra: runs.extra }
  const oldest = built.at(-1)
  if (!oldest) return { problem: `${device.name}（计算能力 ${computeCapability}）没有可用的 PyTorch 版本` }
  return { problem: `显卡驱动 ${driver} 太旧，这块显卡需要 ${minDriver(oldest.cuda, platform)} 或更新的驱动` }
}
