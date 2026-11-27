import { join } from 'node:path'
import type { Capabilities } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { allows, permissionFlags, type HostNeeds, type PermissionPaths } from './pluginPermissions'

const R = '测试'
const paths: PermissionPaths = {
  plugin: '/p',
  host: ['/k'],
  data: '/d',
  requests: '/r/p',
  models: ['/m', '/i'],
  toolFolders: ['/t'],
  project: ['/j'],
  programs: ['/bin'],
}
const read = (dir: string) => `--allow-fs-read=${join(dir, '*')}`
const own = [read('/p'), read('/k'), read('/d')]
const write = `--allow-fs-write=${join('/d', '*')}`
const none: HostNeeds = { media: false, calls: false }

describe('permissionFlags', () => {
  it.each<[string, Capabilities, HostNeeds, string[]]>([
    ['nothing declared', {}, none, [...own, write]],
    ['net', { net: { hosts: ['example.com'], reason: R } }, none, [...own, write, '--allow-net']],
    ['the model library', { fs: { read: ['models'], reason: R } }, none, [...own, read('/m'), read('/i'), write]],
    ['tool folders', { fs: { read: ['tool-folders'], reason: R } }, none, [...own, read('/t'), write]],
    [
      'both folders and net',
      { fs: { read: ['tool-folders', 'models'], reason: R }, net: { hosts: ['*'], reason: R } },
      none,
      [...own, read('/m'), read('/i'), read('/t'), write, '--allow-net'],
    ],
    ['programs, found on the search path', { process: { reason: R } }, none, [...own, read('/bin'), write]],
    [
      'capabilities that need no folder or network',
      { spend: { reason: R }, project: { access: 'write', reason: R } },
      none,
      [...own, write],
    ],
    ['pictures of the open project by path', {}, { media: true, calls: false }, [...own, read('/j'), write]],
    ['folders of its own calls', {}, { media: false, calls: true }, [...own, read('/r/p'), write, `--allow-fs-write=${join('/r/p', '*')}`]],
  ])('flags follow declared capabilities: %s', (_, capabilities, needs, flags) => {
    expect(permissionFlags(capabilities, paths, needs)).toEqual(flags)
  })

  it('child process, addons, workers and FFI are never allowed', () => {
    const everything: Capabilities = {
      net: { hosts: ['*'], reason: R },
      process: { reason: R },
      fs: { read: ['models', 'tool-folders'], reason: R },
      env: { names: ['X'], reason: R },
      ui: { reason: R },
    }
    const flags = permissionFlags(everything, paths, { media: true, calls: true })
    expect(flags.filter((f) => /child-process|addons|worker|ffi|wasi/.test(f))).toEqual([])
  })
})

describe('allows', () => {
  const flags = permissionFlags({ fs: { read: ['models'], reason: R } }, paths, none)
  it.each([
    ['a file in a folder it reads', 'FileSystemRead', '/m/a/model.safetensors', true],
    ['a folder it reads itself, as Node allows', 'FileSystemRead', '/m', true],
    ['a file beside a folder it reads, whose name starts the same', 'FileSystemRead', '/mm/model.safetensors', false],
    ['a write into a folder it only reads', 'FileSystemWrite', '/m/model.safetensors', false],
    ['a write into its data folder', 'FileSystemWrite', '/d/state.json', true],
    ['the network, which it did not declare', 'Net', '', false],
    ['a child process', 'ChildProcess', '/bin/sh', false],
  ])('whether the flags of a plugin that reads the models allow %s', (_, permission, resource, allowed) => {
    expect(allows(flags, permission, resource)).toBe(allowed)
  })
})
