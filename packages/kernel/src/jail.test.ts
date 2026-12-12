import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { jailed } from './jail'
import type { Principal } from './shared/auth'

let dir = ''
let root = ''
let shared = ''
const person = (): Principal => ({
  id: 'a',
  name: '小明',
  kind: 'person',
  scopes: ['view', 'edit', 'run', 'own'],
  root,
  granted: [shared],
  createdAt: 0,
  expiresAt: null,
})

beforeAll(async () => {
  // Real, so the links below compare with what the jail resolves: the temporary folder may itself be under a link.
  dir = await realpath(await mkdtemp(join(tmpdir(), 'picreation-jail-')))
  root = join(dir, 'people', 'a')
  shared = join(dir, 'people', 'b', 'shared project')
  await mkdir(join(root, 'projects'), { recursive: true })
  await mkdir(shared, { recursive: true })
  await mkdir(join(dir, 'secrets'))
  await symlink(join(dir, 'secrets'), join(root, 'out'))
  await symlink(join(dir, 'secrets', 'not yet'), join(root, 'dangling'))
  await symlink(join(root, 'projects'), join(root, 'in'))
  await symlink(join(root, 'vault.key'), join(root, 'projects', 'key'))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

it.each([
  ['a folder in the root', () => join(root, 'projects'), () => join(root, 'projects')],
  ['the root itself', () => root, () => root],
  ['a path not there yet', () => join(root, 'new', 'deeper'), () => join(root, 'new', 'deeper')],
  ['a link that stays inside, as what it points to', () => join(root, 'in', 'p'), () => join(root, 'projects', 'p')],
  ['a .. that stays inside', () => join(root, 'projects', '..', 'projects'), () => join(root, 'projects')],
])('lets a person use %s', async (_, path, real) => {
  expect(await jailed(person(), path())).toBe(real())
})

it.each([
  ['a folder outside', () => join(dir, 'secrets')],
  ['a .. out of the root', () => `${root}/../b`],
  ['a link out', () => join(root, 'out')],
  ['a path not there yet under a link out', () => join(root, 'out', 'new', 'file.png')],
  ['a link out to something not there yet', () => join(root, 'dangling')],
  ['a .. after a link, which leaves from where the link leads', () => `${root}/out/../people`],
  ['the same, to a path not there yet', () => `${root}/out/../new`],
  ['a folder shared with them, to write to', () => join(shared, 'export')],
])('refuses a person %s', async (_, path) => {
  await expect(jailed(person(), path())).rejects.toMatchObject({ code: 'refused', message: '只能使用你自己的文件夹' })
})

it.each([
  ['their vault', () => join(root, 'vault', 'credentials.bin')],
  ["the vault's key", () => join(root, 'vault.key')],
  ['their preferences', () => join(root, 'prefs.json')],
  ["a link to the vault's key", () => join(root, 'projects', 'key')],
])('refuses a person %s, which the server keeps at the top of their folder, to read, write, move or export', async (_, path) => {
  await expect(jailed(person(), path())).rejects.toMatchObject({ code: 'refused', message: '只能使用你自己的文件夹' })
  await expect(jailed(person(), path(), true)).rejects.toMatchObject({ code: 'refused' })
})

it('lets a person use a name the server keeps for itself anywhere below the top of their folder', async () => {
  expect(await jailed(person(), join(root, 'projects', 'vault.key'))).toBe(join(root, 'projects', 'vault.key'))
})

it('lets a person open and read a folder shared with them', async () => {
  expect(await jailed(person(), shared, true)).toBe(shared)
})

it('leaves any path to someone without a root, as it was given', async () => {
  const { root: _, ...owner } = person()
  expect(await jailed(owner, `${dir}/x/../secrets`)).toBe(`${dir}/x/../secrets`)
})
