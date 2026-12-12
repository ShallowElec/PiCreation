import type { EnvInfo } from '@picreation/kernel/shared/api'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { EnvRows } from './EnvRows'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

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
  [...renderToStaticMarkup(<EnvRows envs={[e]} plugins={[]} />).matchAll(/<button[^>]*aria-label="([^"]+)"/g)].map((m) => m[1])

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

/** The rows mounted on the fake DOM: rendered again with new environments, and their buttons by what they say. */
function mounted(first: EnvInfo) {
  const rows = mount(<EnvRows envs={[first]} plugins={[]} />)
  return { ...rows, show: (e: EnvInfo) => rows.show(<EnvRows envs={[e]} plugins={[]} />) }
}

// Removed elsewhere (another window, the agent) while armed here: the row stays, absent, and is installed again.
it('a delete waiting to be confirmed is let go when the environment changes state', async () => {
  const rows = mounted(env('ready', false))
  await rows.click('删除')
  rows.show(env('absent', false))
  rows.show(env('ready', false))
  expect(rows.said()).toEqual(['修复', '删除'])
})

it('a delete waiting to be confirmed is called off with 取消, which leaves the row as it was', async () => {
  const removed = vi.spyOn(api, 'envRemove')
  const rows = mounted(env('ready', false))
  await rows.click('删除')
  await rows.click('取消')
  expect(rows.said()).toEqual(['修复', '删除'])
  expect(removed).not.toHaveBeenCalled()
})

it('a delete that fails is asked to be confirmed again', async () => {
  vi.spyOn(api, 'envRemove').mockRejectedValue(new Error('环境正在使用'))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const rows = mounted(env('ready', false))
  await rows.click('删除')
  await rows.click('确认删除')
  expect(rows.said()).toEqual(['修复', '删除'])
})

it.each([
  ['absent', '未安装'],
  ['ready', '可用'],
  ['failed', '安装失败'],
] as const)('an environment %s says how it stands as a state pill, %s, and a failure’s reason under it', (state, word) => {
  const html = renderToStaticMarkup(<EnvRows envs={[env(state, false)]} plugins={[]} />)
  const pills = [...html.matchAll(/<span class="ui-chip ui-status[^"]*"[^>]*>(.*?)<\/span><\/span>/g)].map((m) =>
    m[1]?.replace(/<[^>]*>/g, ''),
  )
  expect({ pills, reason: html.includes('<small class="bad">下载中断</small>') }).toEqual({ pills: [word], reason: state === 'failed' })
})
