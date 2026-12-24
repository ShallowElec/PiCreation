import { createHash } from 'node:crypto'
import { access, chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, getCurrentTools, type FauxResponseStep } from '@picreation/agent/testing'
import { API_VERSION, type ModelRef } from '@picreation/plugin-api'
import { FORMAT } from './formats'
import type { ShellMessage } from './cli'
import { fakeComfy } from '../../../plugins/backend-comfyui/test/fakeComfy.ts'
import { feedbackProject } from './feedbackHttp'
import { GatewayLink } from './gatewayLink'
import { createKernel, type Kernel } from './kernel'
import { KeptRuns, type KeptRun } from './keptRuns'
import { Ledger } from './ledger'
import { LOCK } from './lock'
import { Project } from './project'
import { ModelLibrary } from './modelLibrary'
import { Session } from './session'
import { Shares } from './shares'
import type { Channel, Session as SessionInfo } from './shared/api'
import { defaultRecipe, fitRecipe, IMAGE, readImage, type ImageParams } from './shared/image'
import { NAMING } from './shared/delivery'
import { currentValues, fieldPatch } from './shared/modelFields'
import { defaultSettings } from './shared/prefs'
import { newPictureRecipe } from './shared/standing'
import type { Person } from './workspace'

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
    fakeBackend: true,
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

it('starts without the large temporary files that a killed kernel left, and keeps what else is in their folder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const temp = join(dir, 'data', 'temp')
  await mkdir(join(temp, 'picreation-media-left'), { recursive: true })
  await mkdir(join(temp, 'film-Berlin'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
  try {
    expect(await readdir(temp)).toEqual(['film-Berlin'])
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
    command: '/opt/node/bin/node',
    args: ['/opt/kernel/dist/cli.js'],
    dataDir: join(dir, 'data'),
  }
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    fakeBackend: true,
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

it('leaves the notice of a project that would not open for the page, after the shell asked what is under way', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  // A file where the project's folder should be.
  const last = join(dir, 'gone')
  await writeFile(last, '')
  await mkdir(join(dir, 'data'))
  await writeFile(join(dir, 'data', 'prefs.json'), JSON.stringify({ lastProject: last }))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
  try {
    expect(await kernel.admin('work', [])).toEqual({ runs: [], turns: 0, film: null, downloads: [] })
    expect((await kernel.session()).notice).toContain('无法打开上次的项目「gone」')
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each([
  ['it is not asked for', {}, false],
  ['it is asked for', { fakeBackend: true }, true],
])('comes with the demo backend only when %s', async (_, named, loaded) => {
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

it('has no main backend: a backend named moss that has not reported holds back no other, and a run goes where its model is', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  /** A plugin of backend `id`, which registers it with `register` as the body of its activate. */
  const plugin = async (id: string, register: string) => {
    const manifest = {
      schemaVersion: 2,
      id: `test.${id}`,
      version: '0.1.0',
      name: id,
      engines: { '@picreation/plugin-api': `^${API_VERSION}` },
      host: 'host.mjs',
      contributes: { backends: [{ id, name: id }] },
    }
    await mkdir(join(dir, 'plugins', id), { recursive: true })
    await writeFile(join(dir, 'plugins', id, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(dir, 'plugins', id, 'host.mjs'), `export function activate(context) { ${register} }`)
  }
  await plugin('moss', '')
  await plugin(
    'cloud',
    `context.backends.register({
      id: 'cloud',
      catalog: () => ({ ready: true, cloud: true, models: [{ id: 'c', name: 'C', tiers: ['high'] }], capabilities: ['text-to-image'],
        vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
      onCatalog: () => () => {},
      check: async () => ({ ok: true, cost: { amount: 0.04, currency: 'USD' } }),
      generate: async () => { throw new Error('不出图') },
    })`,
  )
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
  })
  try {
    const { backend } = await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.length > 0 && !backend.starting)
    expect(backend.models.map((m) => [m.id, m.backend])).toEqual([['cloud:cloud:c', 'cloud']])
    expect(backend.backends.find((b) => b.id === 'moss')?.problem).toBe('插件没有提供这个引擎')
    const recipe = newPictureRecipe(defaultSettings([]), backend, '灯塔')
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    expect(await kernel.check((outcome.result as { id: string }).id)).toEqual({ ok: true, cost: { amount: 0.04, currency: 'USD' } })
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('is not starting for ever when a plugin declares a backend but has no code to run it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const manifest = {
    schemaVersion: 2,
    id: 'test.disk',
    version: '0.1.0',
    name: 'disk',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    contributes: { backends: [{ id: 'disk', name: 'disk' }] },
  }
  await mkdir(join(dir, 'plugins', 'disk'), { recursive: true })
  await writeFile(join(dir, 'plugins', 'disk', 'manifest.json'), JSON.stringify(manifest))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
  })
  try {
    const { backend } = await sessionOnce(kernel, 'backend', ({ backend }) => !backend.starting)
    expect(backend.backends.map((b) => [b.id, b.problem])).toEqual([['disk', '插件没有可运行的代码']])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('keeps the agent preferences saved, and refuses a prompt while no provider is logged in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const options = { dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true }
  const agent = {
    provider: 'anthropic',
    model: 'claude-opus-5-5',
    effort: 'high' as const,
    turnCap: { amount: 2, currency: 'USD' as const },
  }
  const kernel = await createKernel(options)
  try {
    await kernel.savePreferences({ ...(await kernel.session()).preferences, agent })
    await expect(kernel.agentPrompt('把这组图都换成夜景')).rejects.toThrow('先在「设置 › Agent」中登录模型提供商')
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

it.each([
  ['offers remote machines when the person never chose', {}, true],
  ['keeps remote machines off when the person turned them off', { remoteMachines: false }, false],
])('%s', async (_, preferences, offered) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  await mkdir(join(dir, 'data'), { recursive: true })
  await writeFile(join(dir, 'data', 'prefs.json'), JSON.stringify({ preferences }))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  try {
    await expect(kernel.machinesList())[offered ? 'resolves' : 'rejects'].toMatchObject(offered ? {} : { code: 'refused' })
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('closes a different session for each of two project switches that overlap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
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
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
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

it('on a server, the owner’s spend outside runs leaves out a member’s chat, as their spend in all does', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    principalHeader: true,
  })
  try {
    const project = join(dir, 'projects', 'a')
    const chat = {
      at: 1,
      actor: 'user:m',
      account: 'm',
      kind: 'llm',
      title: '对话',
      cost: [{ amount: 0.01, currency: 'USD' }],
      estimated: true,
    }
    await mkdir(join(project, 'agent'), { recursive: true })
    await writeFile(join(project, 'agent', 'ledger.jsonl'), `${JSON.stringify(chat)}\n`)
    await kernel.openProject(project)
    const member = { id: 'm1', name: '成员', kind: 'person', scopes: ['view'], account: 'm', createdAt: 0, expiresAt: null }
    const theirs = (await kernel.dispatch('session', [], { principal: member as never })) as SessionInfo
    const { llmSpent, spent } = await kernel.session()
    expect({ owner: { llmSpent, spent }, member: theirs.llmSpent }).toEqual({
      owner: { llmSpent: [], spent: [] },
      member: [{ amount: 0.01, currency: 'USD' }],
    })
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
  // Weights make it a model; a folder of configs alone is a bundle that lends them, of no kind of its own.
  await mkdir(join(dir, 'data/models/mochi-1/transformer'), { recursive: true })
  await writeFile(join(dir, 'data/models/mochi-1/transformer/model.safetensors'), 'weights')
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
    fakeBackend: true,
  })
  try {
    const { models } = await sessionOnce(kernel, 'models', ({ models }) => models.models.some((m) => m.architecture === 'mochi'))
    expect(models.models.find((m) => m.architecture === 'mochi')).toMatchObject({
      path: join(dir, 'data/models/mochi-1'),
      kind: 'video',
      format: 'folder',
    })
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
    fakeBackend: true,
  })
  try {
    const { models } = await sessionOnce(kernel, 'models', ({ models }) => models.found.some((f) => f.tool === 'Tool'))
    expect(models.found.find((f) => f.tool === 'Tool')?.path).toBe(join(dir, 'tool/models'))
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
    fakeBackend: true,
  })
  try {
    await test(kernel, join(dir, 'data'))
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * Resolves with `kernel`'s session once `ok` holds of it, looking now and each time `channel` tells of a change:
 * `createKernel` resolves without waiting for the plugins to start or the library's first scan to end, so on a busy
 * machine they can have told before the test listens, or only after.
 */
function sessionOnce(kernel: Kernel, channel: Channel, ok: (session: SessionInfo) => boolean): Promise<SessionInfo> {
  return new Promise((resolve, reject) => {
    const check = () =>
      kernel.session().then((session) => {
        if (!ok(session)) return
        off()
        resolve(session)
      }, reject)
    const off = kernel.on(channel, () => void check())
    void check()
  })
}

it('lists the Python environments a plugin declares, built from its lock', () =>
  withEnvs(async (kernel) => {
    expect((await sessionOnce(kernel, 'envs', ({ envs }) => envs.length > 0)).envs).toEqual([
      { plugin: 'test.envs', id: 'torch', name: 'Torch 运行环境', state: 'absent', previous: false },
    ])
  }))

it('deletes the Python environments of a plugin it uninstalls', () =>
  withEnvs(
    async (kernel, data) => {
      await sessionOnce(kernel, 'envs', ({ envs }) => envs.some((env) => env.state === 'outdated'))
      await kernel.removePlugin('test.envs')
      expect(await readdir(join(data, 'envs'))).toEqual([])
      await sessionOnce(kernel, 'envs', ({ envs }) => envs.length === 0)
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
    createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version, fakeBackend: true })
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
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  // A text, which the older format holds too, so the project goes down without anything dropped.
  const text = { command: 'node.create', args: { type: 'text', position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '' } } }
  try {
    let taken: { dir: string }[] = []
    try {
      await kernel.execute(text)
      taken = (await kernel.admin('projects.downgrade', [{ to: FORMAT - 1 }])) as { dir: string }[]
      await expect(kernel.execute(text)).rejects.toThrow('没有打开的项目')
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

it('goes on with a project that could not close, and lets go of it as the app stops all the same', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  const text = { command: 'node.create', args: { type: 'text', position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '' } } }
  try {
    const project = join(dir, 'projects', 'a')
    await kernel.openProject(project)
    vi.spyOn(Session.prototype, 'close').mockRejectedValue(new Error('磁盘已满'))
    await expect(kernel.admin('projects.downgrade', [{ to: FORMAT - 1 }])).rejects.toThrow('磁盘已满')
    expect(await kernel.execute(text)).toMatchObject({ ok: true })
    await kernel.close()
    await expect(access(join(project, LOCK))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('opens the project a server gives it, and no other', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const project = join(dir, 'projects', '海边')
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), project, version: '1.2.3' })
  try {
    expect((await kernel.session()).project).toEqual({ name: '海边', dir: project })
    await expect(kernel.newProject()).rejects.toThrow('每个项目在自己的页面里打开')
    await expect(kernel.openProject(join(dir, 'projects', '山间'))).rejects.toThrow('每个项目在自己的页面里打开')
    expect((await kernel.session()).project.dir).toBe(project)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('tells a server how many runs are under way each time the number changes', { timeout: 20_000 }, async () => {
  vi.stubEnv('PICREATION_MOCK_STEP_MS', '40')
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
  const busyChanged = vi.fn()
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
    fakeBackend: true,
    busyChanged,
  })
  try {
    const { backend } = await sessionOnce(kernel, 'backend', ({ backend }) => backend.backends.some((x) => x.ready))
    // A video, whose 30 steps leave time to see it running.
    const base = defaultRecipe({ model: '', tier: '', width: 320, height: 180, count: 1 }, backend, '海浪')
    const recipe = fitRecipe({ ...base, output: 'video', duration: 2, fps: 8 }, backend)
    const params: ImageParams = { name: '海浪', recipe, results: [], current: 0, size: 260, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    const id = (outcome.result as { id: string }).id
    const running = new Promise<void>((resolve) => kernel.on('runs', (runs) => runs.some((r) => r.state === 'running') && resolve()))
    await kernel.run([id])
    await running
    const ended = new Promise<void>((resolve) => kernel.on('runs', (runs) => runs.length === 0 && resolve()))
    await kernel.cancel(id)
    await ended
    expect(busyChanged.mock.calls).toEqual([[{ runs: 1, turns: 0, films: 0 }], [{ runs: 0, turns: 0, films: 0 }]])
  } finally {
    await kernel.close()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

/**
 * A server's gateway as a project kernel it started hears it, keeping `people`; `push` tells the kernel what another of
 * the server's kernels changed.
 */
function gatewayOf(people: Map<string, Person>) {
  const listeners: ((message: ShellMessage) => void)[] = []
  const push = (message: ShellMessage) => {
    for (const listener of listeners) listener(message)
  }
  const link = new GatewayLink(
    (report) => {
      if (report.type !== 'ask') return
      const { ask } = report
      const value =
        ask.op === 'person' ? (people.get(ask.account) ?? {}) : ask.op === 'patch' ? { ...people.get(ask.account), ...ask.patch } : null
      queueMicrotask(() => push({ type: 'answer', id: report.id, value }))
    },
    (listener) => listeners.push(listener),
  )
  return { link, push }
}

/** A picture of model `m` in a new project `project` whose run the app closed on, kept as `kept` says, for the next start. */
async function keptOver(dir: string, project: string, kept: Omit<KeptRun, 'job'>): Promise<string> {
  const options = { dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), project, version: '1.2.3' }
  const first = await createKernel(options)
  const catalog = {
    models: [{ id: 'm', name: 'M', tiers: ['high'] }],
    capabilities: ['text-to-image' as const],
    samplers: ['euler'],
    schedulers: [],
    controls: [],
  }
  const recipe = defaultRecipe({ model: 'm', tier: 'high', width: 512, height: 512, count: 1 }, catalog, '灯塔')
  const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
  const outcome = await first.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  await first.close()
  if (!outcome.ok) throw new Error(outcome.message)
  const node = (outcome.result as { id: string }).id
  const file = join(dir, 'data', 'runs', `${createHash('sha256').update(project).digest('hex').slice(0, 16)}.json`)
  await writeFile(file, JSON.stringify([{ job: { node, recipe, inputs: [] }, ...kept }]))
  return node
}

it('on a server, goes on with a member’s kept run where they chose to run its model, before any page of theirs opens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const project = join(dir, 'projects', '海边')
  const node = await keptOver(dir, project, {
    results: [],
    index: 0,
    state: { job: 7 },
    origin: { actor: 'user:m', account: 'm' },
    sent: true,
  })
  // Two engines that offer model m, each saying it was the one asked to finish the run. Registered a first, so a run
  // placed by no one's choice never goes to b: it takes a alone, or finds both and asks for a choice.
  const manifest = {
    schemaVersion: 2,
    id: 'test.engines',
    version: '0.1.0',
    name: 'engines',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: { backends: ['a', 'b'].map((id) => ({ id, name: id })) },
  }
  await mkdir(join(dir, 'plugins', 'engines'), { recursive: true })
  await writeFile(join(dir, 'plugins', 'engines', 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(dir, 'plugins', 'engines', 'host.mjs'),
    `export function activate(context) {
      for (const id of ['a', 'b'])
        context.backends.register({
          id,
          catalog: () => ({ ready: true, models: [{ id: 'm', name: 'M', tiers: ['high'] }], capabilities: ['text-to-image'],
            vaes: [], loras: [], samplers: ['euler'], schedulers: [], controls: [] }),
          onCatalog: () => () => {},
          check: async () => ({ ok: true }),
          generate: async () => { throw new Error(id + ' 从头生成') },
          resume: async () => { throw new Error(id + ' 接着生成') },
        })
    }`,
  )
  const { link } = gatewayOf(new Map([['m', { runsOn: { m: 'b' } }]]))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    project,
    version: '1.2.3',
    principalHeader: true,
    gateway: link,
  })
  try {
    const { runs } = await sessionOnce(kernel, 'runs', ({ runs }) => runs.some((r) => r.node === node && r.state === 'failed'))
    expect(runs.find((r) => r.node === node)).toMatchObject({ state: 'failed', message: expect.stringContaining('b 接着生成') })
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('on a server, places a member’s models as they last chose at another of the server’s kernels', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const { link, push } = gatewayOf(new Map([['m', { runsOn: { m: 'a' } }]]))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    principalHeader: true,
    gateway: link,
  })
  try {
    const member = { id: 'm1', name: '成员', kind: 'person', scopes: ['view'], account: 'm', createdAt: 0, expiresAt: null }
    const runsOn = async () => ((await kernel.dispatch('session', [], { principal: member as never })) as SessionInfo).backend.runsOn
    await kernel.loadPerson('m')
    expect(await runsOn()).toEqual({ m: 'a' })
    const told = new Promise<void>((resolve) => kernel.on('person', () => resolve()))
    push({ type: 'person', account: 'm', person: { runsOn: { m: 'b' } } })
    await told
    expect(await runsOn()).toEqual({ m: 'b' })
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('tells a server no run is under way while its only runs are held from before a restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const project = join(dir, 'projects', '海边')
  const node = await keptOver(dir, project, { results: [], index: 0 })
  const busyChanged = vi.fn()
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    project,
    version: '1.2.3',
    busyChanged,
  })
  try {
    const { runs } = await kernel.session()
    expect({ runs: runs.map((r) => [r.node, r.state === 'queued' && r.paused]), busy: busyChanged.mock.calls }).toEqual({
      runs: [[node, true]],
      busy: [],
    })
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('tells a server the ids of its share links once its project is open and each time one is made or revoked', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const sharesChanged = vi.fn()
  const project = join(dir, 'projects', '海边')
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    project,
    version: '1.2.3',
    sharesChanged,
  })
  try {
    const asset = await kernel.importImage(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
    const params = { name: '灯塔', recipe: null, results: [{ asset, width: 1, height: 1 }], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    const share = await kernel.createShare([{ node: (outcome.result as { id: string }).id }], '分享')
    // A visit changes the share, not which shares there are.
    await kernel.share(share.id, share.key)?.visit()
    await kernel.revokeShare(share.id)
    expect(sharesChanged.mock.calls).toEqual([[[]], [[share.id]], [[]]])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('renames a project that is not open in its own file, and leaves the open one as it is', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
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

it('has what 素材库 keeps of a project lead to where it was moved, at the next start if the app stopped in between', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const open = () => createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  let kernel = await open()
  const kept: string[] = []
  /** The folders of the projects that those lead to. */
  const leads = async () => {
    const projects = await kernel.listProjects()
    const keys = (await kernel.readMaterials(kept)).map((material) => material.sources[0]?.project?.key)
    return keys.map((key) => projects.find((project) => project.key === key)?.dir)
  }
  try {
    for (const name of ['海', '灯塔']) {
      await kernel.newProject()
      const { key } = (await kernel.listProjects()).find((project) => project.open)!
      const path = join(dir, `${name}.png`)
      await writeFile(path, `\x89PNG${name}`, 'latin1')
      const [added] = await kernel.addMaterials([{ path, how: 'result', project: { key, name, node: 'a' } }])
      kept.push((added as { id: string }).id)
    }
    const [first, second] = (await leads()) as [string, string]
    const bigger = join(dir, 'bigger')
    await kernel.newProject()
    await kernel.relocateProjects([first], bigger)
    expect(await leads()).toEqual([join(bigger, basename(first)), second])
    const stopped = vi.spyOn(Shares.prototype, 'move').mockRejectedValueOnce(new Error('stopped'))
    await expect(kernel.relocateProjects([second], bigger)).rejects.toThrow('stopped')
    stopped.mockRestore()
    await kernel.close()
    kernel = await open()
    expect(await leads()).toEqual([first, second].map((at) => join(bigger, basename(at))))
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('takes the failures kept for a project along when it moves to another folder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const dataDir = join(dir, 'data')
  const kernel = await createKernel({ dataDir, projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  try {
    const before = (await kernel.session()).project.dir
    const params: ImageParams = { name: '灯塔', recipe: null, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    const node = (outcome.result as { id: string }).id
    await kernel.newProject()
    // As a run of the picture failed before the project was closed.
    const kept = await KeptRuns.open(KeptRuns.fileOf(dataDir, before), (error) => {
      throw error
    })
    await kept.fail([{ node, kind: 'generate', message: '显存不足' }])
    const [moved] = await kernel.relocateProjects([before], join(dir, 'bigger'))
    await kernel.openProject(moved?.to ?? '')
    expect((await kernel.session()).runs).toEqual([{ node, state: 'failed', kind: 'generate', message: '显存不足' }])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('recovers a same-disk rename interrupted before its shares and kept runs followed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const dataDir = join(dir, 'data')
  let kernel = await createKernel({ dataDir, projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  try {
    const before = (await kernel.session()).project.dir
    const asset = await kernel.importImage(Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
    const params: ImageParams = {
      name: '灯塔',
      recipe: null,
      results: [{ asset, width: 1, height: 1 }],
      current: 0,
      size: 100,
      steps: [],
      outputs: {},
    }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    const node = (outcome.result as { id: string }).id
    const share = await kernel.createShare([{ node }], '分享')
    const kept = await KeptRuns.open(KeptRuns.fileOf(dataDir, before), (error) => {
      throw error
    })
    await kept.fail([{ node, kind: 'generate', message: '显存不足' }])
    await kernel.newProject()
    const stopped = vi.spyOn(Shares.prototype, 'move').mockRejectedValueOnce(new Error('stopped'))
    await expect(kernel.relocateProjects([before], join(dir, 'bigger'))).rejects.toThrow('stopped')
    stopped.mockRestore()
    await kernel.close()
    kernel = await createKernel({ dataDir, projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
    const moved = join(dir, 'bigger', basename(before))
    expect((await kernel.listProjects()).map((project) => project.dir)).toContain(moved)
    await kernel.openProject(moved)
    expect([(await kernel.listShares()).map((item) => item.id), (await kernel.session()).runs]).toEqual([
      [share.id],
      [{ node, state: 'failed', kind: 'generate', message: '显存不足' }],
    ])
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
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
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
    kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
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

  it("copies a picture pasted from another of the person's projects out of that project's trash", async () => {
    const bytes = png(9)
    const asset = `${createHash('sha256').update(bytes).digest('hex')}.png`
    const other = join(dir, 'projects', 'other')
    await mkdir(join(other, 'trash', '20261101000000'), { recursive: true })
    await writeFile(join(other, 'trash', '20261101000000', asset), bytes)
    expect(await kernel.adoptAssets([asset])).toEqual([])
    expect(await readFile(kernel.assetPath(asset)!)).toEqual(Buffer.from(bytes))
  })

  it('brings a pasted video over from another project', async () => {
    // An MP4's first box: its size, then `ftyp`.
    const bytes = Uint8Array.of(0, 0, 0, 0x18, ...Buffer.from('ftypisom'), 0, 0, 2, 0)
    const asset = `${createHash('sha256').update(bytes).digest('hex')}.mp4`
    await mkdir(join(dir, 'projects', 'clips', 'assets'), { recursive: true })
    await writeFile(join(dir, 'projects', 'clips', 'assets', asset), bytes)
    expect(await kernel.adoptAssets([asset])).toEqual([])
    expect(await readFile(kernel.assetPath(asset)!)).toEqual(Buffer.from(bytes))
  })

  it('a pasted card brings its workflow source', async () => {
    const text = JSON.stringify({ kind: 'fake-workflow', prompt: '灯塔', fields: {} })
    const asset = `${createHash('sha256').update(text).digest('hex')}.json`
    await mkdir(join(dir, 'projects', 'flows', 'assets'), { recursive: true })
    await writeFile(join(dir, 'projects', 'flows', 'assets', asset), text)
    expect(await kernel.adoptAssets([asset])).toEqual([])
    expect(await readFile(kernel.assetPath(asset)!, 'utf8')).toBe(text)
  })

  it('counts a pasted picture as missing when the file under its name is not it', async () => {
    const asset = `${createHash('sha256').update(png(7)).digest('hex')}.png`
    await mkdir(join(dir, 'projects', 'changed', 'assets'), { recursive: true })
    await writeFile(join(dir, 'projects', 'changed', 'assets', asset), png(6))
    expect(await kernel.adoptAssets([asset])).toEqual([asset])
  })

  it('finds a pasted picture past a project it cannot read', async () => {
    const bytes = png(5)
    const asset = `${createHash('sha256').update(bytes).digest('hex')}.png`
    const locked = join(dir, 'projects', 'locked', 'assets')
    await mkdir(locked, { recursive: true })
    await mkdir(join(dir, 'projects', 'open', 'assets'), { recursive: true })
    await writeFile(join(dir, 'projects', 'open', 'assets', asset), bytes)
    await chmod(locked, 0)
    // One found nowhere keeps the search going through every project, the locked one too, whatever order they come in.
    const absent = `${'0'.repeat(64)}.png`
    try {
      expect(await kernel.adoptAssets([asset, absent])).toEqual([absent])
    } finally {
      await chmod(locked, 0o755)
    }
  })
})

describe('a recipe’s workflow source', () => {
  let dir = ''
  let kernel: Kernel
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  })
  afterEach(async () => {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })

  const text = JSON.stringify({ kind: 'fake-workflow', prompt: '灯塔', fields: {} })
  /** The workflow file the open project holds, brought over from another project as a paste brings it. */
  const held = `${createHash('sha256').update(text).digest('hex')}.json`
  const catalog = { models: [], capabilities: ['text-to-image' as const], samplers: [], schedulers: [], controls: [] }

  it.each([
    [
      'a file the project lacks',
      `${'0'.repeat(64)}.json`,
      'flow',
      { code: 'invalid', message: '这个项目里没有参数的来源文件，请重新拖入这个工作流' },
    ],
    ['a file read for another model', held, 'other', { code: 'invalid', message: '参数的来源文件属于另一个模型，请重新拖入这个工作流' }],
    ['a file the project holds for its model', held, 'flow', { ok: true }],
  ])('a page’s new card names as its source only a file the project holds for its model: %s', async (_, asset, model, expected) => {
    await mkdir(join(dir, 'projects', 'flows', 'assets'), { recursive: true })
    await writeFile(join(dir, 'projects', 'flows', 'assets', held), text)
    expect(await kernel.adoptAssets([held])).toEqual([])
    const base = defaultRecipe({ model: 'flow', tier: 'high', width: 512, height: 512, count: 1 }, catalog, '灯塔')
    const recipe = { ...base, source: { model, plugin: 'acme.flow', asset } }
    const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const answer = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } }).then(
      ({ ok }) => ({ ok }),
      ({ code, message }: { code: string; message: string }) => ({ code, message }),
    )
    expect(answer).toEqual(expected)
  })
})

describe('a picture waiting on the models it names', () => {
  /** A reproduced picture's refs, by the names an example gave its model and LoRA. */
  const refs: ModelRef[] = [
    { kind: 'model', name: 'Base' },
    { kind: 'lora', name: 'Ink', strength: 0.7 },
  ]

  /**
   * A kernel whose backend offers model Base and LoRA Ink once its plugin's command land has run, as once their files
   * have downloaded; resolves once the plugin runs.
   */
  async function withLanding(dir: string, code?: string) {
    const manifest = {
      schemaVersion: 2,
      id: 'test.lands',
      version: '0.1.0',
      name: 'Lands',
      engines: { '@picreation/plugin-api': `^${API_VERSION}` },
      host: 'host.mjs',
      contributes: { backends: [{ id: 'lands', name: 'Lands' }], commands: [{ id: 'land', title: '下载完成', effect: 'read' }] },
    }
    const host = `export function activate(context) {
      let landed = false
      const listeners = new Set()
      context.backends.register({
        id: 'lands',
        catalog: () => ({
          ready: true,
          models: landed ? [{ id: 'base', name: 'Base', tiers: ['high'] }] : [],
          capabilities: ['text-to-image'],
          vaes: [],
          loras: landed ? [{ id: 'ink', name: 'Ink' }] : [],
          samplers: ['euler'],
          schedulers: ['normal'],
          controls: [],
        }),
        onCatalog: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
        generate: async () => { throw Object.assign(new Error('不出图'), { code: ${JSON.stringify(code)} }) },
      })
      context.commands.register('land', () => { landed = true; for (const listener of listeners) listener() })
    }`
    await mkdir(join(dir, 'plugins/lands'), { recursive: true })
    await writeFile(join(dir, 'plugins/lands/manifest.json'), JSON.stringify(manifest))
    await writeFile(join(dir, 'plugins/lands/host.mjs'), host)
    const kernel = await createKernel({
      dataDir: join(dir, 'data'),
      projectsDir: join(dir, 'projects'),
      pluginDirs: [join(dir, 'plugins')],
      version: '1.2.3',
    })
    await sessionOnce(kernel, 'plugins', ({ plugins }) => plugins.plugins.some((p) => p.id === 'test.lands' && p.state === 'active'))
    return kernel
  }

  /** Lands the files, and resolves once the backend offers them and the kernel has heard so. */
  async function land(kernel: Kernel) {
    const offered = new Promise<void>((resolve) =>
      kernel.on('backend', (info) => {
        if (info.models.some((m) => m.id === 'base')) resolve()
      }),
    )
    await kernel.runPluginCommand('test.lands.land')
    await offered
  }

  async function create(kernel: Kernel, ready = false): Promise<string> {
    const { backend } = await kernel.session()
    const recipe = ready
      ? fitRecipe(defaultRecipe({ model: 'base', tier: 'high', width: 512, height: 512, count: 1 }, backend, 'private-canary'), backend)
      : { ...newPictureRecipe(defaultSettings([]), backend), model: 'Base', refs }
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }

  const recipeOf = async (kernel: Kernel, id: string) => readImage((await kernel.session()).document.nodes[id])?.recipe

  it.each([
    ['incompatible_tier', 'generation_incompatible_tier'],
    ['out_of_memory', 'generation_out_of_memory'],
    ['invalid_argument', undefined],
  ])('reports the terminal generation category for %s without sending the prompt or plugin error', async (code, kind) => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const reports = collectDiagnostics()
    const kernel = await withLanding(dir, code)
    try {
      await land(kernel)
      const id = await create(kernel, true)
      await kernel.admin('feedback', [{ action: 'consent', enabled: false, kernel: true }])
      await kernel.run([id])
      const result = await sessionOnce(kernel, 'runs', ({ runs }) => runs.some((r) => r.node === id && r.state === 'failed'))
      expect(result.runs).toMatchObject([{ state: 'failed', code }])
      expect(reports.map((report) => JSON.parse(report).error.kind)).toEqual(kind ? [kind] : [])
      expect(reports.join('')).not.toMatch(/不出图|灯塔|test.lands|private-canary/)
    } finally {
      await kernel.close()
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('takes the model and LoRA in place once the backend offers their files, as no step to undo', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const kernel = await withLanding(dir)
    try {
      const id = await create(kernel)
      const { history } = await kernel.session()
      await land(kernel)
      expect(await recipeOf(kernel, id)).toMatchObject({ model: 'base', loras: [{ id: 'ink', strength: 0.7 }], refs: [] })
      expect((await kernel.session()).history).toEqual(history)
    } finally {
      await kernel.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('takes them in place in a project opened after they landed while another was open', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const kernel = await withLanding(dir)
    try {
      const first = (await kernel.session()).project.dir
      const id = await create(kernel)
      await kernel.newProject()
      await land(kernel)
      await kernel.openProject(first)
      expect(await recipeOf(kernel, id)).toMatchObject({ model: 'base', loras: [{ id: 'ink', strength: 0.7 }], refs: [] })
    } finally {
      await kernel.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

it('a recipe naming a choice’s former id is renamed when the project opens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const manifest = {
    schemaVersion: 2,
    id: 'test.flows',
    version: '0.1.0',
    name: 'Flows',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: { backends: [{ id: 'flows', name: 'Flows' }] },
  }
  // A workflow once known by its path, now by its name in the folder.
  const host = `export function activate(context) {
    context.backends.register({
      id: 'flows',
      catalog: () => ({
        ready: true,
        models: [{ id: 'workflow:flux.json', name: 'Flux', tiers: ['high'], formerIds: ['workflow:/home/u/flows/flux.json'] }],
        capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [],
      }),
      onCatalog: () => () => {},
      generate: async () => { throw new Error('不出图') },
    })
  }`
  await mkdir(join(dir, 'plugins/flows'), { recursive: true })
  await writeFile(join(dir, 'plugins/flows/manifest.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'plugins/flows/host.mjs'), host)
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
  })
  try {
    await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.length > 0 && !backend.starting)
    const first = (await kernel.session()).project.dir
    const recipe = { ...newPictureRecipe(defaultSettings([]), (await kernel.session()).backend), model: 'workflow:/home/u/flows/flux.json' }
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    const id = (outcome.result as { id: string }).id
    await kernel.newProject()
    await kernel.openProject(first)
    expect(readImage((await kernel.session()).document.nodes[id])?.recipe?.model).toBe('workflow:flux.json')
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('names the models a project not open uses as the 模型库 lists them, though its recipes name one by an id it went by before', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const manifest = {
    schemaVersion: 2,
    id: 'test.flows',
    version: '0.1.0',
    name: 'Flows',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: { backends: [{ id: 'flows', name: 'Flows' }] },
  }
  // A workflow once known by its path, now by its name in the folder.
  const host = `export function activate(context) {
    context.backends.register({
      id: 'flows',
      catalog: () => ({
        ready: true,
        models: [{ id: 'workflow:flux.json', name: 'Flux', tiers: ['high'], formerIds: ['workflow:/home/u/flows/flux.json'] }],
        capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [],
      }),
      onCatalog: () => () => {},
      generate: async () => { throw new Error('不出图') },
    })
  }`
  await mkdir(join(dir, 'plugins/flows'), { recursive: true })
  await writeFile(join(dir, 'plugins/flows/manifest.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'plugins/flows/host.mjs'), host)
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
  })
  try {
    await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.length > 0 && !backend.starting)
    const recipe = { ...newPictureRecipe(defaultSettings([]), (await kernel.session()).backend), model: 'workflow:/home/u/flows/flux.json' }
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    await kernel.newProject()
    expect((await kernel.projectModels()).flatMap((p) => p.refs)).toEqual(['workflow:flux.json'])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('names a file a project not open uses by its path as the 模型库 does once the file is hashed, though no engine lists it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const file = join(dir, 'data/models/film.safetensors')
  await mkdir(join(dir, 'data/models'), { recursive: true })
  await writeFile(file, 'weights')
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
  try {
    const { models } = await sessionOnce(kernel, 'models', ({ models }) => models.models.some((m) => m.sha256 !== undefined))
    const recipe = { ...newPictureRecipe(defaultSettings([]), (await kernel.session()).backend), model: `path:${file}` }
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    await kernel.newProject()
    expect((await kernel.projectModels()).flatMap((p) => p.refs)).toEqual([`sha256:${models.models[0]?.sha256}`])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('a recipe naming a workflow by its old absolute id is renamed on open', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const comfy = await fakeComfy()
  // Answers for the nodes the plugin asks about and those the workflow uses.
  for (const node of ['CheckpointLoaderSimple', 'KSampler', 'LoraLoader', 'VAELoader', 'CLIPTextEncode', 'EmptyLatentImage'])
    comfy.nodes[node] = { input: { required: {} } }
  const flows = join(dir, 'flows')
  await mkdir(flows)
  const sampler = { seed: 1, steps: 20, cfg: 7, positive: ['2', 0], negative: ['2', 0], latent_image: ['3', 0] }
  const workflow = {
    '1': { class_type: 'KSampler', inputs: sampler },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat' } },
    '3': { class_type: 'EmptyLatentImage', inputs: { width: 512, height: 512, batch_size: 1 } },
  }
  await writeFile(join(flows, 'flux.json'), JSON.stringify(workflow))
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../plugins/backend-comfyui', import.meta.url)), join(dir, 'plugins', 'backend-comfyui'))
  // The ComfyUI and the folder are the plugin's before it starts, so it never looks for one at its usual address.
  await mkdir(join(dir, 'data'))
  await writeFile(join(dir, 'data', 'prefs.json'), JSON.stringify({ plugins: { 'picreation.comfyui': { workflows: [flows] } } }))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    builtInPlugins: join(dir, 'plugins'),
    secrets: { load: async () => ({ 'picreation.comfyui': { url: comfy.url } }), save: async () => undefined },
    version: '1.2.3',
  })
  try {
    await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.some((m) => m.id === 'workflow:flux.json'))
    const first = (await kernel.session()).project.dir
    const old = `workflow:${join(flows, 'flux.json')}`
    const recipe = { ...newPictureRecipe(defaultSettings([]), (await kernel.session()).backend), model: old }
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    const id = (outcome.result as { id: string }).id
    await kernel.newProject()
    await kernel.openProject(first)
    expect(readImage((await kernel.session()).document.nodes[id])?.recipe?.model).toBe('workflow:flux.json')
  } finally {
    await kernel.close()
    await comfy.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('a value set on one ComfyUI workflow’s field stays once the same input of another workflow is set', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const comfy = await fakeComfy()
  const fixture = async (name: string) =>
    JSON.parse(await readFile(new URL(`../../../plugins/backend-comfyui/test/fixtures/${name}.json`, import.meta.url), 'utf8')) as object
  comfy.nodes = { ...comfy.nodes, ...(await fixture('object_info')) }
  // Two Apps of one workflow, whose author marked the sampler's denoise in each.
  const app = { ...(await fixture('editor-txt2img')), extra: { linearData: { inputs: [[3, 'denoise']] } } }
  const flows = join(dir, 'flows')
  await mkdir(flows)
  await writeFile(join(flows, 'One.json'), JSON.stringify(app))
  await writeFile(join(flows, 'Two.json'), JSON.stringify(app))
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../plugins/backend-comfyui', import.meta.url)), join(dir, 'plugins', 'backend-comfyui'))
  await mkdir(join(dir, 'data'))
  await writeFile(join(dir, 'data', 'prefs.json'), JSON.stringify({ plugins: { 'picreation.comfyui': { workflows: [flows] } } }))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    builtInPlugins: join(dir, 'plugins'),
    secrets: { load: async () => ({ 'picreation.comfyui': { url: comfy.url } }), save: async () => undefined },
    version: '1.2.3',
  })
  try {
    const marked = (id: string, info: SessionInfo['backend']) => info.models.find((m) => m.id === id && m.fields?.length)
    const { backend } = await sessionOnce(kernel, 'backend', ({ backend }) =>
      ['workflow:One.json', 'workflow:Two.json'].every((id) => marked(id, backend)),
    )
    const [one, two] = ['workflow:One.json', 'workflow:Two.json'].map((id) => marked(id, backend)!)
    const plugin = 'picreation.comfyui'
    let recipe = { ...newPictureRecipe(defaultSettings([]), backend), model: one!.id }
    recipe = { ...recipe, ...fieldPatch(recipe, plugin, one!.id, one!.fields![0]!, 0.6) }
    recipe = { ...recipe, model: two!.id }
    recipe = { ...recipe, ...fieldPatch(recipe, plugin, two!.id, two!.fields![0]!, 0.3) }
    expect(currentValues({ ...recipe, model: one!.id })?.[plugin]).toEqual({ [one!.fields![0]!.id]: 0.6 })
  } finally {
    await kernel.close()
    await comfy.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each([
  ['with edit has its picture put into the editor, as the picture would run', true],
  ['without edit is not offered, and refuses', false],
])('a backend %s', async (_, edits) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const manifest = {
    schemaVersion: 2,
    id: 'test.flows',
    version: '0.1.0',
    name: 'Flows',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: { backends: [{ id: 'flows', name: 'Flows' }] },
  }
  // Its page names the prompt it was handed, so the answer shows which request reached the editor.
  const edit = edits ? "edit: async (r) => ({ url: 'http://127.0.0.1:8188/?' + encodeURIComponent(r.prompt) })," : ''
  const host = `export function activate(context) {
    context.backends.register({
      id: 'flows',
      catalog: () => ({
        ready: true,
        models: [{ id: 'workflow:flux.json', name: 'Flux', tiers: ['high'] }],
        capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [],
        engine: { name: 'ComfyUI', version: '0.45.0', page: 'http://127.0.0.1:8188/' },
      }),
      onCatalog: () => () => {},
      ${edit}
      generate: async () => { throw new Error('不出图') },
    })
  }`
  await mkdir(join(dir, 'plugins/flows'), { recursive: true })
  await writeFile(join(dir, 'plugins/flows/manifest.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'plugins/flows/host.mjs'), host)
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
  })
  try {
    const { backend } = await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.length > 0 && !backend.starting)
    const recipe = { ...newPictureRecipe(defaultSettings([]), backend), model: 'workflow:flux.json', prompt: '雪山' }
    const params = { name: '雪山', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    const opened = await kernel.engineEdit((outcome.result as { id: string }).id).then(
      ({ url }) => url,
      (error: Error) => error.message,
    )
    expect({ offered: backend.backends.find((b) => b.id === 'flows')?.edits, opened }).toEqual({
      offered: edits || undefined,
      opened: edits ? `http://127.0.0.1:8188/?${encodeURIComponent('雪山')}` : '不支持：这个引擎没有可以打开的编辑器',
    })
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

describe('a plugin command', () => {
  /** Resolves once plugin test.notes runs. */
  const notesRunning = (kernel: Kernel) =>
    sessionOnce(kernel, 'plugins', ({ plugins }) => plugins.plugins.some((p) => p.id === 'test.notes' && p.state === 'active'))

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
      const note = () => context.document.execute('node.create', { type: 'note', position: { x: 0, y: 0 }, params: { name: '便签', text: '' } })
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
      fakeBackend: true,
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

function collectDiagnostics() {
  const reports: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== `https://shitfind.com/v1/feedback/${feedbackProject.uuid}`) throw new Error('unexpected request')
    reports.push(String(init.body))
    return Response.json({ accepted: true, deduplicated: false, id: '019b0eee-4c51-7134-b004-82d41f60c394' }, { status: 202 })
  })
  return reports
}

it('offers report_issue only with kernel consent and queues one fixed category when the agent calls it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const reports = collectDiagnostics()
  const offered: boolean[] = []
  const observe: FauxResponseStep = (context) => {
    offered.push(getCurrentTools(context.messages).some((tool) => tool.name === 'report_issue'))
    return fauxAssistantMessage('private reply')
  }
  const report = (issue: string) => fauxToolCall('report_issue', { issue })
  const models = fauxAgentModels([
    observe,
    observe,
    fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'Connection error.: private host' }),
    fauxAssistantMessage(
      [
        report('private-token'),
        fauxToolCall('report_issue', { issue: 'tool_failed', message: 'Bearer private-token' }),
        report('wrong_result'),
        report('edit_failed'),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage('private reply'),
    observe,
  ])
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    version: '1.2.3',
    agentModels: () => models,
  })
  const choose = (enabled: boolean) => kernel.admin('feedback', [{ action: 'consent', enabled: false, kernel: enabled }])
  const prompt = async (outcome = 'done') => {
    const { turn } = await kernel.agentPrompt('private prompt')
    await expect.poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)).toMatchObject({ outcome })
  }
  try {
    await prompt()
    await choose(true)
    await prompt()
    await prompt('error')
    expect(reports).toEqual([])
    await prompt()
    await choose(false)
    await prompt()
    expect(offered).toEqual([false, true, false])
    expect(reports).toHaveLength(1)
    expect(JSON.parse(reports[0]!)).toMatchObject({
      type: 'bug',
      error: { kind: 'agent_wrong_result', repeat_count: 1 },
      context: {
        platform: 'kernel',
        app_version: '1.2.3',
        extra: { diagnostics: { operation: 'submit', stage: 'response', outcome: 'failed' } },
      },
    })
    expect(reports[0]).not.toMatch(/private|Bearer|Faux|faux-opus|tracking_hash|logs_tail|turn_id/)
  } finally {
    await kernel.close()
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each(['model lookup', 'model response'])(
  'invalidates an agent report when consent is withdrawn and renewed during %s',
  async (stage) => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const reports = collectDiagnostics()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const pause = async () => {
      entered.resolve()
      await release.promise
    }
    let offered: boolean | undefined
    const models = fauxAgentModels([
      async (context) => {
        offered = getCurrentTools(context.messages).some((tool) => tool.name === 'report_issue')
        if (stage === 'model response') await pause()
        return fauxAssistantMessage(fauxToolCall('report_issue', { issue: 'tool_failed' }), { stopReason: 'toolUse' })
      },
      fauxAssistantMessage('done'),
    ])
    const resolve = models.resolve
    models.resolve = async (...args) => {
      if (stage === 'model lookup') await pause()
      return resolve(...args)
    }
    const kernel = await createKernel({
      dataDir: join(dir, 'data'),
      projectsDir: join(dir, 'projects'),
      version: '1.2.3',
      agentModels: () => models,
    })
    const choose = (enabled: boolean) => kernel.admin('feedback', [{ action: 'consent', enabled: false, kernel: enabled }])
    try {
      await choose(true)
      const { turn } = await kernel.agentPrompt('private prompt')
      await entered.promise
      await choose(false)
      await choose(true)
      release.resolve()
      await expect.poll(async () => (await kernel.agentState()).receipts.find((r) => r.turn === turn)).toMatchObject({ outcome: 'done' })
      expect(offered).toBe(stage === 'model response')
      expect(reports).toEqual([])
    } finally {
      release.resolve()
      await kernel.close()
      vi.unstubAllGlobals()
      await rm(dir, { recursive: true, force: true })
    }
  },
)

it('keeps a failed save visible to the user and reports just its category under the original kernel grant', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const reports = collectDiagnostics()
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  const choose = (enabled: boolean) => kernel.admin('feedback', [{ action: 'consent', enabled: false, kernel: enabled }])
  const save = async () => {
    const failed = Promise.withResolvers<string>()
    const off = kernel.on('error', (message) => failed.resolve(message))
    try {
      vi.spyOn(Project.prototype, 'save').mockRejectedValueOnce(new Error('private-canary'))
      const result = await kernel.execute({
        command: 'node.create',
        args: { type: 'text', position: { x: 0, y: 0 }, params: { name: 'private-name', text: 'private-text' } },
      })
      expect(result).toMatchObject({ ok: true })
      expect(await failed.promise).toContain('private-canary')
    } finally {
      off()
    }
  }
  try {
    await save()
    expect(reports).toHaveLength(0)
    await choose(true)
    await save()
    expect(reports).toHaveLength(1)
    expect(reports[0]).not.toContain('private')
    expect(JSON.parse(reports[0]!)).toMatchObject({ error: { kind: 'save_failed' }, context: { platform: 'kernel' } })
    await choose(false)
    await save()
    expect(reports).toHaveLength(1)
  } finally {
    await kernel.close()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

it('reports failed model indexing and project export without including local paths or expected refusals', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const reports = collectDiagnostics()
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  try {
    await kernel.admin('feedback', [{ action: 'consent', enabled: false, kernel: true }])
    const file = join(dir, 'private-model.safetensors')
    await expect(kernel.importModels([file])).rejects.toThrow()
    expect(reports).toHaveLength(0)
    await writeFile(file, '')
    vi.spyOn(ModelLibrary.prototype, 'rescan').mockRejectedValueOnce(new Error('private-model-index'))
    await expect(kernel.importModels([file])).rejects.toThrow('private-model-index')
    await expect(kernel.exportProject({ folder: file })).rejects.toThrow()
    expect(reports.map((report) => JSON.parse(report).error.kind)).toEqual(['model_import_failed', 'export_failed'])
    expect(reports.join('')).not.toMatch(/private-model|picreation-kernel-/)
  } finally {
    await kernel.close()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    await rm(dir, { recursive: true, force: true })
  }
})

it('counts the actual local image run and its export without forwarding the owner credential or content', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
  const requests: { url: string; init: RequestInit }[] = []
  const token = 'private-owner-credential'
  const revisions = feedbackProject.counts
  if (!revisions) throw new Error('Missing hosted count revisions')
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
    activity: { ...revisions, launch: true },
    fakeBackend: true,
    token,
  })
  try {
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url, init })
      return new Response(null, { status: 204 })
    })
    const principal = kernel.authenticate(token)!
    const { backend } = await sessionOnce(kernel, 'backend', ({ backend }) => backend.backends.some((b) => b.ready))
    const recipe = fitRecipe(defaultRecipe({ model: '', tier: '', width: 128, height: 96, count: 1 }, backend, 'private-prompt'), backend)
    const params: ImageParams = { name: 'private-title', recipe, results: [], current: 0, size: 260, steps: [], outputs: {} }
    const created = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!created.ok) throw new Error(created.message)
    const node = (created.result as { id: string }).id
    await kernel.admin('feedback', [{ action: 'activity', choices: { usage: true, funnel: true } }])
    await kernel.dispatch('run', [[node]], { principal })
    const final = await sessionOnce(
      kernel,
      'runs',
      (s) => s.runs.every((r) => r.state === 'failed') && (!!s.runs.length || !!readImage(s.document.nodes[node])?.results.length),
    )
    expect(final.runs).toEqual([])
    const options = {
      pictures: [{ node }],
      format: 'png',
      quality: 90,
      size: { kind: 'original' },
      naming: NAMING.name,
      metadata: false,
      mark: false,
    }
    await kernel.dispatch('exportPictures', [options, dir, 'private-job'], { principal })
    expect(requests.map((r) => JSON.parse(String(r.init.body)))).toEqual([
      { step: 1 },
      { usage: 'generate_ok', step: 2 },
      { usage: 'export_ok', step: 3 },
    ])
    for (const { url, init } of requests) {
      expect(url).toBe('https://shitfind.com/v1/feedback/' + feedbackProject.uuid + '/activity/1/1/v1/count')
      expect(init.headers).toEqual({ 'Content-Type': 'application/json' })
    }
    expect(JSON.stringify(requests)).not.toContain('private')
  } finally {
    vi.unstubAllGlobals()
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})
