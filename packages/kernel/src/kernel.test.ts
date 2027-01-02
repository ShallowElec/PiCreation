import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { access, chmod, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { API_VERSION, type Contributes, type ModelChoice, type ModelRef } from '@picreation/plugin-api'
import { FORMAT } from './formats'
import type { KernelReport, ShellMessage } from './cli'
import { fakeComfy } from '../../../plugins/backend-comfyui/test/fakeComfy.ts'
import { encodePng } from '@picreation/provider-kit/testing'
import { triangle } from './fakeMesh'
import { lies, photo, UPRIGHT } from './fakePhoto'
import { GatewayLink } from './gatewayLink'
import { createKernel, type Kernel } from './kernel'
import { Components } from './components'
import { thisMachine } from './runtimes'
import { KeptRuns, type KeptRun } from './keptRuns'
import { OWNER } from './auth'
import { Ledger } from './ledger'
import { LOCK } from './lock'
import { agent, modern } from './mcp/testing'
import { projectFile } from './projectFiles'
import { Questions } from './questions'
import { Project } from './project'
import { Projects } from './projects'
import { Session } from './session'
import { Shares } from './shares'
import type { ActivityPage } from './shared/activity'
import type { Channel, Session as SessionInfo } from './shared/api'
import type { Kept } from './shared/steps'
import type { Principal, Scope } from './shared/auth'
import { defaultRecipe, fitRecipe, IMAGE, readImage, type ImageParams } from './shared/image'
import { currentValues, fieldPatch } from './shared/modelFields'
import { defaultSettings } from './shared/prefs'
import { newPictureRecipe } from './shared/standing'
import { studioDefault } from './shared/studio'
import { Unfinished } from './unfinished'
import { patched, type Person } from './workspace'

const png = (shade: number) => encodePng(Uint8Array.of(shade, 0, 0, 255), 1, 1)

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

it('reports and drains a pending Python probe before releasing the data folder, without starting an update check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const dataDir = join(dir, 'data')
  const uv = join(dataDir, 'components', 'uv', '0.9.7', process.platform === 'win32' ? 'uv.exe' : 'uv')
  await mkdir(dirname(uv), { recursive: true })
  await writeFile(uv, '')
  const probing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const written = Promise.withResolvers<void>()
  vi.spyOn(thisMachine, 'run').mockImplementation(async (command, args, options) => {
    if (command !== uv || args[1] !== 'find') return null
    probing.resolve()
    await release.promise
    try {
      await mkdir(options!.env!['UV_CACHE_DIR']!, { recursive: true })
    } finally {
      written.resolve()
    }
    return null
  })
  const updates = vi.spyOn(Components.prototype, 'check').mockResolvedValue()
  const kernel = await createKernel({ dataDir, projectsDir: join(dir, 'projects'), version: '1.2.3' })
  try {
    await probing.promise
    await kernel.close((part) => {
      if (part.includes('component')) release.resolve()
    })
    expect(existsSync(join(dataDir, 'components', 'uv-cache'))).toBe(true)
    expect(updates).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await written.promise
    await rm(dir, { recursive: true, force: true })
  }
})

it('starts without the large temporary files and upright photos of the last kernel, and keeps what else is there', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const [temp, upright] = [join(dir, 'data', 'temp'), join(dir, 'data', 'upright')]
  await mkdir(upright, { recursive: true })
  await writeFile(join(upright, `${'a'.repeat(64)}.upright.jpg`), 'a photo')
  await mkdir(join(temp, 'picreation-media-left'), { recursive: true })
  await mkdir(join(temp, 'film-Berlin'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
  try {
    expect(await readdir(temp)).toEqual(['film-Berlin'])
    await expect(readdir(upright)).rejects.toThrow('ENOENT')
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

it('has a question wait past a restart, but not of an agent whose token went meanwhile, nor of the built-in one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const options = { dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' }
  let kernel = await createKernel(options)
  try {
    const { principal } = (await kernel.admin('tokens.create', [{ name: 'Codex', kind: 'agent', scopes: ['view'], ttlMs: null }])) as {
      principal: Principal
    }
    const { project } = await kernel.session()
    await kernel.close()
    const line = {
      title: '删除图片',
      effect: 'destructive' as const,
      gives: [],
      facts: [],
      irreversible: false,
      digest: 'd',
      cards: {},
      terms: [],
      modes: [],
    }
    const kept = await Questions.open(projectFile(options.dataDir, 'questions', project.dir), (message) => expect.fail(message))
    for (const who of [`external:${principal.id}`, 'external:gone', 'agent:local\ntab'])
      await kept.rule({ who, agent: who, account: OWNER, joins: false, as: () => 'd', line: { ...line, call: who } })
    kernel = await createKernel(options)
    expect((await kernel.session()).questions.map((q) => q.agent)).toEqual([`external:${principal.id}`])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('withdraws only the expired questions in activity when a project is reopened', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const options = { dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true }
  let kernel = await createKernel(options)
  try {
    await kernel.savePreferences({ newAgentMode: 'review' })
    const request = { name: 'Studio', kind: 'agent', scopes: ['view', 'edit'], ttlMs: null }
    const { principal } = (await kernel.admin('tokens.create', [request])) as { principal: Principal }
    for (const id of [principal.id, 'gone']) {
      const { body } = await modern({ fetch: kernel.mcp }, { ...principal, id }, 'tools/call', {
        name: 'edit_texts',
        arguments: { texts: [{ create: '清晨' }] },
      })
      expect(body.result?.['content'], JSON.stringify(body)).toMatchObject([{ text: expect.stringContaining('waits for the person') }])
    }
    expect((await kernel.session()).questions).toHaveLength(2)
    await kernel.close()
    kernel = await createKernel(options)
    const { entries } = await kernel.activity({ limit: 10 })
    const reason = (id: string) => entries.find((entry) => entry.actor === `external:${id}` && entry.outcome === 'unanswered')?.reason
    expect([reason(principal.id), reason('gone')]).toEqual(['等待决定', '询问已取消'])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('has 停止 in one project end what the agent asked in another, though it goes on and the kernel starts anew', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const options = { dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' }
  const page = {
    principal: {
      id: 'owner',
      name: '我',
      kind: 'owner' as const,
      scopes: ['view', 'edit', 'own'] as Scope[],
      createdAt: 0,
      expiresAt: null,
    },
  }
  let kernel = await createKernel(options)
  try {
    const made = async (name: string) => {
      const token = { name, kind: 'agent', scopes: ['view'], ttlMs: null }
      return `external:${((await kernel.admin('tokens.create', [token])) as { principal: Principal }).principal.id}`
    }
    const [stopped, other] = [await made('Codex'), await made('Claude')]
    const { project } = await kernel.session()
    await kernel.dispatch(
      'execute',
      [{ command: 'node.create', args: { type: 'text', position: { x: 0, y: 0 }, params: { name: '片段', text: '森林' } } }],
      page,
    )
    await kernel.newProject()
    const line = {
      title: '删除图片',
      effect: 'destructive' as const,
      gives: [],
      facts: [],
      irreversible: false,
      digest: 'd',
      cards: {},
      terms: [],
      modes: [],
    }
    const kept = await Questions.open(projectFile(options.dataDir, 'questions', project.dir), (message) => expect.fail(message))
    for (const who of [stopped, other])
      await kept.rule({ who, agent: who, account: OWNER, joins: false, as: () => 'd', line: { ...line, call: who } })
    // It is at work in the project that is open now, where its card has 停止.
    const mcp = { fetch: (request: Request, principal: never) => kernel.mcp(request, principal) } as never
    await modern(mcp, { ...agent(['view']), id: stopped.slice('external:'.length) }, 'tools/call', { name: 'canvas_view', arguments: {} })
    await kernel.dispatch('stopAgent', [stopped], page)
    await kernel.dispatch('resumeAgent', [stopped], page)
    await kernel.close()
    kernel = await createKernel(options)
    await kernel.openProject(project.dir)
    expect((await kernel.session()).questions.map((q) => q.agent)).toEqual([other])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('at the desktop app’s own kernel, has an agent go by 全部放行 for the app alone, by neither way a page sets a mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({
    ...{ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' },
    desktopApp: true,
  })
  const owner: Principal = { id: 'owner', name: '我', kind: 'owner', scopes: ['view', 'edit', 'own'], createdAt: 0, expiresAt: null }
  const page = (call: 'setAgentMode' | 'savePreferences', request: object) => kernel.dispatch(call, [request], { principal: owner })
  const mode = async () => (await kernel.session()).preferences.agentMode?.is
  try {
    await expect(page('setAgentMode', { agent: 'builtin', mode: 'bypass', here: false, forMs: 9 })).rejects.toThrow('系统对话框')
    await expect(page('savePreferences', { agentMode: { is: 'bypass', until: 9 } })).rejects.toThrow('系统对话框')
    expect(await mode()).not.toBe('bypass')
    await kernel.admin('agents.letLoose', [{ agent: 'builtin', here: false }])
    expect(await mode()).toBe('bypass')
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('has an agent connected from then on begin with the mode chosen for new ones, and none before it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
  const made = async () => {
    const answer = await kernel.admin('tokens.create', [{ name: 'Codex', kind: 'agent', scopes: ['view'], ttlMs: null }])
    return (answer as { principal: Principal }).principal.id
  }
  try {
    const before = await made()
    await kernel.savePreferences({ newAgentMode: 'review' })
    const after = await made()
    await kernel.admin('tokens.raise', [{ id: after }])
    const tokens = (await kernel.admin('tokens.list', [])) as Principal[]
    const of = (id: string) => tokens.find((t) => t.id === id)
    expect([of(before)?.mode?.is ?? 'auto', of(after)?.mode?.is, of(after)?.scopes.length]).toEqual(['auto', 'review', 5])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('holds a mode set among the preferences to all that setting one does, and one sent as it is to nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
  const owner: Principal = { id: 'owner', name: '我', kind: 'owner', scopes: ['view', 'edit', 'own'], createdAt: 0, expiresAt: null }
  const recorded = async () =>
    ((await kernel.dispatch('ownActivity', [{}], { principal: owner })) as ActivityPage).entries.map((e) => e.title)
  try {
    await kernel.savePreferences((await kernel.session()).preferences)
    expect(await recorded()).toEqual([])
    await kernel.savePreferences({ agentMode: { is: 'review' } })
    await kernel.savePreferences({ agentMode: { is: 'bypass', until: 9 } })
    expect((await kernel.session()).preferences.agentMode).toEqual({ is: 'bypass', until: 9, at: expect.any(Number), then: 'review' })
    expect(await recorded()).toEqual(['切换「小派」的模式'])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each([
  ['is damaged', (last: string) => writeFile(join(last, 'project.json'), '{'), '项目文件已损坏，无法读取'],
  ['has a folder in its place', (last: string) => mkdir(join(last, 'project.json')), '需要文件，不是文件夹'],
])('leaves the notice of a project whose file %s for the page, after the shell asked what is under way', async (_, left, why) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const last = join(dir, 'damaged')
  await mkdir(last)
  await left(last)
  await mkdir(join(dir, 'data'))
  await writeFile(join(dir, 'data', 'prefs.json'), JSON.stringify({ lastProject: last }))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
  try {
    expect(await kernel.admin('work', [])).toEqual({
      unsaved: null,
      runs: [],
      ended: { runs: 0, billed: false },
      turns: 0,
      film: null,
      downloads: [],
    })
    expect((await kernel.session()).notice).toBe(`无法打开上次的项目「damaged」：${why}`)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

describe('opening another project while the changes to the open one cannot be saved', () => {
  const principal: Principal = { id: 'owner', name: '我', kind: 'owner', scopes: ['view', 'edit', 'own'], createdAt: 0, expiresAt: null }
  const page = { principal, client: 'tab' }
  let dir: string
  let kernel: Kernel
  let project: SessionInfo['project']
  let other: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
    project = (await kernel.session()).project
    other = join(dir, 'projects', '海边')
    await withProject(other)
  })
  afterEach(async () => {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })

  const write = async () => {
    const text = { type: 'text', position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '森林' } }
    expect(await kernel.execute({ command: 'node.create', args: text })).toMatchObject({ ok: true })
  }
  const file = () => join(project.dir, 'project.json')
  const blocked = async () => {
    await rm(file())
    await mkdir(join(file(), 'in-the-way'), { recursive: true })
  }
  /** Opens the other project from the page, and answers what the person is asked with `action`. */
  const opening = async (action: 'accept' | 'decline', before = async () => undefined as void) => {
    const opened = kernel.dispatch('openProject', [other], page).then(
      () => '',
      (error: Error) => error.message,
    )
    await vi.waitFor(async () => expect((await kernel.session()).asks).toHaveLength(1))
    const [ask] = (await kernel.session()).asks
    await before()
    await kernel.dispatch('answerAsk', [ask!.id, action === 'accept' ? { action, values: {} } : { action }], page)
    return { ask, said: await opened, at: (await kernel.session()).project.dir }
  }
  /** Why a project cannot be saved that is `blocked`, in the table's words. */
  const FOLDER = '需要文件，不是文件夹'

  it('is refused with nobody to ask, and goes on once they can be', async () => {
    await blocked()
    await write()
    await expect(kernel.openProject(other)).rejects.toMatchObject({ code: 'unavailable', message: `更改还没有保存：${FOLDER}` })
    await expect(kernel.newProject()).rejects.toThrow(FOLDER)
    expect([(await kernel.session()).project, await kernel.admin('work', [])]).toMatchObject([project, { unsaved: FOLDER }])
    expect((await readdir(join(dir, 'projects'))).sort()).toEqual([project.name, '海边'].sort())
    await rm(file(), { recursive: true })
    await kernel.openProject(other)
    expect(await readFile(file(), 'utf8')).toContain('森林')
  })

  it.each<[string, () => Promise<void>, string]>([
    ['its file cannot be written', blocked, FOLDER],
    ['its folder was deleted', () => rm(project.dir, { recursive: true }), '找不到文件夹「未命名项目」，可能已删除或磁盘已断开'],
    [
      'its disk does not answer',
      async () => {
        await rm(project.dir, { recursive: true })
        // A link to itself answers as a mount that dropped does.
        await symlink(project.dir, project.dir)
      },
      '检查项目文件夹是否可以写入',
    ],
  ])('asks as %s, stays when one more try fails, and opens it once they are given up', async (_, spoil, why) => {
    await spoil()
    await write()
    kernel.connect('tab', principal)
    const tried = await opening('decline')
    expect(tried).toMatchObject({
      ask: { title: '更改还没有保存', message: why, decline: '重试', accept: '放弃更改并打开', danger: true },
      said: `更改还没有保存：${why}`,
      at: project.dir,
    })
    expect(await opening('accept')).toMatchObject({ said: '', at: other })
  })

  it.each([
    ['the changes cannot be saved', write, { code: 'unavailable', message: '更改还没有保存：磁盘空间不足，腾出空间后重试' }],
    ['there are none to save', async () => undefined, { code: 'ENOSPC' }],
  ])('leaves no folder of a new project on a full disk when %s', async (_, change, error) => {
    const full = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    const save = vi.spyOn(Project.prototype, 'save').mockRejectedValue(full)
    await change()
    await expect(kernel.newProject()).rejects.toMatchObject(error)
    expect((await readdir(join(dir, 'projects'))).sort()).toEqual([project.name, '海边'].sort())
    save.mockRestore()
  })

  it('leaves no copy of a project that is imported while they cannot be saved', async () => {
    const { path } = await kernel.exportProject({ dir: other, folder: dir })
    await blocked()
    await write()
    await expect(kernel.importProject({ path: path! })).rejects.toThrow(FOLDER)
    expect((await readdir(join(dir, 'projects'))).sort()).toEqual([project.name, '海边'].sort())
  })

  it('removes the copy of a project that is imported when the changes made meanwhile cannot be saved', async () => {
    const { path } = await kernel.exportProject({ dir: other, folder: dir })
    const { open } = Project
    vi.spyOn(Project, 'open').mockImplementationOnce(async (...asked) => {
      await blocked()
      await write()
      return open.apply(Project, asked)
    })
    await expect(kernel.importProject({ path: path! })).rejects.toThrow(FOLDER)
    expect((await readdir(join(dir, 'projects'))).sort()).toEqual([project.name, '海边'].sort())
  })

  it('keeps a project that is imported when it is open and only the list of recent ones cannot be written', async () => {
    const { path } = await kernel.exportProject({ dir: other, folder: dir })
    vi.spyOn(Projects.prototype, 'opened').mockRejectedValueOnce(new Error('EACCES'))
    await expect(kernel.importProject({ path: path! })).rejects.toThrow('EACCES')
    const { dir: imported } = (await kernel.session()).project
    expect({ other: imported === other, files: await readdir(imported) }).toMatchObject({
      other: false,
      files: expect.arrayContaining(['project.json']) as unknown,
    })
  })

  it('saves them and opens it as the person has it tried again once there is room', async () => {
    await blocked()
    await write()
    kernel.connect('tab', principal)
    expect(await opening('decline', () => rm(file(), { recursive: true }))).toMatchObject({ said: '', at: other })
    expect(await readFile(file(), 'utf8')).toContain('森林')
  })
})

/** Leaves a folder at `at` whose project.json reads `text`. */
async function withFile(at: string, text: string): Promise<void> {
  await mkdir(at, { recursive: true })
  await writeFile(join(at, 'project.json'), text)
}
/** Leaves an empty project at `at`, as the app or a server's gateway makes one. */
const withProject = (at: string, name = basename(at)) =>
  withFile(at, JSON.stringify({ version: FORMAT, name, document: { nodes: {}, edges: {} } }))

describe('a project whose folder is gone', () => {
  let dir: string
  let projects: string
  let kernel: Kernel | undefined

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    projects = join(dir, 'projects')
  })
  afterEach(async () => {
    await kernel?.close()
    kernel = undefined
    await rm(dir, { recursive: true, force: true })
  })

  /** Starts a kernel whose person opened the projects in `recent` last, newest first. */
  async function startedWith(recent: string[], prefs: Partial<Person> = {}): Promise<Kernel> {
    await mkdir(join(dir, 'data'), { recursive: true })
    await writeFile(join(dir, 'data', 'prefs.json'), JSON.stringify({ lastProject: recent[0], recentProjects: recent, ...prefs }))
    return (kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: projects, version: '1.2.3' }))
  }
  const listed = async () => (await kernel!.listProjects()).map((p) => [p.dir, p.missing ?? false])

  it.each([
    ['its folder is gone', async (_last: string) => undefined, false],
    ['its folder holds no project', async (last: string) => void (await mkdir(join(last, 'assets'), { recursive: true })), true],
  ])('makes nothing in the place of the last one at a start when %s, and opens the default one, saying so', async (_, left, there) => {
    const last = join(dir, 'disk', '灯塔')
    await left(last)
    await startedWith([last])
    const { project, notice } = await kernel!.session()
    expect([project, notice]).toEqual([{ name: '未命名项目', dir: join(projects, '未命名项目') }, '找不到上次的项目「灯塔」'])
    expect([existsSync(last), existsSync(join(last, 'project.json'))]).toEqual([there, false])
    expect(await listed()).toEqual([
      [project.dir, false],
      [last, true],
    ])
  })

  it.each([
    ['is gone', async (_first: string) => undefined, '找不到上次的项目「未命名项目」'],
    ['does not open', (first: string) => withFile(first, '{'), '无法打开上次的项目「未命名项目」'],
  ])('starts in a new project beside the default one when that is the last and %s', async (_, left, notice) => {
    const first = join(projects, '未命名项目')
    await left(first)
    await startedWith([first])
    const session = await kernel!.session()
    expect(session.project.dir).toBe(join(projects, '未命名项目 2'))
    expect(session.notice).toContain(notice)
  })

  it.each([
    [
      'is open on another computer',
      async (first: string) => {
        await withProject(first)
        await writeFile(join(first, LOCK), '1\nanother machine\n0\n书房\n')
      },
    ],
    ['is damaged', (first: string) => withFile(first, '{')],
  ])('starts in a new project when the last one is gone and the default one %s', async (_, left) => {
    await left(join(projects, '未命名项目'))
    await startedWith([join(dir, 'disk', '灯塔')])
    const { project, notice } = await kernel!.session()
    expect([project.dir, notice]).toEqual([join(projects, '未命名项目 2'), '找不到上次的项目「灯塔」'])
  })

  it.each([
    ['as it was when it opened', async () => undefined, '灯塔'],
    ['as it was renamed since', () => kernel!.renameProject('海边灯塔'), '海边灯塔'],
  ])('is named %s, not by its folder, when the last one is gone at a start', async (_, since, name) => {
    const last = join(dir, '未命名项目 3')
    await withProject(last, '灯塔')
    await startedWith([last])
    await since()
    await kernel!.close()
    await rm(last, { recursive: true })
    kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: projects, version: '1.2.3' })
    expect((await kernel.session()).notice).toBe(`找不到上次的项目「${name}」`)
  })

  it('says besides that the saved credentials cannot be read', async () => {
    await mkdir(join(dir, 'data'))
    await writeFile(join(dir, 'data', 'credentials.bin'), 'damaged')
    await startedWith([join(dir, 'disk', '灯塔')])
    expect((await kernel!.session()).notice).toBe('保存的插件凭据无法读取，需要重新填写；找不到上次的项目「灯塔」')
  })

  it('makes no projects folder in the place of the chosen one, and puts new projects in its own until the next start', async () => {
    const chosen = join(dir, 'disk', '作品')
    await startedWith([join(chosen, '灯塔')], { projects: chosen })
    const { app, project, notice } = await kernel!.session()
    await kernel!.newProject()
    expect([app.projects, project.dir, (await kernel!.session()).project.dir, notice]).toEqual([
      projects,
      join(projects, '未命名项目'),
      join(projects, '未命名项目 2'),
      '找不到项目文件夹「作品」，新项目先放在默认文件夹；找不到上次的项目「灯塔」',
    ])
    expect(existsSync(join(dir, 'disk'))).toBe(false)
  })

  it('opens though the projects folder chosen meanwhile answers with an error', async () => {
    const chosen = join(dir, '作品')
    // A link to itself answers as a mount that dropped does: neither with a folder nor with there being none.
    await symlink(chosen, chosen)
    const last = join(dir, '灯塔')
    await withProject(last)
    await startedWith([last], { projects: chosen })
    const { app, project, notice } = await kernel!.session()
    expect([project.dir, app.projects, notice]).toEqual([last, projects, '找不到项目文件夹「作品」，新项目先放在默认文件夹'])
  })

  it.each([
    ['none while the last one lay in it, as its disk is away', (chosen: string) => [join(chosen, '灯塔')], []],
    ['none while one opened before lay in it', (chosen: string) => [join(dir, '海边'), join(chosen, '灯塔')], []],
    ['the first when none did', (_chosen: string) => [], ['未命名项目']],
  ])('leaves new projects in a chosen projects folder that is empty: %s', async (_, recent, made) => {
    const chosen = join(dir, '作品')
    await mkdir(chosen)
    await startedWith(recent(chosen), { projects: chosen })
    expect(await readdir(chosen)).toEqual(made)
  })

  it('starts in the default projects folder when the chosen one takes no new project', async () => {
    const chosen = join(dir, '作品')
    await mkdir(chosen)
    vi.spyOn(Projects.prototype, 'make').mockRejectedValueOnce(new Error('EROFS: read-only file system'))
    await startedWith([], { projects: chosen })
    const { project, notice } = await kernel!.session()
    expect([project.dir, notice]).toEqual([join(projects, '未命名项目'), '找不到项目文件夹「作品」，新项目先放在默认文件夹'])
  })

  it('keeps its place from a new project while it is listed', async () => {
    await startedWith([join(dir, '灯塔'), join(projects, '未命名项目 2')])
    await kernel!.newProject()
    expect((await kernel!.session()).project.dir).toBe(join(projects, '未命名项目 3'))
  })

  it.each([
    ['one that never was', async () => join(dir, '没有')],
    [
      'the open one, deleted since',
      async () => {
        const open = (await kernel!.session()).project.dir
        await rm(open, { recursive: true })
        return open
      },
    ],
  ])('is not opened, nor made again: %s', async (_, gone) => {
    await startedWith([])
    const { project } = await kernel!.session()
    const at = await gone()
    await expect(kernel!.openProject(at)).rejects.toMatchObject({ code: 'not-found', message: `找不到文件夹「${basename(at)}」` })
    expect([existsSync(at), (await kernel!.session()).project]).toEqual([false, project])
  })

  it.each([
    ['one opened before', () => join(dir, '灯塔'), (at: string) => [join(dir, '没有'), at]],
    ['one the projects folder holds', () => join(projects, '灯塔'), () => []],
  ])('is not made anew from the list, where it still was when it was read, once only its file is gone: %s', async (_, place, recent) => {
    const at = place()
    await withProject(at)
    await startedWith(recent(at))
    expect(await listed()).toContainEqual([at, false])
    await rm(join(at, 'project.json'))
    await expect(kernel!.openProject(at)).rejects.toMatchObject({ code: 'not-found', message: '这个文件夹里没有项目' })
    expect(await readdir(at)).toEqual([])
  })

  it('leaves its name to a new project once it was deleted, though the list last read has it', async () => {
    await startedWith([])
    const first = (await kernel!.session()).project.dir
    await kernel!.newProject()
    const { dir: second } = (await kernel!.session()).project
    await kernel!.openProject(first)
    expect(await listed()).toContainEqual([second, false])
    await kernel!.trashProject(second)
    await kernel!.newProject()
    expect((await kernel!.session()).project.dir).toBe(second)
  })

  it.each([
    ['its folder is gone', async (_at: string) => undefined, '找不到文件夹「海边」'],
    ['its folder holds no project', async (at: string) => void (await mkdir(at, { recursive: true })), '这个文件夹里没有项目'],
  ])('keeps a kernel a server starts for it from starting when %s', async (_, left, message) => {
    const project = join(projects, '海边')
    await left(project)
    const starting = createKernel({ dataDir: join(dir, 'data'), projectsDir: projects, project, version: '1.2.3' })
    await expect(starting).rejects.toThrow(message)
    expect(existsSync(join(project, 'project.json'))).toBe(false)
  })

  it.each([
    ['holds no project', async (_found: string) => undefined, '这个文件夹里没有项目'],
    ['holds one that does not open', (found: string) => withFile(found, '{'), ''],
  ])('stays on the list when the folder given for it %s', async (_, left, message) => {
    const gone = join(dir, '灯塔')
    const found = join(dir, '找到的')
    await mkdir(found)
    await left(found)
    await startedWith([gone])
    await expect(kernel!.openProject(found, gone)).rejects.toThrow(message)
    expect(await listed()).toContainEqual([gone, true])
  })

  it.each([
    ['opened before', () => join(dir, '雾港'), (found: string) => [found]],
    ['of the projects folder', () => join(projects, '雾港'), () => []],
  ])('stays on the list when the folder given for it is another project %s, which opens', async (_, place, recent) => {
    const gone = join(dir, '灯塔')
    const found = place()
    await withProject(found)
    await startedWith([gone, ...recent(found)])
    await kernel!.openProject(found, gone)
    expect((await kernel!.session()).project.dir).toBe(found)
    expect(await listed()).toContainEqual([gone, true])
  })

  it('opens where it was once it is back there, whatever folder was given for it', async () => {
    const gone = join(dir, '灯塔')
    const given = join(dir, '雾港')
    await withProject(given)
    await startedWith([gone])
    await withProject(gone)
    await kernel!.openProject(given, gone)
    expect((await kernel!.session()).project.dir).toBe(gone)
    expect((await listed()).map(([at]) => at)).not.toContain(given)
  })

  it('follows its folder renamed in the projects folder, where the list has that as one more project', async () => {
    const gone = join(projects, '未命名项目 3')
    const renamed = join(projects, '海边')
    await withProject(renamed, '海边灯塔')
    await startedWith([gone], { projectNames: { [gone]: '海边灯塔' } })
    expect(await listed()).toEqual(
      expect.arrayContaining([
        [gone, true],
        [renamed, false],
      ]),
    )
    await kernel!.openProject(renamed, gone)
    expect((await listed()).map(([at]) => at)).toEqual([renamed, join(projects, '未命名项目')])
  })

  it('leaves the list once the folder given for it has opened', async () => {
    const gone = join(dir, '灯塔')
    const found = join(dir, '找到的')
    await withProject(found, '灯塔')
    await startedWith([gone])
    await kernel!.openProject(found, gone)
    expect((await kernel!.session()).project).toEqual({ name: '灯塔', dir: found })
    expect(await listed()).toEqual([
      [found, false],
      [join(projects, '未命名项目'), false],
    ])
  })
})

it('makes a project in a folder that is there without one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
  try {
    await mkdir(join(dir, '空的'))
    await kernel.openProject(join(dir, '空的'))
    expect((await kernel.session()).project).toEqual({ name: '空的', dir: join(dir, '空的') })
    expect(existsSync(join(dir, '空的', 'project.json'))).toBe(true)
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

/** Puts a plugin of backend `id` in `dir`'s plugins, which registers it with `register` as the body of its activate. */
async function writePlugin(dir: string, id: string, register: string, credentials?: Contributes['credentials']) {
  const manifest = {
    schemaVersion: 2,
    id: `test.${id}`,
    version: '0.1.0',
    name: id,
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: { backends: [{ id, name: id }], credentials },
  }
  await mkdir(join(dir, 'plugins', id), { recursive: true })
  await writeFile(join(dir, 'plugins', id, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'plugins', id, 'host.mjs'), `export function activate(context) { ${register} }`)
}

/** Registers a platform `cloud` whose check answers `checked` and whose pictures never come. */
const cloud = (checked: string, models: ModelChoice[] = [{ id: 'c', name: 'C', tiers: ['high'] }]) => `context.backends.register({
      id: 'cloud',
      catalog: () => ({ ready: true, cloud: true, models: ${JSON.stringify(models)}, capabilities: ['text-to-image'],
        vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
      onCatalog: () => () => {},
      check: async () => (${checked}),
      generate: async () => { throw new Error('不出图') },
    })`

it('keeps the star and latest use of a platform model that gained an identity, even after taking the star off and restarting', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const dataDir = join(dir, 'data')
  const options = { dataDir, projectsDir: join(dir, 'projects'), pluginDirs: [join(dir, 'plugins')], version: '1.2.3' }
  const id = 'cloud:shared'
  const marks = {
    'cloud:cloud:c': { favourite: true, used: 12 },
    [id]: { used: 7 },
    'cloud:cloud:d': { used: 3 },
    'cloud:second': { used: 15 },
  }
  await mkdir(dataDir)
  await writeFile(join(dataDir, 'library.json'), JSON.stringify({ marks }))
  await writePlugin(
    dir,
    'cloud',
    cloud('{ ok: true }', [
      { id: 'c', identity: 'shared', name: 'C', tiers: ['high'] },
      { id: 'd', identity: 'second', name: 'D', tiers: ['high'] },
    ]),
  )
  let kernel = await createKernel(options)
  try {
    await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.some((m) => m.id === id))
    expect((await kernel.queryModels({ sort: 'used' })).models).toMatchObject([
      { id: 'cloud:second', used: 15, favourite: false },
      { id, used: 12, favourite: true },
    ])
    await kernel.favouriteModels([id], false)
    await kernel.close()
    kernel = await createKernel(options)
    await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.some((m) => m.id === id))
    expect((await kernel.queryModels({ id })).models).toMatchObject([{ id, used: 12, favourite: false }])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('lists and stars a cloud model for its key holder and carries only the same platform and model’s paid choice forward', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const dataDir = join(dir, 'data')
  const id = 'cloud:shared'
  const old = 'cloud:cloud:c'
  const kept: Kept = { on: 'cloud', model: old, prices: [{ amount: 1, currency: 'USD', per: 'run', tier: 'high' }] }
  const taskModels = {
    'remove-background': kept,
    erase: { ...kept, model: 'cloud:cloud:former' },
    segment: { ...kept, on: 'other' },
    generate: { ...kept, on: 'absent', model: 'cloud:absent:x' },
  }
  const people = { m: { favourites: [old], preferences: { taskModels } } }
  await mkdir(dataDir)
  await writeFile(join(dataDir, 'prefs.json'), JSON.stringify({ people }))
  await writePlugin(
    dir,
    'cloud',
    cloud('{ ok: true }', [
      { id: 'c', identity: 'shared', name: 'C', tiers: ['high'], capabilities: ['remove-background'], formerIds: ['cloud:cloud:former'] },
    ]),
    { apiKey: { type: 'secret', title: 'API 密钥' } },
  )
  const kernel = await createKernel({
    dataDir,
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
    principalHeader: true,
    people: join(dir, 'people'),
  })
  const member: Principal = { id: 'm', name: 'M', kind: 'person', scopes: ['view', 'own'], account: 'm', createdAt: 0, expiresAt: null }
  const as = { principal: member }
  try {
    await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.some((m) => m.id === id))
    await kernel.dispatch('saveCredential', ['test.cloud', 'apiKey', 'test'], as)
    const session = (await kernel.dispatch('session', [], as)) as SessionInfo
    expect(session.preferences.taskModels).toEqual({ ...taskModels, 'remove-background': { ...kept, model: id } })
    const query = () => kernel.dispatch('queryModels', [{ id }], as)
    expect(await query()).toMatchObject({ models: [{ id, favourite: true }] })
    expect((await kernel.queryModels({ id })).total).toBe(0)
    await expect(kernel.favouriteModels([id], true)).rejects.toMatchObject({ code: 'not-found' })
    await kernel.dispatch('favouriteModels', [[id], false], as)
    expect(await query()).toMatchObject({ models: [{ id, favourite: false }] })
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('has no main backend: a backend named moss that has not reported holds back no other, and a run goes where its model is', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  await writePlugin(dir, 'moss', '')
  await writePlugin(dir, 'cloud', cloud(`{ ok: true, cost: { amount: 0.04, currency: 'USD' } }`))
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

it('with a budget a price nobody knows is asked about unless the person chose that model for that task at none, and always for an agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  await writePlugin(dir, 'cloud', cloud('{ ok: true }'))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
  })
  const tool = async (name: string, args: object) => {
    const mcp = { fetch: (request: Request, principal: never) => kernel.mcp(request, principal) } as never
    const { body } = await modern(mcp, agent(['view', 'edit', 'run']), 'tools/call', { name, arguments: args })
    return (body.result?.['content'] as { text: string }[])[0]!.text
  }
  try {
    const { backend } = await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.length > 0)
    const recipe = newPictureRecipe(defaultSettings([]), backend, '灯塔')
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    const [items] = /\bp\d+\b/.exec(await tool('find_items', { text: '灯塔' }))!
    const [node] = Object.keys((await kernel.session()).document.nodes)
    const run = () =>
      kernel.run([node!], { prices: { [node!]: {} } }).then(
        () => 'started',
        (error: Error) => error.message,
      )
    await kernel.savePreferences({ budget: { amount: 1, currency: 'USD' } })
    const yes = { on: 'cloud', model: 'cloud:cloud:c', prices: [] }
    const answers = []
    const said: Record<string, Kept | null>[] = [
      {},
      { generate: { on: yes.on, model: yes.model } },
      { generate: { ...yes, prices: [{ amount: 1, currency: 'USD', tier: 'standard', per: 'run' }] } },
      { generate: { ...yes, model: 'cloud:cloud:d' } },
      { segment: yes, generate: null },
      { generate: yes },
    ]
    for (const taskModels of said) {
      await kernel.savePreferences({ taskModels })
      answers.push([await tool('generate', { items: [items] }), await run()])
    }
    const refused = expect.stringContaining('需要确认花费，打开 PiCreation 后重试')
    const waits = expect.stringContaining('waits for the person to say yes (q1: 生成, about a price nobody knows on cloud)')
    expect(answers).toEqual([...Array.from({ length: 5 }, () => [waits, refused]), [waits, 'started']])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('lets an agent whose token has an allowance run at no cost on a platform without asking', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  await writePlugin(dir, 'cloud', cloud("{ ok: true, cost: { amount: 0, currency: 'USD' } }"))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
  })
  const tool = async (name: string, args: object) => {
    const mcp = { fetch: (request: Request, principal: never) => kernel.mcp(request, principal) } as never
    const principal = agent(['view', 'edit', 'run'], { allowance: { amount: 5, currency: 'USD' } })
    const { body } = await modern(mcp, principal, 'tools/call', { name, arguments: args })
    return (body.result?.['content'] as { text: string }[])[0]!.text
  }
  try {
    const { backend } = await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.length > 0)
    const params = { name: '灯塔', recipe: newPictureRecipe(defaultSettings([]), backend, '灯塔'), results: [], current: 0, size: 100 }
    await kernel.execute({
      command: 'node.create',
      args: { type: IMAGE, position: { x: 0, y: 0 }, params: { ...params, steps: [], outputs: {} } },
    })
    const [item] = /\bp\d+\b/.exec(await tool('find_items', { text: '灯塔' }))!
    expect(await tool('generate', { items: [item] })).toContain('r1 for p1')
    expect((await kernel.session()).questions).toEqual([])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('logs what a plugin says, and says on the card what its run failed with, without the paths and keys in it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const manifest = {
    schemaVersion: 2,
    id: 'test.local',
    version: '0.1.0',
    name: 'local',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: { backends: [{ id: 'local', name: 'local' }] },
  }
  await mkdir(join(dir, 'plugins', 'local'), { recursive: true })
  await writeFile(join(dir, 'plugins', 'local', 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(dir, 'plugins', 'local', 'host.mjs'),
    `export function activate(context) {
      context.log(${JSON.stringify(`reads ${dir}/a.json, token=abc`)}, 'info')
      context.backends.register({
        id: 'local',
        catalog: () => ({ ready: true, models: [{ id: 'm', name: 'M', tiers: ['high'] }], capabilities: ['text-to-image'],
          vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
        onCatalog: () => () => {},
        check: async () => ({ ok: true }),
        generate: async (request) => {
          if (request.prompt === 'lost')
            return { outputs: [{ kind: 'image', file: request.dir + '/lost.png', mime: 'image/png', width: 64, height: 64 }], seed: 1 }
          throw new Error(${JSON.stringify(`cannot open ${dir}/a.png, token=abc`)})
        },
      })
    }`,
  )
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
  })
  try {
    const { backend } = await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.length > 0 && !backend.starting)
    for (const [name, prompt] of [
      ['灯塔', 'a lighthouse'],
      ['海雾', 'lost'],
    ] as const) {
      const recipe = { ...newPictureRecipe(defaultSettings([]), backend, prompt), count: 1 }
      const params = { name, recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
      const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
      if (!outcome.ok) throw new Error(outcome.message)
      await kernel.run([(outcome.result as { id: string }).id])
    }
    const { runs } = await sessionOnce(kernel, 'runs', ({ runs }) => runs.filter((r) => r.state === 'failed').length === 2)
    const gone = '找不到要用的文件或文件夹，它可能已被移走或删除'
    expect(runs).toMatchObject([
      { message: '操作未完成，请重试', detail: 'cannot open a.png, token=••••' },
      { message: gone, detail: expect.stringContaining('ENOENT') },
    ])
    const lines = (await kernel.logs()).entries.map((e) => e.message)
    const failed = [
      expect.stringContaining('（cannot open a.png, token=••••'),
      '「灯塔」生成失败：操作未完成，请重试',
      expect.stringMatching(`「海雾」生成失败：${gone}（ENOENT.*lost.png`),
    ]
    expect(lines).toEqual(expect.arrayContaining(['reads a.json, token=••••', ...failed]))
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
    await expect(kernel.agentPrompt('把这组图都换成夜景')).rejects.toThrow('先在「设置 › 小派」中登录模型提供商')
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

it('charges at its start what a machine that no longer answers still owes, to the project it opens', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const cost = { amount: 0.15, currency: 'CNY' }
  const gone = {
    id: 'm-aaaaaaaaaa',
    name: 'A6000',
    transport: { kind: 'direct', url: 'http://127.0.0.1:1' },
    billed: true,
    owed: [{ cost }],
  }
  await mkdir(join(dir, 'data'), { recursive: true })
  await writeFile(join(dir, 'data', 'machines.json'), JSON.stringify({ machines: [gone] }))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
  try {
    const { project } = await kernel.session()
    const lines = () => readFile(join(project.dir, 'agent', 'ledger.jsonl'), 'utf8')
    await vi.waitFor(async () => expect(JSON.parse(await lines())).toMatchObject({ title: 'A6000 空闲和准备', cost: [cost] }))
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('keeps every edit made while the project that is open is opened again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  try {
    const { project } = await kernel.session()
    const args = { type: 'text', position: { x: 0, y: 0 }, params: { name: '提示词片段 1', text: '' } }
    let made = 0
    const edit = async () => {
      if ((await kernel.execute({ command: 'node.create', args })).ok) made++
    }
    for (let again = 0; again < 3; again++) {
      let opening = true
      const opened = kernel.openProject(project.dir).finally(() => (opening = false))
      do {
        await edit()
        await new Promise((resolve) => setImmediate(resolve))
      } while (opening)
      await opened
    }
    await edit()
    await kernel.close()
    const { document } = JSON.parse(await readFile(join(project.dir, 'project.json'), 'utf8')) as { document: { nodes: object } }
    expect(Object.keys(document.nodes)).toHaveLength(made)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each<[string, (project: string, data: string) => Promise<void>]>([
  [
    'its ledger has a cut line and cannot be written',
    async (project) => {
      await mkdir(join(project, 'agent'))
      await writeFile(join(project, 'agent', 'ledger.jsonl'), '{"at":', { mode: 0o400 })
    },
  ],
  ['its ledger cannot be read', (project) => mkdir(join(project, 'agent', 'ledger.jsonl'), { recursive: true }).then(() => undefined)],
  [
    'the list of projects cannot be written',
    async (_, data) => {
      await rm(join(data, 'prefs.json'), { force: true })
      await mkdir(join(data, 'prefs.json', 'in-the-way'), { recursive: true })
    },
  ],
])('keeps the project that is open when another does not open, as %s', async (_, breaks) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  try {
    const { project } = await kernel.session()
    const other = join(dir, '别处')
    await mkdir(other)
    await breaks(other, join(dir, 'data'))
    await expect(kernel.openProject(other)).rejects.toThrow()
    expect((await kernel.session()).project).toEqual(project)
    expect((await kernel.listProjects()).map((p) => p.dir)).toEqual([project.dir])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('leaves no empty project behind for each new one that could not be opened', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  try {
    const { project } = await kernel.session()
    await rm(join(dir, 'data', 'prefs.json'), { force: true })
    await mkdir(join(dir, 'data', 'prefs.json', 'in-the-way'), { recursive: true })
    await expect(kernel.newProject()).rejects.toThrow()
    expect([(await kernel.session()).project, await readdir(join(dir, 'projects'))]).toEqual([project, [basename(project.dir)]])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('takes away what a kernel that was killed had not finished writing, and nothing it did not note', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const projects = join(dir, 'projects')
  const theirs = `.picreation-${randomUUID()}`
  await mkdir(join(projects, theirs), { recursive: true })
  // A note that cannot be read, met first.
  const unreadable = '00000000-0000-4000-8000-000000000000'
  await mkdir(join(dir, 'data', 'unfinished', unreadable), { recursive: true })
  let left = ''
  const written = Promise.withResolvers<void>()
  void new Unfinished(join(dir, 'data', 'unfinished'), () => undefined).in(projects, async (path) => {
    left = path
    await mkdir(join(path, 'assets'), { recursive: true })
    written.resolve()
    // As one that is killed goes no further.
    return new Promise(() => undefined)
  })
  await written.promise
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: projects, version: '1.2.3', fakeBackend: true })
  try {
    await vi.waitFor(async () => expect(await readdir(join(dir, 'data', 'unfinished'))).toEqual([unreadable]))
    expect([existsSync(left), existsSync(join(projects, theirs))]).toEqual([false, true])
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
    await Promise.all(['a', 'b'].map((name) => mkdir(join(dir, name))))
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
    // Read only earlier, it would miss what that session put down to this project as it closed.
    await mkdir(join(dir, 'a'))
    await kernel.openProject(join(dir, 'a'))
    expect(order.slice(-2)).toEqual(['closed', 'read'])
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
      { plugin: 'test.envs', id: 'torch', name: 'Torch 运行环境', python: '3.12', state: 'absent', previous: false },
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
    await withProject(project)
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
  await withProject(project)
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

it('tells a server what its project is called, which its folder may not say, and asks it nothing about where that is', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const project = join(dir, 'projects', '未命名项目 3')
  await withProject(project, '海边灯塔')
  const reports: KernelReport[] = []
  const gateway = new GatewayLink(
    (report) => reports.push(report),
    () => undefined,
  )
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), project, version: '1.2.3', gateway })
  try {
    expect(reports).toMatchObject([{ type: 'ask', ask: { op: 'renamed', name: '海边灯塔' } }])
    // Asked where that project is now, the gateway would stop this kernel, which is still to answer the page.
    await expect(kernel.openProject(join(dir, '别处'), project)).rejects.toThrow('先打开其他项目')
    expect(reports).toHaveLength(1)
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
    await kernel.run([id], { prices: { [id]: { cost: { amount: 0.5, currency: 'CNY' } } } })
    await running
    const ended = new Promise<void>((resolve) => kernel.on('runs', (runs) => runs.length === 0 && resolve()))
    await kernel.cancel(id)
    await ended
    const idle = { runs: 0, turns: 0, films: 0, exports: [], unsaved: false }
    expect(busyChanged.mock.calls).toEqual([[{ ...idle, runs: 1 }], [idle]])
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
        ask.op === 'person' || ask.op === 'patch' ? patched(people.get(ask.account) ?? {}, ask.op === 'patch' ? ask.patch : {}) : null
      queueMicrotask(() => push({ type: 'answer', id: report.id, value }))
    },
    (listener) => listeners.push(listener),
  )
  return { link, push }
}

/** A picture of model `m` in a new project `project` whose run the app closed on, kept as `kept` says, for the next start. */
async function keptOver(dir: string, project: string, kept: Omit<KeptRun, 'job'>): Promise<string> {
  const options = { dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), project, version: '1.2.3' }
  await withProject(project)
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

it('on a server, opens a project whose lock was left by a kernel in a container since made anew', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const project = join(dir, 'projects', '海边')
  await withProject(project)
  await writeFile(join(project, LOCK), '1\nold-container\n0\nold-container\n')
  const { link } = gatewayOf(new Map())
  const options = { dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), project, version: '1.2.3', principalHeader: true }
  const kernel = await createKernel({ ...options, gateway: link })
  try {
    expect(await readFile(join(project, LOCK), 'utf8')).toMatch(new RegExp(`^${process.pid}\n`))
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('on a server, neither opens nor exports a project a laptop may have open on a folder both share', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const [free, taken] = [join(dir, 'projects', '海边'), join(dir, 'projects', '山里')]
  for (const project of [free, taken]) await withProject(project)
  await writeFile(join(taken, LOCK), '104\nlaptop-id\n0 kernel\n笔记本\n')
  const options = { projectsDir: join(dir, 'projects'), version: '1.2.3', principalHeader: true, gateway: gatewayOf(new Map()).link }
  const refused = {
    code: 'refused',
    message: '「笔记本」可能正在使用这个项目',
    remedy: expect.stringContaining(join(taken, LOCK)) as string,
  }
  await expect(createKernel({ ...options, dataDir: join(dir, 'taken'), project: taken })).rejects.toMatchObject(refused)
  const kernel = await createKernel({ ...options, dataDir: join(dir, 'free'), project: free })
  try {
    await expect(kernel.exportProject({ dir: taken, folder: dir })).rejects.toMatchObject(refused)
    expect(await readFile(join(taken, LOCK), 'utf8')).toContain('笔记本')
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('shows the previous paid choice after a gateway write fails without resubmitting the same migration', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const project = join(dir, 'projects', '海边')
  await withProject(project)
  await writePlugin(dir, 'cloud', cloud('{ ok: true }', [{ id: 'c', identity: 'shared', name: 'C', tiers: ['high'] }]))
  const previous = { on: 'cloud', model: 'cloud:cloud:c', prices: [] }
  const person = { preferences: { taskModels: { 'remove-background': previous } } }
  const listeners: ((message: ShellMessage) => void)[] = []
  const returned = Promise.withResolvers<void>()
  const writes: unknown[] = []
  const gateway = new GatewayLink(
    (report) => {
      if (report.type !== 'ask') return
      const { ask, id } = report
      if (ask.op === 'patch') {
        writes.push(ask.patch)
        // A second attempt must fail the test, not start an endless chain of rejection notifications.
        if (writes.length > 1) return returned.resolve()
      }
      const answer =
        ask.op === 'patch'
          ? { error: { code: 'unavailable' as const, message: '磁盘已满' } }
          : { value: ask.op === 'person' ? person : null }
      queueMicrotask(() => listeners.forEach((listener) => listener({ type: 'answer', id, ...answer })))
    },
    (listener) => listeners.push(listener),
  )
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    project,
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
    principalHeader: true,
    gateway,
  })
  try {
    await sessionOnce(kernel, 'backend', ({ backend }) => backend.models.some((m) => m.id === 'cloud:shared'))
    kernel.on('person', ({ account, preferences }) => {
      if (account === 'm' && preferences.taskModels['remove-background']?.model === previous.model) returned.resolve()
    })
    await kernel.loadPerson('m')
    await returned.promise
    expect(writes).toEqual([{ preferences: { taskModels: { 'remove-background': { ...previous, model: 'cloud:shared' } } } }])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('on a server, places a member’s models as they last chose at another of the server’s kernels', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const { link, push } = gatewayOf(new Map([['m', { runsOn: { m: 'a' } }]]))
  const project = join(dir, 'projects', '海边')
  await withProject(project)
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    project,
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

it('tells a server that the last changes could not be saved, until they are', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const busyChanged = vi.fn()
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3', busyChanged })
  try {
    const save = vi.spyOn(Project.prototype, 'save').mockRejectedValue(new Error('no'))
    const write = (text: string) =>
      kernel.execute({ command: 'node.create', args: { type: 'text', position: { x: 0, y: 0 }, params: { name: '片段', text } } })
    await write('森林')
    await vi.waitFor(() => expect(busyChanged).toHaveBeenLastCalledWith(expect.objectContaining({ unsaved: true })))
    save.mockRestore()
    await write('海边')
    await vi.waitFor(() => expect(busyChanged).toHaveBeenLastCalledWith(expect.objectContaining({ unsaved: false })))
    expect(busyChanged).toHaveBeenCalledTimes(2)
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
  await withProject(project)
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    project,
    version: '1.2.3',
    sharesChanged,
  })
  try {
    const asset = await kernel.importImage(png(1))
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

it('renames an open project through its other path without surrendering its lock to another kernel', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const projectsDir = join(dir, 'projects')
  const start = (name: string) => createKernel({ dataDir: join(dir, name), projectsDir, version: '1.2.3', fakeBackend: true })
  const one = await start('one')
  const two = await start('two')
  try {
    const project = join(projectsDir, '灯塔')
    const alias = join(dir, 'link')
    await withProject(project)
    await symlink(project, alias, process.platform === 'win32' ? 'junction' : 'dir')
    await one.openProject(alias)
    const { documentId } = await one.session()
    await one.renameProject('海边', project)
    await one.openProject(project)
    expect(await one.session()).toMatchObject({ documentId, project: { name: '海边' } })
    await expect(two.openProject(project)).rejects.toMatchObject({ code: 'refused' })
    await expect(two.renameProject('山间', alias)).rejects.toMatchObject({ code: 'refused' })
    await expect(two.exportProject({ dir: alias, folder: dir })).rejects.toMatchObject({ code: 'refused' })
    await one.newProject()
    await two.openProject(project)
    expect((await two.session()).project.name).toBe('海边')
  } finally {
    await Promise.all([one.close(), two.close()])
    await rm(dir, { recursive: true, force: true })
  }
})

it('keeps edits in the locked project when its directory link is redirected to another project', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const projectsDir = join(dir, 'projects')
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir, version: '1.2.3', fakeBackend: true })
  try {
    const [a, b, link] = [join(projectsDir, 'A'), join(projectsDir, 'B'), join(projectsDir, 'link')]
    const pointTo = (target: string) => symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')
    await Promise.all([withProject(a), withProject(b)])
    await pointTo(a)
    await kernel.openProject(link)
    const { documentId, project } = await kernel.session()
    expect(project.dir).toBe(link)
    const args = { type: 'text', position: { x: 0, y: 0 }, params: { name: '提示词', text: '海边' } }
    expect(await kernel.execute({ command: 'node.create', args })).toMatchObject({ ok: true })
    await kernel.saved()
    await rm(link)
    await pointTo(b)
    await kernel.renameProject('山间', b)
    const active = await kernel.session()
    expect(active).toMatchObject({ documentId, project: { name: 'A' } })
    expect(active.project.dir).not.toBe(link)
    expect(await kernel.execute({ command: 'node.create', args })).toMatchObject({ ok: true })
    const { document } = await kernel.session()
    await kernel.openProject(link)
    const other = await kernel.session()
    expect(other.project.name).toBe('山间')
    expect(other.document.nodes).toEqual({})
    await kernel.openProject(a)
    expect((await kernel.session()).document).toEqual(document)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each(['succeeds', 'fails'])('keeps another kernel out until an offline rename %s', async (result) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const projectsDir = join(dir, 'projects')
  const start = (name: string) => createKernel({ dataDir: join(dir, name), projectsDir, version: '1.2.3', fakeBackend: true })
  const one = await start('one')
  const two = await start('two')
  try {
    const shared = join(projectsDir, '灯塔')
    await withProject(shared)
    const { save } = Project.prototype
    vi.spyOn(Project.prototype, 'save').mockImplementationOnce(async function (this: Project, document) {
      await expect(two.openProject(shared)).rejects.toMatchObject({ code: 'refused', message: expect.stringContaining('使用这个项目') })
      if (result === 'fails') throw new Error('ENOSPC')
      await save.call(this, document)
    })
    const [renaming] = await Promise.allSettled([one.renameProject('海边', shared)])
    expect(renaming).toMatchObject(result === 'fails' ? { status: 'rejected', reason: new Error('ENOSPC') } : { status: 'fulfilled' })
    await two.openProject(shared)
    expect((await two.session()).project.name).toBe(result === 'fails' ? '灯塔' : '海边')
  } finally {
    await Promise.all([one.close(), two.close()])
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
    await mkdir(bigger)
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

it('runs a masked colour change for free with the colour set over MCP, never saving an invalid one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const plugins = join(dir, 'plugins')
  await mkdir(plugins)
  await symlink(fileURLToPath(new URL('../../../plugins/steps-basic', import.meta.url)), join(plugins, 'steps-basic'))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    builtInPlugins: plugins,
    version: '1.2.3',
  })
  try {
    const active = ({ plugins }: SessionInfo) => plugins.plugins.some((p) => p.id === 'picreation.steps-basic' && p.state === 'active')
    await sessionOnce(kernel, 'plugins', active)
    const asset = await kernel.importImage(png(180))
    const mask = await kernel.importImage(encodePng(Uint8Array.of(255, 255, 255, 255), 1, 1))
    const step = { id: 's', on: true, kind: 'picreation.steps-basic:recolor', version: 1, settings: { mask, color: '#0033ff' } }
    const params = { name: '灯塔', recipe: null, results: [{ asset, width: 1, height: 1 }], current: 0, size: 100, steps: [step] }
    const made = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!made.ok) throw new Error(made.message)
    const { id } = made.result as { id: string }
    const picture = async () => readImage((await kernel.session()).document.nodes[id])!
    const bad = { ...step, settings: { mask, color: '#ffeedd80' } }
    const refused = await kernel.execute({ command: 'image.setSteps', args: { id, steps: [bad] } })
    expect(refused).toMatchObject({ ok: false, code: 'invalid_args', message: expect.stringContaining('#RRGGBB') })
    expect((await picture()).steps).toEqual([step])

    const principal = agent(['view', 'edit', 'run'])
    const tool = async (name: string, args: object) => {
      const { body } = await modern({ fetch: kernel.mcp }, principal, 'tools/call', { name, arguments: args })
      if (!body.result) throw new Error(body.error?.message ?? `No MCP result for ${name}`)
      return (body.result['content'] as { text: string }[])[0]!.text
    }
    const [item] = /\bp\d+\b/.exec(await tool('find_items', { text: '灯塔' }))!
    const color = '#09Ff32'
    await tool('edit_steps', { item, ops: [{ change: 1, settings: { color } }] })
    expect(await tool('inspect_item', { item })).toContain(color)
    expect((await picture()).steps[0]?.settings).toEqual({ mask, color })
    const [check] = await kernel.checkSteps(id)
    expect(check).toMatchObject({ costs: [], output: { width: 1, height: 1 } })
    expect(check?.blocker).toBeUndefined()
    await kernel.runSteps(id, 's', { free: true })
    await expect.poll(async () => (await picture()).outputs['s']?.made.step.settings).toEqual({ mask, color })
    expect((await picture()).outputs['s']?.asset).not.toBe(asset)
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('hands a photo on upright to an edit step, and once it is deleted for good keeps nothing it made of it that no card needs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const read = { id: 'read', name: '读取', hue: 10, version: 1, media: ['image'], needs: [], settings: {}, defaults: {} }
  const manifest = {
    schemaVersion: 2,
    id: 'test.reads',
    version: '0.1.0',
    name: 'Reads',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: { editSteps: [read] },
  }
  // It says which file it would read as why it cannot run.
  const host = `export function activate(context) {
    const plan = ({ input }) => ({ blocker: input.path, output: { width: input.width, height: input.height }, calls: [] })
    context.editSteps.register('read', { plan, run: async () => ({ outputs: [] }) })
  }`
  await mkdir(join(dir, 'plugins/reads'), { recursive: true })
  await writeFile(join(dir, 'plugins/reads/manifest.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'plugins/reads/host.mjs'), host)
  const dataDir = join(dir, 'data')
  const kernel = await createKernel({ dataDir, projectsDir: join(dir, 'projects'), pluginDirs: [join(dir, 'plugins')], version: '1.2.3' })
  try {
    await sessionOnce(kernel, 'plugins', ({ plugins }) => plugins.plugins.some((p) => p.id === 'test.reads' && p.state === 'active'))
    const path = join(dir, '灯塔.jpg')
    await photo(6).jpeg().toFile(path)
    const asset = await kernel.importImage(new Uint8Array(await readFile(path)))
    const steps = [{ id: 'a', on: true, kind: 'test.reads:read', version: 1, settings: {} }]
    const params = { name: '灯塔', recipe: null, results: [{ asset, width: 40, height: 20 }], current: 0, size: 100, steps, outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    const [check] = await kernel.checkSteps((outcome as { result: { id: string } }).result.id)
    expect(await lies(check!.blocker!)).toEqual(UPRIGHT)

    const [hash] = asset.split('.') as [string]
    const deleteForGood = async () => {
      const [added] = await kernel.addMaterials([{ path }])
      const { id } = added as { id: string }
      await kernel.deleteMaterials([id])
      await kernel.emptyMaterials([id])
      return (await readdir(dataDir, { recursive: true })).filter((name) => name.includes(hash)).toSorted()
    }
    await kernel.addMaterials([{ path }])
    for (const width of [1024, 512, 256] as const) {
      expect(await kernel.materialThumbnail(hash, width)).not.toBeNull()
      expect(await kernel.thumbnail(asset, width)).not.toBeNull()
    }
    // One that cannot be deleted, as a program has it open, keeps no other.
    const stuck = join('thumbs', '64', hash)
    await mkdir(join(dataDir, stuck), { recursive: true })
    expect(await deleteForGood()).toEqual([stuck, join('upright', `${hash}.upright.jpg`)])
    await rm(join(dataDir, stuck), { recursive: true })
    await kernel.newProject()
    expect(await deleteForGood()).toEqual([])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it.each<[string, (kernel: Kernel, before: string, dir: string) => Promise<string | undefined>]>([
  [
    'the app moves it',
    async (kernel, before, dir) => {
      await mkdir(join(dir, 'bigger'))
      return (await kernel.relocateProjects([before], join(dir, 'bigger')))[0]?.to
    },
  ],
  [
    'the person moved it',
    async (kernel, before, dir) => {
      const to = join(dir, '灯塔')
      await rename(before, to)
      await kernel.openProject(to, before)
      return to
    },
  ],
  [
    'it was deleted, and restored beside a new one that has its name and none of that',
    async (kernel, before) => {
      const { batch } = await kernel.trashProject(before)
      await kernel.newProject()
      const { project, runs } = await kernel.session()
      expect([project.dir, runs, await kernel.listShares()]).toEqual([before, [], []])
      await kernel.restoreProject(batch)
      return `${before} 3`
    },
  ],
])('takes the share links, the failures and what 素材库 keeps of a project along to the folder it is in now when %s', async (_, move) => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const dataDir = join(dir, 'data')
  const kernel = await createKernel({ dataDir, projectsDir: join(dir, 'projects'), version: '1.2.3', fakeBackend: true })
  try {
    const before = (await kernel.session()).project.dir
    const asset = await kernel.importImage(png(1))
    const results = [{ asset, width: 1, height: 1 }]
    const params: ImageParams = { name: '灯塔', recipe: null, results, current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    const node = (outcome.result as { id: string }).id
    const share = await kernel.createShare([{ node }], '分享')
    const openKey = async () => (await kernel.listProjects()).find((project) => project.open)!.key
    const path = join(dir, '海.png')
    await writeFile(path, '\x89PNG', 'latin1')
    const [added] = await kernel.addMaterials([{ path, how: 'result', project: { key: await openKey(), name: '灯塔', node } }])
    await kernel.newProject()
    // As a run of the picture failed before the project was closed.
    const kept = await KeptRuns.open(KeptRuns.fileOf(dataDir, before), (error) => {
      throw error
    })
    await kept.fail([{ node, kind: 'generate', message: '显存不足' }])
    await kernel.openProject((await move(kernel, before, dir)) ?? '')
    expect([(await kernel.listShares()).map((s) => s.id), (await kernel.session()).runs]).toEqual([
      [share.id],
      [{ node, state: 'failed', kind: 'generate', message: '显存不足' }],
    ])
    const [material] = await kernel.readMaterials([(added as { id: string }).id])
    expect(material?.sources[0]?.project?.key).toBe(await openKey())
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('says once, as the project opens, that some of its tasks are lost, though it was exported before', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(dir, 'data'), projectsDir: join(dir, 'projects'), version: '1.2.3' })
  const lost = async () => (await kernel.session()).lostTasks
  try {
    const { project } = await kernel.session()
    await kernel.newProject()
    await writeFile(KeptRuns.fileOf(join(dir, 'data'), project.dir), '[{"paid":')
    await kernel.exportProject({ dir: project.dir, folder: dir })
    expect(await lost()).toBeUndefined()
    await kernel.openProject(project.dir)
    expect([await lost(), await lost()]).toEqual([{ project: project.name, mayBill: true }, undefined])
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('deletes what is kept of a project along with it as it has been in the trash for 30 days', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const [dataDir, projectsDir] = [join(dir, 'data'), join(dir, 'projects')]
  const at = join(projectsDir, '.trash', '海边-20200101000000')
  const runs = KeptRuns.fileOf(dataDir, at)
  const shares = async () => {
    const kept = new Shares(join(dataDir, 'shares'), () => undefined)
    await kept.load()
    return kept
  }
  for (const folder of [at, dirname(runs)]) await mkdir(folder, { recursive: true })
  const damaged = `${runs}.damaged-1`
  for (const file of [runs, damaged]) await writeFile(file, '[]')
  await (await shares()).create(at, '作品', [])
  const kernel = await createKernel({ dataDir, projectsDir, version: '1.2.3', fakeBackend: true })
  try {
    await kernel.listProjects()
    expect([at, runs, damaged].map((path) => existsSync(path))).toEqual([false, false, false])
    expect((await shares()).list(at)).toEqual([])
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
    const asset = await kernel.importImage(png(1))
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
    await mkdir(join(dir, 'bigger'))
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

  it('keeps one reusable file while any card references it, without carrying the card into another project', async () => {
    const asset = await kernel.importImage(png(7))
    const first = await pictureOf(asset)
    await pictureOf(asset)
    const { key } = (await kernel.listProjects()).find((p) => p.open)!
    const sources = [{ asset, kind: 'image', name: '灯塔', width: 1, height: 1 }]
    expect(await kernel.projectMedia(key)).toEqual(sources)
    await remove(first)
    expect(await kernel.cleanUnused()).toMatchObject({ count: 0 })
    await kernel.newProject()
    expect(await kernel.projectMedia(key)).toEqual(sources)
    expect(await kernel.adoptAssets([asset])).toEqual([])
    expect(await readFile(kernel.assetPath(asset)!)).toEqual(Buffer.from(png(7)))
  })

  it('brings a trashed file back when an undone deletion needs it', async () => {
    const asset = await kernel.importImage(png(1))
    const assets = dirname(kernel.assetPath(asset)!)
    await remove(await pictureOf(asset))
    expect(await kernel.cleanUnused()).toMatchObject({ count: 1 })
    expect(await readdir(assets)).toEqual([])
    await kernel.undo()
    const { body } = await modern({ fetch: kernel.mcp }, agent(['view']), 'resources/read', { uri: `picreation://asset/${asset}` })
    expect(body.result?.['contents']).toMatchObject([{ blob: Buffer.from(png(1)).toString('base64') }])
    expect(await readdir(assets)).toEqual([])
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

  it('copies only the requested, validated model from a pasted card, never a renamed or malformed file', async () => {
    const other = join(dir, 'projects', 'models', 'assets')
    await mkdir(other, { recursive: true })
    const id = (bytes: Uint8Array) => `${createHash('sha256').update(bytes).digest('hex')}.glb`
    const model = triangle()
    const good = id(model),
      changed = id(triangle(2)),
      invalid = id(png(1))
    await writeFile(join(other, good), model)
    await writeFile(join(other, changed), triangle(3))
    await writeFile(join(other, invalid), png(1))
    expect(await kernel.adoptAssets([good, changed, invalid])).toEqual([changed, invalid])
    const stored = kernel.assetPath(good)!
    expect(await readFile(stored)).toEqual(model)
    expect(await readdir(dirname(stored))).toEqual([good])
    await writeFile(stored, triangle(4))
    expect(await kernel.adoptAssets([good])).toEqual([])
    expect(await readFile(stored)).toEqual(model)
  })

  it('does not make a project model available as a picture to an agent', async () => {
    const model = triangle()
    const id = `${createHash('sha256').update(model).digest('hex')}.glb`
    await writeFile(kernel.assetPath(id)!, model)
    await expect(kernel.pictureInfo(id)).rejects.toMatchObject({ code: 'not-found' })
    const { body } = await modern({ fetch: kernel.mcp }, agent(['view']), 'resources/read', { uri: `picreation://asset/${id}` })
    expect(body.error?.message).toContain('no file of the open project')
  })

  it('checks model links when committing a group paste, including those only a prior scene used', async () => {
    const bytes = triangle()
    const mesh = `${createHash('sha256').update(bytes).digest('hex')}.glb`
    const path = kernel.assetPath(mesh)!
    await writeFile(path, bytes)
    expect(await kernel.adoptAssets([mesh])).toEqual([])
    await rm(path)
    const preview = { kind: 'image' as const, asset: await kernel.importImage(png(1)), width: 768, height: 768 }
    const model = { ...preview, mesh }
    const base = defaultRecipe({ model: 'm', width: 768, height: 768, tier: 'high', count: 1 }, { models: [], backends: [] })
    const recipe = { ...base, creation: { studio: studioDefault('scene3d', model) } }
    const params = { name: '船', size: 256, current: 0, recipe: null, results: [preview] }
    const first = { key: 'a', type: IMAGE, position: { x: 0, y: 0 }, params }
    const paste = (change: object) =>
      kernel.execute({
        command: 'canvas.paste',
        args: { nodes: [first, { ...first, key: 'b', params: { ...params, ...change } }], edges: [] },
      })
    const rendered = triangle(2)
    const output = `${createHash('sha256').update(rendered).digest('hex')}.glb`
    await writeFile(kernel.assetPath(output)!, rendered)
    const historical = { ...preview, mesh: output, made: { recipe, inputs: [], at: 1 } }
    const before = (await kernel.session()).document
    for (const change of [{ results: [model] }, { recipe }, { results: [historical] }]) {
      expect(await paste(change)).toMatchObject({ ok: false, message: expect.stringContaining('缺少 3D 模型') })
    }
    expect((await kernel.session()).document).toEqual(before)
    await writeFile(path, bytes)
    await kernel.cleanUnused()
    const outcome = await paste({ recipe, results: [model] })
    if (!outcome.ok) throw new Error(outcome.message)
    const id = (outcome.result as { ids: string[] }).ids[1]!
    expect(await readFile(kernel.assetPath(mesh)!)).toEqual(bytes)
    await rm(path)
    expect(await kernel.execute({ command: 'image.setRecipe', args: { id, recipe: { seed: 5 } } })).toMatchObject({ ok: true })
    const studio = studioDefault('scene3d', { ...model, mesh: `${'e'.repeat(64)}.glb` })
    expect(await kernel.execute({ command: 'image.setRecipe', args: { id, recipe: { creation: { studio } } } })).toMatchObject({
      ok: false,
      message: expect.stringContaining('缺少 3D 模型'),
    })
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
  ])('a new card or replacement recipe can only name a source the project holds for its model: %s', async (_, asset, model, expected) => {
    await mkdir(join(dir, 'projects', 'flows', 'assets'), { recursive: true })
    await writeFile(join(dir, 'projects', 'flows', 'assets', held), text)
    expect(await kernel.adoptAssets([held])).toEqual([])
    const base = defaultRecipe({ model: 'flow', tier: 'high', width: 512, height: 512, count: 1 }, catalog, '灯塔')
    const recipe = { ...base, source: { model, plugin: 'acme.flow', asset } }
    const params: ImageParams = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const args = { type: IMAGE, position: { x: 0, y: 0 }, params }
    const created = await kernel.execute({ command: 'node.create', args: { ...args, params: { ...params, recipe: base } } })
    if (!created.ok) throw new Error(created.message)
    const { id } = created.result as { id: string }
    for (const request of [
      { command: 'node.create', args },
      { command: 'node.setParams', args: { id, params: { recipe } } },
    ]) {
      const answer = await kernel.execute(request).then(
        ({ ok }) => ({ ok }),
        ({ code, message }: { code: string; message: string }) => ({ code, message }),
      )
      expect(answer).toEqual(expected)
    }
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
  async function withLanding(dir: string) {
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
        generate: async () => { throw new Error('不出图') },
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

  async function create(kernel: Kernel): Promise<string> {
    const recipe = { ...newPictureRecipe(defaultSettings([]), (await kernel.session()).backend), model: 'Base', refs }
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }

  const recipeOf = async (kernel: Kernel, id: string) => readImage((await kernel.session()).document.nodes[id])?.recipe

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
          { id: 'download', title: '下载便签样式', effect: 'edit' },
          { id: 'start', title: '先添加一张便签', effect: 'edit' },
          { id: 'release', title: '再添加一张便签', effect: 'edit' },
        ],
      },
    }
    const host = `export function activate(context) {
      const note = () => context.document.execute('node.create', { type: 'note', position: { x: 0, y: 0 }, params: { name: '便签', text: '' } })
      context.commands.register('addNote', note)
      context.commands.register('addPair', async () => { await note(); await note() })
      context.commands.register('download', () => context.downloads.enqueue({
        into: 'data', file: 'style.txt', name: '便签样式', urls: ['https://example.invalid/style.txt'], size: 2
      }))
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

  async function tool(kernel: Kernel, name: string, args: object) {
    const principal: Principal = { ...agent(['view', 'edit', 'run']), mode: { is: 'bypass' } }
    const { body } = await modern({ fetch: kernel.mcp }, principal, 'tools/call', { name, arguments: args })
    if (!body.result) throw new Error(body.error?.message ?? `No MCP result for ${name}`)
    return (body.result['content'] as { text: string }[])[0]!.text
  }

  const command = (id: string) => ({ id: 'runPluginCommand', args: [`test.notes.${id}`], once: id })

  it('keeps a plugin edit in the agent’s task and out of the person’s undo', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const kernel = await withNotes(dir)
    try {
      const actors: string[] = []
      kernel.on('update', ({ broadcast }) => actors.push(broadcast.actor))
      await kernel.runPluginCommand('test.notes.addNote')
      const task = /\bt\d+\b/.exec(await tool(kernel, 'start_task', { title: '写便签' }))![0]
      const answer = await tool(kernel, 'do_actions', { task, lines: [command('addNote')] })
      const [{ result }] = JSON.parse(answer) as [{ result: { id: string } }]
      expect(actors).toEqual(['plugin:test.notes', 'external:a1'])
      const { entries } = await kernel.activity({ limit: 10 })
      const turn = entries.find((entry) => entry.tool === 'start_task')!.turn!
      expect(entries.find((entry) => entry.targets?.some(({ id }) => id === result.id))).toMatchObject({
        actor: 'external:a1',
        turn,
        tool: 'do_actions',
      })
      await kernel.undo()
      expect(Object.keys((await kernel.session()).document.nodes)).toEqual([result.id])
      expect(await kernel.undoTurn(turn)).toMatchObject({ ok: true, result: { label: '外部 Agent：写便签' } })
      expect((await kernel.session()).document.nodes).toEqual({})
    } finally {
      await kernel.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rolls back only the plugin writes of the failed batch in that task', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const kernel = await withNotes(dir)
    try {
      await tool(kernel, 'do_actions', { lines: [command('addNote')] })
      const before = (await kernel.session()).document.nodes
      expect(Object.keys(before)).toHaveLength(1)
      const lines = [command('addPair'), { id: 'execute', args: [] }]
      const answer = await tool(kernel, 'do_actions', { all: true, lines })
      expect(JSON.parse(answer)).toMatchObject([{ status: 'partial' }, { status: 'failed' }])
      expect((await kernel.session()).document.nodes).toEqual(before)
    } finally {
      await kernel.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns both a plugin command’s result and a waitable handle for the file it queued', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
    const kernel = await withNotes(dir)
    try {
      // A complete file exercises the real queue without going out to the network.
      await writeFile(join(dir, 'data/plugins/test.notes/style.txt'), 'ok')
      const answer = await tool(kernel, 'do_actions', { lines: [command('download')] })
      const [{ result }] = JSON.parse(answer) as [{ result: { result: string; downloadHandle: string } }]
      expect(result.downloadHandle).toMatch(/^r\d+$/)
      expect(await tool(kernel, 'wait_for_run', { runs: [result.downloadHandle] })).toContain(
        `${result.downloadHandle} downloadModel: done`,
      )
      expect((await kernel.session()).downloads.downloads).toMatchObject([{ id: result.result, state: 'done' }])
    } finally {
      await kernel.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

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
