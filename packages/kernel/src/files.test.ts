import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { folderRoots, listFolder } from './files'

let dir = ''
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-files-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('listFolder', () => {
  it('lists folders first, then files with their sizes, each by name, and leaves out dangling links', async () => {
    await writeFile(join(dir, 'b.png'), 'abc')
    await writeFile(join(dir, 'a.txt'), '')
    await mkdir(join(dir, 'z'))
    await symlink(join(dir, 'gone'), join(dir, 'dangling'))
    expect((await listFolder(dir)).entries).toEqual([
      { name: 'z', path: join(dir, 'z'), kind: 'folder' },
      { name: 'a.txt', path: join(dir, 'a.txt'), kind: 'file', size: 0 },
      { name: 'b.png', path: join(dir, 'b.png'), kind: 'file', size: 3 },
    ])
  })

  it.each([
    ['no folder there', 'nothere', '没有这个文件夹，请检查路径'],
    ['a file', 'a.txt', '这是文件，不是文件夹，请输入文件夹的路径'],
  ])('says in one sentence what to do, never naming the path, for %s', async (_, name, message) => {
    await writeFile(join(dir, 'a.txt'), '')
    const refused = await listFolder(join(dir, name)).catch((error: unknown) => error)
    expect(refused).toMatchObject({ message })
  })

  it('gives the trail of folders from the top of the drive down to the one listed', async () => {
    await mkdir(join(dir, 'a', 'b'), { recursive: true })
    const { trail } = await listFolder(join(dir, 'a', 'b'))
    expect(trail.at(0)?.name).toBe('根目录')
    expect(trail.slice(-2)).toEqual([
      { name: 'a', path: join(dir, 'a') },
      { name: 'b', path: join(dir, 'a', 'b') },
    ])
  })

  it('starts the trail of a person kept to their folder at that folder, as 我的文件夹, with nothing of the server above it', async () => {
    const own = join(dir, 'people', 'a')
    await mkdir(join(own, 'projects'), { recursive: true })
    expect((await listFolder(join(own, 'projects'), own)).trail).toEqual([
      { name: '我的文件夹', path: own },
      { name: 'projects', path: join(own, 'projects') },
    ])
  })

  it("leaves out the vault, its key and the preferences the server keeps at the top of a person's folder", async () => {
    const own = join(dir, 'people', 'a')
    await mkdir(join(own, 'vault'), { recursive: true })
    await mkdir(join(own, 'projects'))
    await writeFile(join(own, 'vault.key'), '')
    await writeFile(join(own, 'prefs.json'), '{}')
    expect((await listFolder(own, own)).entries.map((e) => e.name)).toEqual(['projects'])
  })

  it('lists any folder the user can read, also outside the projects', async () => {
    expect((await listFolder('/')).trail).toEqual([{ name: '根目录', path: '/' }])
  })
})

describe('folderRoots', () => {
  it('starts with the home folder and the projects folder', async () => {
    const roots = await folderRoots(dir)
    expect(roots.slice(0, 2).map((r) => r.name)).toEqual(['主文件夹', '项目'])
    expect(roots[1]?.path).toBe(dir)
  })
})
