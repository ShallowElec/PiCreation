import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { API_VERSION, type ModelEntry } from '@picreation/plugin-api'
import { FORMAT } from './formats'
import { createKernel, type Kernel } from './kernel'
import { Ledger } from './ledger'
import { Session } from './session'
import { IMAGE } from './shared/image'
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

it.each([
  ['an agent’s token with how its MCP client reaches the kernel', 'agent', true],
  ['a person’s token alone', 'person', false],
] as const)('answers making %s', async (_, kind, withLaunch) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const launch = {
    url: 'http://127.0.0.1:47600/mcp',
    node: '/opt/node/bin/node',
    cli: '/opt/kernel/dist/cli.js',
    dataDir: join(dir, 'data'),
  }
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    backend: 'fake',
    mcpLaunch: () => launch,
  })
  try {
    const made = (await kernel.admin('tokens.create', [{ name: 'Claude', kind, scopes: ['view'], ttlMs: null }])) as { mcp?: unknown }
    expect(made.mcp).toEqual(withLaunch ? launch : undefined)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each([
  ['no backend is named', {}, false],
  ['another backend is named', { backend: 'moss' }, false],
  ['it is named', { backend: 'fake' }, true],
])('comes with the demo backend only when it is named to use: %s', async (_, named, loaded) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    builtInPlugins: join(dir, 'plugins'),
    version: '1.2.3',
    ...named,
  })
  try {
    const plugins = (await kernel.session()).plugins.plugins.map((p) => p.id)
    expect(plugins.includes('picreation.fake-backend')).toBe(loaded)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('keeps the agent preferences saved, and refuses a prompt while no provider is logged in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const options = { dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', backend: 'fake' }
  const agent = {
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    effort: 'high' as const,
    turnCap: { amount: 2, currency: 'USD' as const },
  }
  const kernel = await createKernel(options)
  try {
    await kernel.savePreferences({ ...(await kernel.session()).preferences, agent })
    await expect(kernel.agentPrompt('把这组图都换成夜景')).rejects.toThrow('先在设置里登录一个模型提供方')
  } finally {
    await kernel.close()
  }
  const again = await createKernel(options)
  try {
    expect((await again.session()).preferences.agent).toEqual(agent)
  } finally {
    await again.close()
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

it('reads the ledger of the project it opens only once the session before has closed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', backend: 'fake' })
  try {
    const order: string[] = []
    const { close } = Session.prototype
    const { open } = Ledger
    vi.spyOn(Session.prototype, 'close').mockImplementation(async function (this: Session, ...args) {
      await close.apply(this, args)
      order.push('closed')
    })
    vi.spyOn(Ledger, 'open').mockImplementation((...args) => {
      order.push('read')
      return open(...args)
    })
    // Read earlier, it would miss what the runs of that session spent as they stopped, when the project is the same.
    await kernel.openProject(join(dir, 'a'))
    expect(order).toEqual(['closed', 'read'])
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

/**
 * A kernel with one plugin, test.envs, that declares the Python environment `torch`; `prepare` is given its data folder
 * before it starts.
 */
async function withEnvs(test: (kernel: Kernel, data: string) => Promise<void>, prepare: (data: string) => Promise<void> = async () => {}) {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const env = { id: 'torch', name: 'Torch 运行环境', project: 'python', python: '3.12', torch: true }
  const manifest = {
    schemaVersion: 2,
    id: 'test.envs',
    version: '0.1.0',
    name: 'Envs',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    contributes: { pythonEnvs: [env] },
  }
  // Installed rather than in a `--plugins` folder, as only an installed plugin can be uninstalled.
  const plugin = join(dir, 'data/installed-plugins/test.envs')
  await cp(fileURLToPath(new URL('../test/fixtures/envs', import.meta.url)), join(plugin, 'python'), { recursive: true })
  await writeFile(join(plugin, 'manifest.json'), JSON.stringify(manifest))
  await prepare(join(dir, 'data'))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    backend: 'fake',
  })
  try {
    await test(kernel, join(dir, 'data'))
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
}

it('lists the Python environments a plugin declares, built from its lock', () =>
  withEnvs(async (kernel) => {
    await vi.waitFor(async () =>
      expect((await kernel.session()).envs).toEqual([
        { plugin: 'test.envs', id: 'torch', name: 'Torch 运行环境', state: 'absent', previous: false },
      ]),
    )
  }))

it('deletes the Python environments of a plugin it uninstalls', () =>
  withEnvs(
    async (kernel, data) => {
      await vi.waitFor(async () => expect((await kernel.session()).envs).toMatchObject([{ state: 'outdated' }]))
      await kernel.removePlugin('test.envs')
      expect(await readdir(join(data, 'envs'))).toEqual([])
      await vi.waitFor(async () => expect((await kernel.session()).envs).toEqual([]))
    },
    async (data) => {
      // An environment built earlier, from a lock the plugin has moved on from.
      const built = join(data, 'envs/test.envs/torch-0123456789ab')
      await mkdir(built, { recursive: true })
      const marker = { key: 'k', lock: 'old', extra: null, python: '3.12', interpreter: process.execPath }
      await writeFile(join(built, 'picreation.json'), JSON.stringify(marker))
      await writeFile(join(data, 'envs/test.envs/torch.json'), JSON.stringify({ active: 'torch-0123456789ab' }))
    },
  ))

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

it('renames a project that is not open in its own file, and leaves the open one as it is', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', backend: 'fake' })
  try {
    const first = (await kernel.session()).project.dir
    await kernel.newProject()
    await kernel.renameProject('海边', first)
    const listed = await kernel.listProjects()
    expect(listed.find((p) => p.dir === first)?.name).toBe('海边')
    expect(listed.find((p) => p.open)?.name).toBe('未命名项目 2')
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each<[string, (kernel: Kernel, dir: string) => Promise<unknown>]>([
  ['renaming', (kernel, dir) => kernel.renameProject('海边', dir)],
  ['exporting', (kernel, dir) => kernel.exportProject({ folder: dir, dir })],
])('refuses %s a folder that holds no project, and makes none there', async (_, call) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', backend: 'fake' })
  try {
    const empty = join(dir, 'empty')
    await mkdir(empty)
    await expect(call(kernel, empty)).rejects.toMatchObject({ code: 'not-found' })
    expect(await readdir(empty)).toEqual([])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

describe('unused files', () => {
  let dir = ''
  let kernel: Kernel
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', backend: 'fake' })
  })
  afterEach(async () => {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })

  /** Bytes the project takes for a PNG, told apart by `shade`. */
  const png = (shade: number) => Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, shade)

  async function pictureOf(asset: string): Promise<string> {
    const params = { name: '灯塔', recipe: null, results: [{ asset, width: 1, height: 1 }], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }
  const remove = (id: string) => kernel.execute({ command: 'node.delete', args: { ids: [id] } })

  it('moves only the files nothing uses to the trash, and brings them back byte for byte', async () => {
    const [shown, shared, loose] = await Promise.all([1, 2, 3].map((n) => kernel.importImage(png(n))))
    await pictureOf(shown!)
    const sharedOnly = await pictureOf(shared!)
    await kernel.createShare([{ node: sharedOnly }], '分享')
    await remove(sharedOnly)
    const assets = dirname(kernel.assetPath(shown!)!)
    // A write cut short leaves its temporary file; one being written now is younger than an hour.
    await writeFile(join(assets, 'stale.tmp'), 'x')
    await utimes(join(assets, 'stale.tmp'), new Date(Date.now() - 2 * 60 * 60 * 1000), new Date(Date.now() - 2 * 60 * 60 * 1000))
    await writeFile(join(assets, 'fresh.tmp'), 'x')

    expect(await kernel.unusedFiles()).toEqual({ count: 2, bytes: png(3).length + 1 })
    const { batch } = await kernel.cleanUnused()
    expect((await readdir(assets)).sort()).toEqual(['fresh.tmp', shared, shown].sort())
    expect((await readdir(join(dirname(assets), 'trash', batch!))).sort()).toEqual([loose, 'stale.tmp'].sort())

    await kernel.restoreUnused(batch!)
    expect(await readFile(join(assets, loose!))).toEqual(Buffer.from(png(3)))
    expect(await readdir(join(dirname(assets), 'trash'))).toEqual([])
  })

  it('brings a trashed file back when an undone deletion needs it', async () => {
    const asset = await kernel.importImage(png(1))
    const assets = dirname(kernel.assetPath(asset)!)
    await remove(await pictureOf(asset))
    expect(await kernel.cleanUnused()).toMatchObject({ count: 1 })
    expect(await readdir(assets)).toEqual([])
    await kernel.undo()
    expect(await readFile(kernel.assetPath(asset)!)).toEqual(Buffer.from(png(1)))
  })

  it("copies a picture pasted from another project out of that project's trash", async () => {
    const bytes = png(9)
    const asset = `${createHash('sha256').update(bytes).digest('hex')}.png`
    const other = join(dir, 'other')
    await mkdir(join(other, 'trash', '20261101000000'), { recursive: true })
    await writeFile(join(other, 'trash', '20261101000000', asset), bytes)
    expect(await kernel.adoptAssets(other, [asset])).toEqual([])
    expect(await readFile(kernel.assetPath(asset)!)).toEqual(Buffer.from(bytes))
  })
})

describe('a plugin command', () => {
  /** Resolves once plugin test.notes runs. */
  const notesRunning = (kernel: Kernel) =>
    new Promise<void>((resolve) =>
      kernel.on('plugins', ({ plugins }) => {
        if (plugins.some((p) => p.id === 'test.notes' && p.state === 'active')) resolve()
      }),
    )

  /**
   * A kernel with plugin test.notes, whose command addNote adds a node and addPair adds two; resolves once the plugin
   * runs. Command start adds a node and another once command release has run.
   */
  async function withNotes(dir: string) {
    const manifest = {
      schemaVersion: 2,
      id: 'test.notes',
      version: '0.1.0',
      name: 'Notes',
      engines: { '@picreation/plugin-api': `^${API_VERSION}` },
      host: 'host.mjs',
      capabilities: { project: { access: 'write', reason: '添加便签' } },
      contributes: {
        commands: [
          { id: 'addNote', title: '添加便签', effect: 'edit' },
          { id: 'addPair', title: '添加两张便签', effect: 'edit' },
          { id: 'start', title: '先添加一张便签', effect: 'edit' },
          { id: 'release', title: '再添加一张便签', effect: 'edit' },
        ],
      },
    }
    const host = `export function activate(context) {
      const note = () => context.document.execute('node.create', { type: 'note', position: { x: 0, y: 0 }, params: {} })
      context.commands.register('addNote', note)
      context.commands.register('addPair', async () => { await note(); await note() })
      let release
      const later = new Promise((resolve) => { release = resolve })
      context.commands.register('start', async () => { await note(); later.then(note) })
      context.commands.register('release', () => release())
    }`
    await mkdir(join(dir, 'plugins/notes'), { recursive: true })
    await writeFile(join(dir, 'plugins/notes/manifest.json'), JSON.stringify(manifest))
    await writeFile(join(dir, 'plugins/notes/host.mjs'), host)
    const kernel = await createKernel({
      dataDir: join(dir, 'data'),
      projectsDir: join(dir, 'projects'),
      pluginDirs: [join(dir, 'plugins')],
      version: '1.2.3',
      backend: 'fake',
    })
    await notesRunning(kernel)
    return kernel
  }

  it('undoes what one run of it edits as one step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const kernel = await withNotes(dir)
    try {
      await kernel.runPluginCommand('test.notes.addPair')
      expect(Object.keys((await kernel.session()).document.nodes)).toHaveLength(2)
      await kernel.undo()
      expect((await kernel.session()).document.nodes).toEqual({})
    } finally {
      await kernel.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps a run after its plugin was turned off and on out of the step of a run before', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const kernel = await withNotes(dir)
    try {
      await kernel.runPluginCommand('test.notes.addNote')
      await kernel.enablePlugin('test.notes', false)
      const running = notesRunning(kernel)
      await kernel.enablePlugin('test.notes', true)
      await running
      await kernel.runPluginCommand('test.notes.addNote')
      await kernel.undo()
      expect(Object.keys((await kernel.session()).document.nodes)).toHaveLength(1)
    } finally {
      await kernel.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps an edit made after its run has ended out of the step of that run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const kernel = await withNotes(dir)
    try {
      await kernel.runPluginCommand('test.notes.start')
      const late = new Promise<void>((resolve) => kernel.on('update', () => resolve()))
      await kernel.runPluginCommand('test.notes.release')
      await late
      expect(Object.keys((await kernel.session()).document.nodes)).toHaveLength(2)
      await kernel.undo()
      expect(Object.keys((await kernel.session()).document.nodes)).toHaveLength(1)
    } finally {
      await kernel.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('records the edits its handler makes under the plugin', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const kernel = await withNotes(dir)
    try {
      const actors: string[] = []
      kernel.on('update', ({ broadcast }) => actors.push(broadcast.actor))
      await expect(kernel.runPluginCommand('test.notes.addNote')).resolves.toMatchObject({ id: expect.any(String) })
      expect(actors).toEqual(['plugin:test.notes'])
    } finally {
      await kernel.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('is refused while its plugin is off', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const kernel = await withNotes(dir)
    try {
      await kernel.enablePlugin('test.notes', false)
      await expect(kernel.runPluginCommand('test.notes.addNote')).rejects.toMatchObject({ code: 'refused' })
    } finally {
      await kernel.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
