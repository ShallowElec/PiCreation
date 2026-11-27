import type { EnvInfo } from '@picreation/kernel/shared/api'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { EnvRows } from './EnvRows'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

const env = (state: EnvInfo['state'], previous: boolean): EnvInfo => ({
  plugin: 'backend-diffusers',
  id: 'diffusers',
  name: 'Diffusers 运行环境',
  state,
  previous,
  ...(state === 'installing' ? { progress: { fraction: 0.42, phase: '创建环境' } } : {}),
  ...(state === 'failed' ? { problem: '下载中断' } : {}),
})

/** The actions the row offers, by the names its buttons are read out by. */
const actions = (e: EnvInfo) =>
  [...renderToStaticMarkup(<EnvRows envs={[e]} plugins={[]} />).matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1])

it.each([
  ['absent', false, ['安装']],
  ['installing', true, ['取消']],
  ['ready', false, ['修复', '删除']],
  ['ready', true, ['修复', '回滚到上一个版本', '删除']],
  ['outdated', false, ['更新', '删除']],
  ['outdated', true, ['更新', '回滚到上一个版本', '删除']],
  ['failed', false, ['修复']],
  ['failed', true, ['修复', '回滚到上一个版本', '删除']],
] as const)('an environment %s (previous kept: %s) offers only what it can do then', (state, previous, offered) => {
  expect(actions(env(state, previous))).toEqual(offered)
})
