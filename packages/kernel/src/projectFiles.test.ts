import { cp, mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createKernel } from './kernel'
import { Project } from './project'
import { moveProjectFiles } from './projectFiles'

async function planned() {
  const root = await mkdtemp(join(tmpdir(), 'picreation-project-files-'))
  const dataDir = join(root, 'data')
  const kernel = await createKernel({ dataDir, projectsDir: join(root, 'projects'), version: '1.0' })
  onTestFinished(async () => {
    await kernel.close()
    await rm(root, { recursive: true, force: true })
  })
  const { project, documentId, rev } = await kernel.session()
  const plan = await kernel.studioBatchPlan(documentId, rev, {
    episodeIds: ['episode-1'],
    assemble: false,
    generate: false,
    rounds: 0,
    export: false,
  })
  const batch = async () => (await kernel.studioBatchStatus((await kernel.session()).documentId)).batch
  await kernel.newProject()
  return { kernel, root, dataDir, from: project.dir, plan, batch }
}

it('restores a batch beside a new same-named project and requires fresh confirmation after relocation', async () => {
  const { kernel, root, from, plan, batch } = await planned()
  const trashed = await kernel.trashProject(from)
  await kernel.newProject()
  expect((await kernel.session()).project.dir).toBe(from)
  expect(await batch()).toBeUndefined()
  await kernel.restoreProject(trashed.batch)
  const [moved] = await kernel.relocateProjects([`${from} 3`], root)
  await kernel.openProject(moved!.to)
  const recovered = await batch()
  expect(recovered).toMatchObject({ id: plan.id, state: 'paused' })
  expect(recovered!.confirmation).not.toBe(plan.confirmation)
})

it('does not give a project put in the old folder by hand the former project’s batch', async () => {
  const { kernel, root, from, batch } = await planned()
  await rename(from, join(root, 'aside'))
  await Project.open(from, 'Another', '1.0')
  await kernel.openProject(from)
  expect(await batch()).toBeUndefined()
})

it('transfers a batch to the copied project before the original is removed on a cross-volume move', async () => {
  const { kernel, root, dataDir, from, plan, batch } = await planned()
  const to = join(root, 'copy')
  await cp(from, to, { recursive: true })
  await moveProjectFiles(dataDir, from, to)
  await kernel.openProject(from)
  expect(await batch()).toBeUndefined()
  await kernel.openProject(to)
  expect(await batch()).toMatchObject({ id: plan.id, state: 'paused' })
})
