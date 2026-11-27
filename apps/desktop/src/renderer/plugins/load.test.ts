import type { PluginInfo } from '@picreation/kernel/shared/api'
import { beforeEach, expect, it, vi } from 'vitest'
import type * as Load from './load'

// The addresses the page imports a plugin's module from, one per import: the browser keeps a module, or its failure,
// by its address, so an address used once never loads anything new.
vi.mock('/plugins/test.ui@1.0.0~1/ui/index.js', () => ({ which: 1 }))
vi.mock('/plugins/test.ui@1.0.0~2/ui/index.js', () => ({ which: 2 }))
vi.mock('/plugins/test.ui@1.0.0~3/ui/index.js', () => ({ which: 3 }))

const entry = '/plugins/test.ui@1.0.0/ui/index.js'
const info = (ui?: { entry: string }) => ({ id: 'test.ui', ...(ui ? { ui } : {}) }) as PluginInfo

// A fresh copy each test, so its imports count from the first address.
let load: typeof Load
beforeEach(async () => {
  vi.resetModules()
  load = await import('./load')
})

const which = async () => ((await load.loadPluginModule('test.ui', entry)) as { which: number }).which

it("a plugin's module is imported once while the plugins change around it", async () => {
  expect(await which()).toBe(1)
  load.keepPluginModules([info({ entry })])
  expect(await which()).toBe(1)
})

it.each([
  ['turned off and on again', [info()]],
  ['gone and back', []],
])('a plugin %s imports its module from a new address', async (_, between) => {
  expect(await which()).toBe(1)
  load.keepPluginModules(between)
  expect(await which()).toBe(2)
})

it('a reload after the plugin was turned off and on again imports from an address not used before', async () => {
  await which()
  load.keepPluginModules([info()])
  await which()
  load.reloadPluginModule('test.ui')
  expect(await which()).toBe(3)
})
