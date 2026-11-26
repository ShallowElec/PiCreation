import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { API_VERSION, type ModelEntry } from '@picreation/plugin-api'
import { FORMAT } from './formats'
import { createKernel } from './kernel'
import { Session } from './session'
import type { FoundFolder } from './shared/models'

afterEach(() => {
  vi.restoreAllMocks()
})

it('tells the shell the proxy at start and each time it changes, but not when other network settings do', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const proxyChanged = vi.fn()
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    backend: 'fake',
    proxyChanged,
  })
  try {
    await kernel.saveNetSettings({ proxy: 'http://127.0.0.1:7890', bandwidth: 0, parallel: 2 })
    // The shell drops its open connections on every change, so a bandwidth change must not count as one.
    await kernel.saveNetSettings({ proxy: 'http://127.0.0.1:7890', bandwidth: 1000, parallel: 2 })
    await kernel.saveNetSettings({ proxy: '', bandwidth: 1000, parallel: 2 })
    expect(proxyChanged.mock.calls).toEqual([[''], ['http://127.0.0.1:7890'], ['']])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('closes a different session for each of two project switches that overlap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', backend: 'fake' })
  try {
    const close = vi.spyOn(Session.prototype, 'close')
    await Promise.all([kernel.openProject(join(dir, 'a')), kernel.openProject(join(dir, 'b'))])
    // Both closing the session they started from would leave the one opened first running unseen.
    expect(new Set(close.mock.contexts).size).toBe(2)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('classifies models by the families an enabled plugin declares', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const manifest = {
    schemaVersion: 2,
    id: 'test.mochi',
    version: '0.1.0',
    name: 'Mochi',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    contributes: { modelFamilies: [{ id: 'mochi', name: 'Mochi', kind: 'video', diffusersClass: 'Mochi' }] },
  }
  await mkdir(join(dir, 'plugins/mochi'), { recursive: true })
  await writeFile(join(dir, 'plugins/mochi/manifest.json'), JSON.stringify(manifest))
  await mkdir(join(dir, 'data/models/mochi-1'), { recursive: true })
  await writeFile(join(dir, 'data/models/mochi-1/model_index.json'), JSON.stringify({ _class_name: 'MochiPipeline' }))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
    backend: 'fake',
  })
  try {
    const named = await new Promise<ModelEntry>((resolve) =>
      kernel.on('models', ({ models }) => {
        const entry = models.find((m) => m.architecture === 'mochi')
        if (entry) resolve(entry)
      }),
    )
    expect(named).toMatchObject({ path: join(dir, 'data/models/mochi-1'), kind: 'video', format: 'folder' })
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('offers the tool folders an enabled plugin declares', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  vi.stubEnv('PICREATION_TEST_TOOL', join(dir, 'tool'))
  const folders = [{ path: '$PICREATION_TEST_TOOL/models', holds: ['model'] }]
  const manifest = {
    schemaVersion: 2,
    id: 'test.tool',
    version: '0.1.0',
    name: 'Tool',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    contributes: { toolFolders: [{ id: 'tool', name: 'Tool', tool: 'Tool', folders }] },
  }
  await mkdir(join(dir, 'plugins/tool'), { recursive: true })
  await writeFile(join(dir, 'plugins/tool/manifest.json'), JSON.stringify(manifest))
  await mkdir(join(dir, 'tool/models'), { recursive: true })
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
    backend: 'fake',
  })
  try {
    const offered = await new Promise<FoundFolder>((resolve) =>
      kernel.on('models', ({ found }) => {
        const folder = found.find((f) => f.tool === 'Tool')
        if (folder) resolve(folder)
      }),
    )
    expect(offered.path).toBe(join(dir, 'tool/models'))
  } finally {
    vi.unstubAllEnvs()
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('records the app versions it ran as with their project format', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const start = (version: string) =>
    createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version, backend: 'fake' })
  try {
    const first = await start('1.0.0')
    expect(await first.installs()).toBeNull()
    await first.close()
    const second = await start('1.1.0')
    try {
      expect(await second.installs()).toMatchObject({ version: '1.0.0', format: FORMAT })
    } finally {
      await second.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('closes the open project it takes down, so a later change cannot save it in the newer format again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', backend: 'fake' })
  const note = { command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: {} } }
  try {
    let taken: { dir: string }[] = []
    try {
      await kernel.execute(note)
      taken = (await kernel.admin('projects.downgrade', [{ to: FORMAT - 1 }])) as { dir: string }[]
      await expect(kernel.execute(note)).rejects.toThrow('没有打开的项目')
    } finally {
      // Closing waits for the last save, so a save that should not have happened has landed by now.
      await kernel.close()
    }
    const file = JSON.parse(await readFile(join(taken[0]?.dir ?? '', 'project.json'), 'utf8')) as { version: number }
    expect(file.version).toBe(FORMAT - 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
