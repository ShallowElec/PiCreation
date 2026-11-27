import { join } from 'node:path'
import type { Capabilities } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { permissionFlags, type HostNeeds, type PermissionPaths } from './pluginPermissions'

const R = '测试'
const paths: PermissionPaths = {
  plugin: '/p',
  host: ['/k'],
  data: '/d',
  requests: '/r',
  models: ['/m', '/i'],
  toolFolders: ['/t'],
  projects: ['/j'],
  programs: ['/bin'],
}
const read = (dir: string) => `--allow-fs-read=${join(dir, '*')}`
const own = [read('/p'), read('/k'), read('/d'), read('/r')]
const write = [`--allow-fs-write=${join('/d', '*')}`, `--allow-fs-write=${join('/r', '*')}`]
const none: HostNeeds = { media: false, addons: false }

describe('permissionFlags', () => {
  it.each<[string, Capabilities, HostNeeds, string[]]>([
    ['nothing declared', {}, none, [...own, ...write]],
    ['net', { net: { hosts: ['example.com'], reason: R } }, none, [...own, ...write, '--allow-net']],
    ['the model library', { fs: { read: ['models'], reason: R } }, none, [...own, read('/m'), read('/i'), ...write]],
    ['tool folders', { fs: { read: ['tool-folders'], reason: R } }, none, [...own, read('/t'), ...write]],
    [
      'both folders and net',
      { fs: { read: ['tool-folders', 'models'], reason: R }, net: { hosts: ['*'], reason: R } },
      none,
      [...own, read('/m'), read('/i'), read('/t'), ...write, '--allow-net'],
    ],
    ['programs, found on the search path', { process: { reason: R } }, none, [...own, read('/bin'), ...write]],
    [
      'capabilities that need no folder or network',
      { spend: { reason: R }, project: { access: 'write', reason: R } },
      none,
      [...own, ...write],
    ],
    ['pictures of the project by path', {}, { media: true, addons: false }, [...own, read('/j'), ...write]],
    ['the host decoding pictures for edit steps', {}, { media: true, addons: true }, [...own, read('/j'), ...write, '--allow-addons']],
  ])('flags follow declared capabilities: %s', (_, capabilities, needs, flags) => {
    expect(permissionFlags(capabilities, paths, needs)).toEqual(flags)
  })

  it('child process is never allowed', () => {
    const everything: Capabilities = {
      net: { hosts: ['*'], reason: R },
      process: { reason: R },
      fs: { read: ['models', 'tool-folders'], reason: R },
      env: { names: ['X'], reason: R },
      ui: { reason: R },
    }
    expect(permissionFlags(everything, paths, none).filter((f) => /child-process|addons|worker|ffi|wasi/.test(f))).toEqual([])
    expect(
      permissionFlags(everything, paths, { media: true, addons: true }).filter((f) => /child-process|worker|ffi|wasi/.test(f)),
    ).toEqual([])
  })
})
