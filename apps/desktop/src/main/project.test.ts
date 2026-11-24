import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { encodePng } from './png'
import { Project } from './project'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-project-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const png = (shade: number) => encodePng(new Uint8Array(4 * 4 * 4).fill(shade), 4, 4)
const node = { id: 'n', type: 'image', position: { x: 1, y: 2 }, params: { name: '灯塔' } }

describe('Project', () => {
  it('creates a project in an empty folder and reopens what was saved', async () => {
    const created = await Project.open(dir, '海边')
    await created.save({ nodes: { n: node }, edges: {} })
    const reopened = await Project.open(dir, 'ignored')
    expect(reopened.name).toBe('海边')
    expect(reopened.document.nodes['n']).toEqual(node)
  })

  it('keeps saving after a save fails', async () => {
    const project = await Project.open(dir, 'p')
    // A folder where project.json should be makes the write fail.
    await rm(join(dir, 'project.json'))
    await mkdir(join(dir, 'project.json'))
    await expect(project.save({ nodes: {}, edges: {} })).rejects.toThrow()
    await rm(join(dir, 'project.json'), { recursive: true })
    await project.save({ nodes: { n: node }, edges: {} })
    expect((await Project.open(dir, 'p')).document.nodes['n']).toEqual(node)
  })

  it('stores a picture once however often it is added, under the hash of its bytes', async () => {
    const project = await Project.open(dir, 'p')
    const first = await project.putAsset(png(10))
    expect(await project.putAsset(png(10))).toBe(first)
    expect(await project.putAsset(png(200))).not.toBe(first)
    expect(await readdir(join(dir, 'assets'))).toHaveLength(2)
    expect(first).toMatch(/^[0-9a-f]{64}\.png$/)
  })

  it('refuses bytes that are not a picture', async () => {
    const project = await Project.open(dir, 'p')
    await expect(project.putAsset(new TextEncoder().encode('#!/bin/sh'))).rejects.toThrow('not a PNG')
  })

  it.each(['../project.json', 'a.png', `${'0'.repeat(64)}.exe`])('gives no file for the id %j', async (id) => {
    expect((await Project.open(dir, 'p')).assetPath(id)).toBeNull()
  })
})
