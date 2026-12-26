import type { GpuDevice } from '@picreation/plugin-api'
import { expect, it } from 'vitest'
import { AUDIO_VERSION, audioBuildsFor, buildsFor, telaBuildsFor, VERSION } from './release.ts'

const windows = { platform: 'win32', arch: 'x64' }
const linux = { platform: 'linux', arch: 'x64', glibc: '2.38', cpuinfo: 'flags\t: avx avx2 fma\n' }
const mac = { platform: 'darwin', arch: 'arm64', darwin: 24 }
const ada: GpuDevice = {
  vendor: 'nvidia',
  index: 0,
  name: 'NVIDIA GeForce RTX 4090',
  computeCapability: '8.9',
  driver: '580.88',
  totalBytes: 24e9,
}
const radeon: GpuDevice = { vendor: 'other', index: 1, name: 'AMD Radeon RX 7900 XTX', totalBytes: 24e9 }

it.each([
  { host: linux, os: 'ubuntu', ext: 'tar.gz' },
  { host: windows, os: 'windows', ext: 'zip' },
])('offers portable audio.cpp without requiring CUDA on $os', ({ host, os, ext }) => {
  const { builds } = audioBuildsFor(host)
  expect(builds).toMatchObject([
    { device: 'cpu', recommended: true, files: [{ name: `audio-${AUDIO_VERSION}-bin-${os}-x64-cpu-portable.${ext}` }] },
    { device: 'vulkan', recommended: false, files: [{ name: `audio-${AUDIO_VERSION}-bin-${os}-x64-vulkan-portable.${ext}` }] },
  ])
  expect(builds.every((b) => !b.runtime)).toBe(true)
})

it.each([
  { arch: 'arm64', device: 'metal' },
  { arch: 'x64', device: 'cpu' },
])('selects the native audio.cpp build for $arch Macs', ({ arch, device }) => {
  expect(audioBuildsFor({ ...mac, arch }).builds).toMatchObject([
    { device, recommended: true, files: [{ name: `audio-${AUDIO_VERSION}-bin-macos-${arch}-${device}.tar.gz` }] },
  ])
})

it.each([
  { ...linux, glibc: '2.37' },
  { ...linux, arch: 'arm64' },
  { ...windows, arch: 'arm64' },
])('does not offer an incompatible audio.cpp binary on %o', (host) => {
  expect(audioBuildsFor(host)).toMatchObject({ builds: [], unsupported: expect.stringContaining('audio.cpp') })
})

it.each([
  { host: linux, capability: '8.6', archive: 'tela-linux-x86_64-cu134.tar.gz', size: 504127529 },
  { host: windows, capability: '12.0', archive: 'tela-windows-x86_64-cu134.zip', size: 485257715 },
])('recommends Tela CUDA 13.4 on $host.platform at R580 and keeps CUDA 12.8 available', ({ host, capability, archive, size }) => {
  const { builds } = telaBuildsFor(host, [
    { ...ada, computeCapability: '7.5' },
    { ...ada, computeCapability: capability, driver: '580.0', index: 2 },
  ])
  expect(builds).toMatchObject([
    {
      variant: 'cu134',
      device: 'cuda:2',
      recommended: true,
      files: [{ name: archive, size, sha256: expect.stringMatching(/^[\da-f]{64}$/) }],
      tip: expect.stringContaining('BUSL-1.1'),
    },
    { variant: 'cu128', device: 'cuda:2', recommended: false },
  ])
})

it.each([
  { host: linux, driver: '570.0', archive: 'tela-linux-x86_64-cu128.tar.gz' },
  { host: windows, driver: '579.99', archive: 'tela-windows-x86_64-cu128.zip' },
])('offers only the CUDA 12.8 Tela build on driver $driver', ({ host, driver, archive }) => {
  expect(telaBuildsFor(host, [{ ...ada, driver }]).builds).toMatchObject([
    { variant: 'cu128', device: 'cuda:0', recommended: true, files: [{ name: archive }] },
  ])
})

it.each([
  { host: mac, devices: [ada] },
  { host: { ...linux, arch: 'arm64' }, devices: [ada] },
  { host: windows, devices: [] },
  { host: linux, devices: [radeon] },
  { host: linux, devices: [{ ...ada, driver: '569.99' }] },
  { host: windows, devices: [{ ...ada, driver: undefined }] },
  { host: windows, devices: [{ ...ada, computeCapability: '7.5' }] },
  { host: linux, devices: [{ ...ada, computeCapability: '8.0' }] },
  { host: linux, devices: [{ ...ada, computeCapability: '12.1' }] },
  { host: windows, devices: [{ ...ada, computeCapability: undefined }] },
])('offers an external Tela service instead of an incompatible archive on $host with $devices', ({ host, devices }) => {
  expect(telaBuildsFor(host, devices)).toMatchObject({ builds: [], unsupported: expect.stringContaining('外部服务') })
})

it('chooses the eligible Windows adapter by its actual index and keeps the optional CUDA runtime out of the initial download', () => {
  const { builds } = buildsFor(windows, [
    { ...ada, computeCapability: '8.6' },
    { ...ada, index: 1 },
  ])
  expect(builds).toMatchObject([
    {
      device: 'cuda:1',
      recommended: true,
      files: [{ name: `multimodal-${VERSION}-windows-x64-cuda.zip` }],
      runtime: { name: `multimodal-${VERSION}-windows-x64-cuda-runtime.zip` },
    },
  ])
})

it.each([
  { why: 'no GPU', devices: [] },
  { why: 'an AMD GPU', devices: [radeon] },
  { why: 'a newer but untargeted chip', devices: [{ ...ada, computeCapability: '12.0' }] },
  { why: 'a driver without CUDA 13 support', devices: [{ ...ada, driver: '580.87' }] },
  { why: 'an unknown compute capability', devices: [{ ...ada, computeCapability: undefined }] },
])('does not substitute the Windows speech-only CPU build with $why', ({ devices }) => {
  expect(buildsFor(windows, devices)).toMatchObject({ builds: [], unsupported: expect.stringContaining('8.9') })
})

it('keeps CPU available beside Linux CUDA and downloads only the matching Linux archives', () => {
  const { builds } = buildsFor(linux, [{ ...ada, computeCapability: '7.5', driver: '525.60.13' }])
  expect(builds).toMatchObject([
    {
      device: 'cuda:0',
      recommended: true,
      files: [{ name: `multimodal-${VERSION}-linux-x64-cuda.tar.gz` }],
      runtime: { name: `multimodal-${VERSION}-linux-x64-cuda-runtime.tar.gz` },
    },
    { device: 'cpu', recommended: false },
  ])
})

it.each([
  { why: 'no GPU', host: linux, devices: [] },
  { why: 'glibc below the GPU floor', host: { ...linux, glibc: '2.36' }, devices: [ada] },
  { why: 'an old NVIDIA driver', host: linux, devices: [{ ...ada, driver: '525.60.12' }] },
  { why: 'an unsupported CUDA target', host: linux, devices: [{ ...ada, computeCapability: '7.0' }] },
  { why: 'no access to /dev/kfd', host: linux, devices: [radeon] },
  { why: 'an unsupported KFD target', host: { ...linux, kfd: [10_03_01] }, devices: [radeon] },
  { why: 'an Intel card', host: { ...linux, kfd: [] }, devices: [{ ...radeon, name: 'Intel Arc B580' }] },
])('offers only the Linux CPU archive with $why', ({ host, devices }) => {
  expect(buildsFor(host, devices).builds).toMatchObject([{ device: 'cpu', recommended: true }])
})

it('numbers ROCm cards independently of NVIDIA and downloads both parts in assembly order', () => {
  const { builds } = buildsFor({ ...linux, kfd: [] }, [ada, radeon])
  expect(builds).toMatchObject([
    { device: 'cuda:0', recommended: true },
    {
      device: 'rocm:0',
      recommended: false,
      files: [{ name: expect.stringMatching(/\.gz\.part001$/) }, { name: expect.stringMatching(/\.gz\.part002$/) }],
    },
    { device: 'cpu', recommended: false },
  ])
})

it('can select a supported AMD APU known only to KFD, skipping an unsupported target', () => {
  expect(buildsFor({ ...linux, kfd: [10_03_01, 11_05_01] }, []).builds[0]).toMatchObject({ device: 'rocm:1', recommended: true })
})

it('uses the ARM64 CPU archive on Linux even with an NVIDIA GPU', () => {
  const { builds } = buildsFor({ ...linux, arch: 'arm64', cpuinfo: 'Features : fp asimd aes' }, [ada])
  expect(builds).toMatchObject([{ device: 'cpu', files: [{ name: `multimodal-${VERSION}-linux-arm64-cpu.tar.gz` }] }])
})

it('offers the same Metal package natively and to an x64 app running on Apple silicon', () => {
  const m3: GpuDevice = { vendor: 'apple', name: 'Apple M3 Max', index: 0, totalBytes: 48e9 }
  for (const arch of ['arm64', 'x64']) {
    expect(buildsFor({ ...mac, arch }, [m3]).builds).toMatchObject([{ device: 'metal', recommended: true }])
  }
})

it.each([
  { host: { ...linux, glibc: '2.35' }, reason: 'glibc' },
  { host: { ...linux, glibc: undefined }, reason: 'glibc' },
  { host: { ...linux, cpuinfo: 'flags : sse avx fma' }, reason: 'AVX2' },
  { host: { ...mac, darwin: 23 }, reason: 'macOS 15' },
  { host: { ...mac, arch: 'x64' }, reason: 'Apple' },
  { host: { ...windows, arch: 'arm64' }, reason: '外部服务' },
])('explains why $host has no usable desktop archive', ({ host, reason }) => {
  expect(buildsFor(host, [ada])).toMatchObject({ builds: [], unsupported: expect.stringContaining(reason) })
})
