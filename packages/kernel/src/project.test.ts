import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Project } from './project'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-project-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

/** Bytes the project takes for a PNG: the signature, then something that tells pictures apart. */
const png = (shade: number) => Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, shade)
const node = { id: 'n', type: 'image', position: { x: 1, y: 2 }, params: { name: '灯塔' } }

describe('Project', () => {
  it('creates a project in an empty folder and reopens what was saved', async () => {
    const created = await Project.open(dir, '海边', '0.1.0')
    await created.save({ nodes: { n: node }, edges: {} })
    const reopened = await Project.open(dir, 'ignored', '0.1.0')
    expect(reopened.name).toBe('海边')
    expect(reopened.document.nodes['n']).toEqual(node)
  })

  it('keeps saving after a save fails', async () => {
    const project = await Project.open(dir, 'p', '0.1.0')
    // A folder where project.json should be makes the write fail.
    await rm(join(dir, 'project.json'))
    await mkdir(join(dir, 'project.json'))
    await expect(project.save({ nodes: {}, edges: {} })).rejects.toThrow()
    await rm(join(dir, 'project.json'), { recursive: true })
    await project.save({ nodes: { n: node }, edges: {} })
    expect((await Project.open(dir, 'p', '0.1.0')).document.nodes['n']).toEqual(node)
  })

  it('stores a picture once however often it is added, under the hash of its bytes', async () => {
    const project = await Project.open(dir, 'p', '0.1.0')
    const first = await project.putAsset(png(10))
    expect(await project.putAsset(png(10))).toBe(first)
    expect(await project.putAsset(png(200))).not.toBe(first)
    expect(await readdir(join(dir, 'assets'))).toHaveLength(2)
    expect(first).toMatch(/^[0-9a-f]{64}\.png$/)
  })

  it('refuses bytes that are not a picture', async () => {
    const project = await Project.open(dir, 'p', '0.1.0')
    await expect(project.putAsset(new TextEncoder().encode('#!/bin/sh'))).rejects.toThrow('not a PNG')
  })

  it.each(['../project.json', 'a.png', `${'0'.repeat(64)}.exe`])('gives no file for the id %j', async (id) => {
    expect((await Project.open(dir, 'p', '0.1.0')).assetPath(id)).toBeNull()
  })

  it('brings a project saved in an older format up to date, and keeps the original beside it', async () => {
    const recipe = { prompt: '灯塔', vae: 'auto', clipSkip: 2, steps: 4 }
    const v1 = {
      version: 1,
      name: '旧项目',
      document: {
        nodes: { n: { id: 'n', type: 'image', position: { x: 0, y: 0 }, params: { recipe, results: [{ made: { recipe } }] } } },
        edges: {},
      },
    }
    await writeFile(join(dir, 'project.json'), JSON.stringify(v1))
    const project = await Project.open(dir, 'p', '0.2.0')
    const params = project.document.nodes['n']?.params as { recipe: Record<string, unknown>; results: { made: { recipe: unknown } }[] }
    expect(params.recipe).toEqual({
      prompt: '灯塔',
      vae: '',
      steps: 4,
      shift: 5,
      control: { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
    })
    expect(params.results[0]?.made.recipe).toEqual(params.recipe)
    expect(JSON.parse(await readFile(join(dir, 'project.v1.json'), 'utf8'))).toEqual(v1)
    expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ version: 3, app: '0.2.0' })
  })

  it('keeps a backup of the newer file when downgrading', async () => {
    await (await Project.open(dir, '海边', '0.3.0')).save({ nodes: { n: node }, edges: {} })
    const newer = await readFile(join(dir, 'project.json'), 'utf8')
    expect(await Project.downgrade(dir, 2)).toEqual([])
    expect(await readFile(join(dir, 'project.v3.json'), 'utf8')).toBe(newer)
    expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ version: 2, name: '海边' })
  })

  it('refuses a project saved by a later version of the app, and says to update', async () => {
    await writeFile(join(dir, 'project.json'), JSON.stringify({ version: 99, app: '9.0.0', name: 'x', document: { nodes: {}, edges: {} } }))
    await expect(Project.open(dir, 'p', '0.1.0')).rejects.toThrow('PiCreation 9.0.0 保存的（格式 99）')
    expect(JSON.parse(await readFile(join(dir, 'project.json'), 'utf8'))).toMatchObject({ version: 99 })
  })
})
