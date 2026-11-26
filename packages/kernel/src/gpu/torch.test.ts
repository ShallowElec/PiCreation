import { describe, expect, it } from 'vitest'
import type { GpuDevice } from '@picreation/plugin-api'
import { torchBuild } from './torch'

const nvidia = (computeCapability: string, driver: string): GpuDevice => ({
  index: 0,
  name: 'NVIDIA',
  vendor: 'nvidia',
  driver,
  computeCapability,
  totalBytes: 2 ** 34,
})
const ALL = ['cu126', 'cu128', 'cu130', 'cpu']
const APPLE: GpuDevice = { index: 0, name: 'Apple M3 Max', vendor: 'apple', totalBytes: 2 ** 36, unified: true }

describe('torchBuild', () => {
  it.each<[string, GpuDevice | undefined, NodeJS.Platform, string[], { extra: string | null } | { problem: string }]>([
    ['Ada on driver 580', nvidia('8.9', '580.95.05'), 'linux', ALL, { extra: 'cu130' }],
    ['Ada on driver 580.82 under Windows, older than 580.88', nvidia('8.9', '580.82'), 'win32', ALL, { extra: 'cu128' }],
    ['Ada on driver 550', nvidia('8.9', '550.54.14'), 'linux', ALL, { extra: 'cu126' }],
    ['Pascal on driver 580', nvidia('6.1', '580.95.05'), 'linux', ALL, { extra: 'cu126' }],
    ['Blackwell on driver 575', nvidia('12.0', '575.64'), 'linux', ALL, { extra: 'cu128' }],
    [
      'Blackwell on driver 560',
      nvidia('12.0', '560.35.03'),
      'linux',
      ALL,
      { problem: '显卡驱动 560.35.03 太旧，这块显卡需要 570 或更新的驱动' },
    ],
    [
      'Blackwell on driver 575 without a cu128 build',
      nvidia('12.0', '575.64'),
      'linux',
      ['cu126', 'cu130'],
      { problem: '显卡驱动 575.64 太旧，这块显卡需要 580.65.06 或更新的驱动' },
    ],
    [
      'Turing on driver 520',
      nvidia('7.5', '520.61.05'),
      'linux',
      ALL,
      { problem: '显卡驱动 520.61.05 太旧，这块显卡需要 525.60.13 或更新的驱动' },
    ],
    [
      'Pascal without a cu126 build',
      nvidia('6.1', '580.95.05'),
      'linux',
      ['cu130', 'cpu'],
      { problem: 'NVIDIA（计算能力 6.1）没有可用的 PyTorch 版本' },
    ],
    ['no GPU with cpu offered', undefined, 'linux', ALL, { extra: 'cpu' }],
    [
      'no GPU without cpu offered',
      undefined,
      'win32',
      ['cu126', 'cu130'],
      { problem: '没有找到 NVIDIA 显卡：这个运行环境需要 NVIDIA 显卡和驱动' },
    ],
    ['a Mac', APPLE, 'darwin', ALL, { extra: null }],
  ])('picks the newest build that runs, or says why none does, for %s', (_, device, platform, offered, expected) => {
    expect(torchBuild(device, platform, offered)).toEqual(expected)
  })
})
