import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createKernel } from './kernel'
import { PROJECT_FILE } from './project'
import type { Principal } from './shared/auth'

async function start() {
  const root = await mkdtemp(join(tmpdir(), 'picreation-learning-routes-'))
  const kernel = await createKernel({ dataDir: join(root, 'data'), projectsDir: join(root, 'projects'), version: '1.0' })
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  return kernel
}

it('keeps private learning across conversations and lets the person forget an entry with learning off', async () => {
  const kernel = await start()
  const { documentId, project, rev } = await kernel.session()
  const initial = await kernel.agentLearning(documentId)
  expect(initial).toMatchObject({ enabled: false, entries: [] })
  const enabled = await kernel.agentLearn(documentId, initial.revision, { op: 'enable', enabled: true })
  const item = { kind: 'memory', text: '夜景偏好低饱和的蓝色' } as const
  const saved = await kernel.agentLearn(documentId, enabled.revision, { op: 'save', item })
  expect(saved).toMatchObject({ enabled: true, entries: [{ ...item, source: 'user' }] })
  await kernel.agentNew()
  expect(await kernel.agentLearning(documentId)).toEqual(saved)
  expect((await kernel.session()).rev).toBe(rev)
  expect(JSON.stringify(await kernel.activity({}))).not.toContain(item.text)
  expect(await readFile(join(project.dir, PROJECT_FILE), 'utf8')).not.toContain(item.text)
  const off = await kernel.agentLearn(documentId, saved.revision, { op: 'enable', enabled: false })
  expect(off).toMatchObject({ enabled: false, entries: saved.entries })
  await kernel.agentLearn(documentId, off.revision, { op: 'forget', id: saved.entries[0]!.id })
  expect(await kernel.agentLearning(documentId)).toMatchObject({ enabled: false, entries: [] })
})

it('scopes learning to the editor and open project and rejects stale pages, viewers and agent tokens', async () => {
  const kernel = await start()
  const { documentId, project } = await kernel.session()
  const editor: Principal = {
    id: 'director',
    kind: 'person',
    account: 'team',
    name: '导演',
    createdAt: 0,
    expiresAt: null,
    scopes: ['view', 'edit'],
  }
  const read = (id: string, principal: Principal) => kernel.dispatch('agentLearning', [id], { principal })
  const initial = await kernel.agentLearning(documentId)
  const enable = (principal: Principal) =>
    kernel.dispatch('agentLearn', [documentId, initial.revision, { op: 'enable', enabled: true }], { principal })
  for (const principal of [
    { ...editor, kind: 'agent' },
    { ...editor, scopes: ['view', 'own'] },
  ] satisfies Principal[]) {
    await expect(read(documentId, principal)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(enable(principal)).rejects.toMatchObject({ code: 'forbidden' })
  }
  const state = await enable(editor)
  expect(state).toMatchObject({ enabled: true })
  expect(await kernel.agentLearning(documentId)).toEqual(initial)
  expect(await read(documentId, { ...editor, id: 'another' })).toEqual(initial)
  expect(await read(documentId, { ...editor, account: 'other' })).toEqual(initial)
  expect(await read(documentId, { ...editor, kind: 'device' })).toEqual(initial)
  await kernel.newProject()
  const next = (await kernel.session()).documentId
  await expect(enable(editor)).rejects.toMatchObject({ code: 'conflict' })
  expect(await read(next, editor)).toEqual(initial)
  await kernel.openProject(project.dir)
  expect(await read((await kernel.session()).documentId, editor)).toEqual(state)
})
