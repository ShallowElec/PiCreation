// The contract between a plugin's manifest and its host code: activated, a plugin registers only the backends, edit
// steps, exporters, importers, commands and agent tools its manifest declares and the hooks its site files ask for, and
// asks the kernel's facade only for what its capabilities allow. Each plugin is activated here in this process, against a context that records instead of serving.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { API_VERSION, readSite, type DocumentSnapshot, type PluginContext } from '@picreation/plugin-api'
import { createProvider } from '@picreation/provider-kit'
import type { Backends } from './backend'
import type { Components } from './components'
import type { Downloads } from './downloads'
import type { StepRuns } from './editSteps'
import type { ModelLibrary } from './modelLibrary'
import { activatePlugin } from './plugin-host/activate'
import { gpuClient } from './plugin-host/gpu'
import { netClient } from './plugin-host/net'
import { processClient } from './plugin-host/process'
import { pythonClient } from './plugin-host/python'
import { pluginApi } from './pluginApi'
import { discoverPlugins, type FoundPlugin } from './plugins'
import { ProcessSupervisor } from './processes'

// Activating an engine plugin probes the GPU and looks for its engine; here it starts no program and reaches no host.
vi.mock('node:child_process', async (original) => {
  const refuse = () => {
    throw new Error('the plugin contract test starts no programs')
  }
  return { ...(await original<object>()), spawn: refuse, execFile: refuse, exec: refuse, fork: refuse }
})
vi.stubGlobal(
  'fetch',
  vi.fn(async () => {
    throw new TypeError('the plugin contract test reaches no host')
  }),
)

const offline = async (): Promise<never> => {
  throw new TypeError('the plugin contract test reaches no host')
}

interface Contract {
  /** What it registered that its manifest does not declare, as `<kind> <id>`. */
  undeclared: string[]
  /** The facade calls the kernel refused, as `<method>: <why>`. */
  refused: string[]
}

let root: string
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-contract-'))
})
afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

/** Activates `plugin`'s host entry with a context that records what it registers and what the facade refuses it. */
async function contractOf(plugin: FoundPlugin): Promise<Contract> {
  const { manifest } = plugin
  const dataDir = await mkdtemp(join(root, 'data-'))
  const contract: Contract = { undeclared: [], refused: [] }
  const ids = (list?: { id: string }[]) => list?.map((c) => c.id) ?? []
  const sites = await Promise.all(
    (manifest.contributes?.sites ?? []).map(async (file) => readSite(JSON.parse(await readFile(join(plugin.dir, file), 'utf8')))),
  )
  const declared = {
    backend: ids(manifest.contributes?.backends),
    'edit step': ids(manifest.contributes?.editSteps),
    exporter: ids(manifest.contributes?.exporters),
    importer: ids(manifest.contributes?.importers),
    command: ids(manifest.contributes?.commands),
    'agent tool': manifest.contributes?.agentTools?.map((t) => t.name) ?? [],
    'site hook': sites.flatMap((read) => (read.ok && read.site.hook ? [read.site.id] : [])),
    component: ids(manifest.contributes?.components),
  }
  const register = (kind: keyof typeof declared, id: string) => {
    if (!declared[kind].includes(id)) contract.undeclared.push(`${kind} ${id}`)
  }
  // Programs it asks for are taken but never started: child_process refuses above.
  const supervisor = new ProcessSupervisor({
    log: () => {},
    net: { env: async () => ({}) },
    components: { need: async () => join(dataDir, 'component') },
    changed: () => {},
  })
  // The facade as the kernel runs it, over services that do nothing: only its schemas and capability checks matter.
  const api = pluginApi({
    dataDir,
    backends: { catalog: () => {}, library: () => {} } as unknown as Backends,
    components: { need: async () => join(dataDir, 'component') } as unknown as Components,
    gpu: { devices: async () => [] },
    arbiter: { acquire: async () => ({ release: () => {} }), holding: () => {}, exited: () => {} },
    library: { dir: join(dataDir, 'models'), register: async () => {}, classify: () => {} } as unknown as ModelLibrary,
    queue: { add: () => 'download', list: () => [], cancel: async () => {} } as unknown as Downloads,
    steps: { running: () => false } as unknown as StepRuns,
    declares: (_, backend) => declared.backend.includes(backend),
    execute: () => ({ ok: true, result: null, rev: 0 }),
    read: () => ({ document: { nodes: {}, edges: {} }, rev: 0 }),
    effectOf: () => 'edit',
    agentTools: { execute: () => ({ ok: true, result: null, rev: 0 }) },
    ask: async () => ({ action: 'unavailable' }),
    name: (plugin) => plugin,
    invoke: offline,
    processes: supervisor,
    // The environments the manifest declares, as built: one it does not declare is refused, as in the app.
    envs: {
      settled: async () => {},
      info: (plugin, id) => {
        const declared = (manifest.contributes?.pythonEnvs ?? []).find((env) => plugin === manifest.id && env.id === id)
        return declared && { plugin, id, name: declared.name, state: 'ready', previous: false }
      },
      python: (_, id) => join(dataDir, 'envs', id, 'bin', 'python'),
      install: async () => {},
      derive: async () => ({ added: [] }),
    },
    net: { download: offline, fetch: offline, env: offline, resolve: offline },
    tell: () => {},
  })
  const caller = { id: manifest.id, actor: `plugin:${manifest.id}` as const, dir: plugin.dir, capabilities: manifest.capabilities ?? {} }
  /** A request to the facade, which rejects for the plugin as it would in its process. */
  const request = async (method: string, ...args: unknown[]) => {
    try {
      return await api.call(caller, method, args)
    } catch (error) {
      contract.refused.push(`${method}: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  }
  const notices: Promise<unknown>[] = []
  /** A notice to the facade, whose refusal the plugin never hears of, as in its process; `request` records it. */
  const notify = (method: string, ...args: unknown[]) => {
    notices.push(request(method, ...args).catch(() => undefined))
  }
  // `context.process` as a plugin's process has it; nothing awaits the kernel taking a supervised program until its
  // `ready()`, so the contract waits for those requests as for notices.
  const processes = processClient({
    request: (method, ...args) => {
      const asked = request(method, ...args)
      notices.push(asked.catch(() => undefined))
      return asked
    },
    notify,
  })
  // `context.net` as a plugin's process has it, so the facade checks the hosts it asks for.
  const net = netClient({ request, notify })
  const none = () => () => {}
  const context: PluginContext = {
    id: manifest.id,
    log: () => {},
    dataDir,
    settings: { get: () => undefined, onChange: none },
    credentials: { get: () => undefined, onChange: none },
    backends: {
      register: (backend) => {
        register('backend', backend.id)
        notify('backends.catalog', backend.id, backend.catalog())
        if (backend.library) notify('backends.library', backend.id, backend.library.state())
      },
    },
    editSteps: { register: (id) => register('edit step', id) },
    exporters: { register: (id) => register('exporter', id) },
    importers: { register: (id) => register('importer', id) },
    commands: { register: (id) => register('command', id) },
    agentTools: { register: (name) => register('agent tool', name) },
    sites: { hook: (site) => register('site hook', site) },
    document: {
      read: () => request('document.read') as Promise<DocumentSnapshot>,
      execute: (command, args, options) => request('document.execute', command, args, ...(options ? [options] : [])),
    },
    // Page methods are the plugin's own to name; the manifest declares none.
    handle: none,
    events: { emit: () => {} },
    process: processes.service,
    providers: { define: (definition, hooks) => createProvider(definition, hooks) },
    components: {
      need: async (id) => (await request('components.need', id)) as string,
      env: async (ids) => {
        for (const id of ids) await request('components.need', id)
        return {}
      },
      provide: (id) => register('component', id),
    },
    gpu: gpuClient({ request, notify }).service,
    ask: async (question) => (await request('ask', question)) === true,
    python: pythonClient(request).service,
    models: {
      dir: join(dataDir, 'models'),
      list: () => [],
      find: () => [],
      onChange: none,
      register: async (entry) => {
        await request('models.register', entry)
      },
      classify: (rule) => notify('models.classify', rule),
    },
    downloads: {
      enqueue: async (wanted) => (await request('downloads.enqueue', 'download', wanted)) as string,
      finished: () => new Promise(() => {}),
      list: () => [],
      onProgress: none,
      cancel: (id) => notify('downloads.cancel', id),
    },
    net: net.service,
    archive: {
      extract: async () => {
        throw new Error('the plugin contract test unpacks nothing')
      },
    },
  }
  const module = await activatePlugin(plugin.entry!, context, 10_000)
  await module.deactivate?.()
  await Promise.all(notices)
  await supervisor.close()
  return contract
}

const builtIn = await discoverPlugins([fileURLToPath(new URL('../../../plugins/', import.meta.url))])
const hosted = builtIn.plugins.filter((p) => p.entry).map((p) => [basename(p.dir), p] as const)

// Named after the plugin's folder first, so CI checks one plugin with -t "^<folder> ".
it.each(hosted)('%s registers only what it declares and asks the kernel only for what its capabilities allow', async (_, plugin) => {
  expect(await contractOf(plugin)).toEqual({ undeclared: [], refused: [] })
})

it.each([
  [
    'registers a backend it does not declare',
    "export function activate(c) { c.backends.register({ id: 'other', catalog: () => ({}), onCatalog: () => () => {} }) }",
    { undeclared: ['backend other'] },
  ],
  [
    'hooks a site its site files do not give a hook',
    "export function activate(c) { c.sites.hook('other', { offer: () => null }) }",
    { undeclared: ['site hook other'] },
  ],
  [
    'asks for a runtime without the process capability',
    "export async function activate(c) { await c.components.need('uv').catch(() => {}) }",
    { undeclared: [], refused: ['components.need: 插件未声明能力「process」'] },
  ],
  [
    'supervises a program without the process capability',
    "export function activate(c) { c.process.supervise({ name: 'x', command: 'x', args: [] }) }",
    { undeclared: [], refused: ['process.supervise: 插件未声明能力「process」'] },
  ],
  [
    'fetches from a host it does not declare',
    "export async function activate(c) { await c.net.fetch('https://example.com/a.json').catch(() => {}) }",
    { undeclared: [], refused: ['net.fetch: 插件未声明能力「net: example.com」'] },
  ],
])('the contract catches a plugin that %s', async (_, source, broken) => {
  // A folder of its own each time, since a module once imported stays loaded.
  const parent = await mkdtemp(join(root, 'plugins-'))
  const dir = join(parent, 'broken')
  await mkdir(join(dir, 'host'), { recursive: true })
  const manifest = {
    schemaVersion: 2,
    id: 'test.broken',
    version: '0.1.0',
    name: 'Broken',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host/index.mjs',
    contributes: { backends: [{ id: 'mine', name: '我的' }] },
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'host', 'index.mjs'), source)
  const { plugins } = await discoverPlugins([parent])
  expect(await contractOf(plugins[0]!)).toMatchObject(broken)
})
