import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, parse } from 'node:path'
import type { Capabilities } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { allows, permissionFlags, pickedReads, type HostNeeds, type PermissionPaths } from './pluginPermissions'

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
  picked: { folders: [], files: [] },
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

describe('pickedReads', () => {
  let dir = ''
  beforeAll(async () => {
    // By its real path, so each folder granted is one path rather than two where the system's temporary folder is a link.
    dir = await realpath(await mkdtemp(join(tmpdir(), 'picreation-picked-')))
    for (const folder of ['data/inside', 'other', 'mine', 'temp']) await mkdir(join(dir, folder), { recursive: true })
    await writeFile(join(dir, 'mine', 'w.json'), '')
    await symlink(join(dir, 'data'), join(dir, 'link'))
    // As the system's temporary folder on macOS, which is a link, holds the call folders.
    await symlink(join(dir, 'temp'), join(dir, 'tmp'))
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))
  const guarded = () => [
    { path: join(dir, 'data'), why: '内核的数据文件夹' },
    { path: join(dir, 'other'), why: '插件「其他」的文件夹' },
    // Not made until a call runs.
    { path: join(dir, 'tmp', 'requests', 'other'), why: '插件调用的文件夹' },
  ]
  const folders = (value: string[]) => [{ title: '文件夹', type: 'folders', value }]

  it.each([
    ['a folder inside the kernel’s data folder', () => join(dir, 'data', 'inside'), '它与内核的数据文件夹重叠'],
    ['a folder holding the kernel’s data folder', () => dir, '它与内核的数据文件夹重叠'],
    ['a link to the kernel’s data folder', () => join(dir, 'link'), '它与内核的数据文件夹重叠'],
    ['another plugin’s folder', () => join(dir, 'other'), '它与插件「其他」的文件夹重叠'],
    ['by its real path, the folder holding a call folder not made yet', () => join(dir, 'temp'), '它与插件调用的文件夹重叠'],
    ['the root', () => parse(dir).root, '它是根目录'],
    ['the home folder', () => homedir(), '它是用户主目录或包含它'],
    ['the folder holding the home folder', () => dirname(homedir()), '它是用户主目录或包含它'],
  ])('refuses %s', (_, path, why) => {
    expect(pickedReads(folders([path()]), guarded())).toEqual({
      picked: { folders: [], files: [] },
      refused: [{ title: '文件夹', path: path(), why }],
    })
  })

  it('grants folders and a file that exist, and nothing for a choice or a path that does not exist', () => {
    const settings = [
      ...folders([join(dir, 'mine'), join(dir, 'gone')]),
      { title: '文件', type: 'file', value: join(dir, 'mine', 'w.json') },
      { title: '选项', type: 'choice', value: join(dir, 'mine') },
    ]
    expect(pickedReads(settings, guarded())).toEqual({
      picked: { folders: [join(dir, 'mine')], files: [join(dir, 'mine', 'w.json')] },
      refused: [],
    })
  })

  it('a picked file allows that file alone, a picked folder what it holds', () => {
    const flags = permissionFlags({}, { ...paths, picked: { folders: ['/w'], files: ['/f/a.json'] } }, none)
    expect([allows(flags, 'FileSystemRead', '/f/a.json'), allows(flags, 'FileSystemRead', '/f/b.json')]).toEqual([true, false])
    expect([allows(flags, 'FileSystemRead', '/w/x/a.json'), allows(flags, 'FileSystemWrite', '/w/a.json')]).toEqual([true, false])
  })
})
