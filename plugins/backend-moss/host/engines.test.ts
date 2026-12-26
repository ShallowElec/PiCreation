import type { GpuDevice, PluginServices } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { latestRelease, machineOf, newer, recommend, variantOf, type Machine } from './engines.ts'

it('takes the release digest first and fills only missing hashes from SHA256SUMS', async () => {
  const first = 'mossinfer-2.3.0-linux-cu12-x86_64.tar.gz'
  const second = 'mossinfer-2.3.0-linux-cu13-x86_64.tar.gz'
  const digest = 'a'.repeat(64)
  const fallback = 'b'.repeat(64)
  const net = {
    fetch: async (url: string) =>
      url.endsWith('/SHA256SUMS')
        ? { status: 200, text: () => `${fallback}  ${first}\r\n${fallback} *${second}\r\n` }
        : {
            status: 200,
            json: () => ({
              tag_name: 'v2.3.0',
              assets: [first, second, 'SHA256SUMS'].map((name) => ({
                name,
                browser_download_url: `https://example.org/${name}`,
                size: 64,
                digest: name === first ? `sha256:${digest}` : null,
              })),
            }),
          },
  } as unknown as PluginServices['net']
  const release = await latestRelease(net)
  expect(release.tag).toBe('v2.3.0')
  expect(release.assets.find((a) => a.name === first)?.sha256).toBe(digest)
  expect(release.assets.find((a) => a.name === second)?.sha256).toBe(fallback)
})

describe('variantOf', () => {
  it.each([
    ['mossinfer-2.3.0-linux-cu13-x86_64.tar.gz', 'linux', 'cu13'],
    ['mossinfer-2.3.0-linux-cu12-x86_64-sm70-system-cuda.tar.gz', 'linux', 'cu12-sm70-system-cuda'],
    ['mossinfer-2.3.0-windows-cu13-x86_64-sm75.zip', 'windows', 'cu13-sm75'],
    ['mossinfer-2.3.0-linux-cu13-x86_64.zip', 'linux', null],
    ['mossinfer-2.3.0-linux-cu13-x86_64.tar.gz', 'windows', null],
    ['mossinfer-2.3.0-linux-vulkan-x86_64.tar.gz', 'linux', null],
    ['SHA256SUMS', 'linux', null],
  ] as const)('reads %s on %s as %s', (name, os, variant) => {
    expect(variantOf(name, os)).toBe(variant)
  })
})

const gpu = (major: number, minor: number, driver: string) => ({ name: 'GPU', major, minor, driver })

describe('recommend', () => {
  it.each<[string, Machine, string | null]>([
    ['an RTX 40 with a new driver', { os: 'linux', gpu: gpu(8, 9, '580.95.05') }, 'cu13-system-cuda'],
    ['an RTX 40 with a CUDA 12 driver', { os: 'windows', gpu: gpu(8, 9, '560.94') }, 'cu12-system-cuda'],
    ['an RTX 20 on Windows', { os: 'windows', gpu: gpu(7, 5, '581.15') }, 'cu13-sm75-system-cuda'],
    ['an RTX 20 on Linux', { os: 'linux', gpu: gpu(7, 5, '550.54.14') }, 'cu12-sm70-system-cuda'],
    ['a V100 on Windows', { os: 'windows', gpu: gpu(7, 0, '581.15') }, null],
    ['an H100', { os: 'linux', gpu: gpu(9, 0, '580.95.05') }, null],
    ['a driver too old for any build', { os: 'linux', gpu: gpu(8, 6, '470.82.01') }, null],
    ['no NVIDIA GPU', { os: 'linux' }, null],
  ])('suggests the right build for %s', (_, machine, variant) => {
    expect(recommend(machine)).toBe(variant)
  })
})

describe('machineOf', () => {
  const device = (fields: Partial<GpuDevice>): GpuDevice => ({
    index: 0,
    name: 'GPU',
    vendor: 'nvidia',
    totalBytes: 8 * 2 ** 30,
    ...fields,
  })
  it.each<[string, GpuDevice[], Machine]>([
    [
      'the first NVIDIA GPU',
      [device({ vendor: 'apple' }), device({ name: 'RTX 4090', driver: '580.95.05', computeCapability: '8.9' })],
      { os: 'linux', gpu: { name: 'RTX 4090', major: 8, minor: 9, driver: '580.95.05' } },
    ],
    ['no GPU for a driver too old to name its compute capability', [device({ driver: '470.82.01' })], { os: 'linux' }],
    ['no GPU without one', [], { os: 'linux' }],
  ])('reads %s', (_, devices, machine) => {
    expect(machineOf('linux', devices)).toEqual(machine)
  })
})

describe('newer', () => {
  it.each([
    ['v2.3.0', 'v2.2.1', true],
    ['v2.10.0', 'v2.9.9', true],
    ['v2.2.1', 'v2.2.1', false],
    ['v2.2.0', 'v2.3.0', false],
  ])('%s is newer than %s: %s', (a, b, expected) => {
    expect(newer(a, b)).toBe(expected)
  })
})
