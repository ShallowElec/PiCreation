import { join } from 'node:path'
import type { Capabilities } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { permissionFlags, type PermissionPaths } from './pluginPermissions'

const R = '测试'
const paths: PermissionPaths = { plugin: '/p', host: ['/k'], data: '/d', models: ['/m', '/i'], toolFolders: ['/t'] }
const read = (dir: string) => `--allow-fs-read=${join(dir, '*')}`
const own = [read('/p'), read('/k'), read('/d')]
const write = `--allow-fs-write=${join('/d', '*')}`

describe('permissionFlags', () => {
  it.each<[string, Capabilities, string[]]>([
    ['nothing declared', {}, [...own, write]],
    ['net', { net: { hosts: ['example.com'], reason: R } }, [...own, write, '--allow-net']],
    ['the model library', { fs: { read: ['models'], reason: R } }, [...own, read('/m'), read('/i'), write]],
    ['tool folders', { fs: { read: ['tool-folders'], reason: R } }, [...own, read('/t'), write]],
    [
      'both folders and net',
      { fs: { read: ['tool-folders', 'models'], reason: R }, net: { hosts: ['*'], reason: R } },
      [...own, read('/m'), read('/i'), read('/t'), write, '--allow-net'],
    ],
    ['capabilities that need no folder or network', { spend: { reason: R }, project: { access: 'write', reason: R } }, [...own, write]],
  ])('flags follow declared capabilities: %s', (_, capabilities, flags) => {
    expect(permissionFlags(capabilities, paths)).toEqual(flags)
  })

  it('child process is never allowed', () => {
    const everything: Capabilities = {
      net: { hosts: ['*'], reason: R },
      process: { reason: R },
      fs: { read: ['models', 'tool-folders'], reason: R },
      env: { names: ['X'], reason: R },
      ui: { reason: R },
    }
    expect(permissionFlags(everything, paths).filter((f) => /child-process|addons|worker|ffi|wasi/.test(f))).toEqual([])
  })
})
