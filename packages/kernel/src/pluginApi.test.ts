import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { builtinCommands, CommandBus } from '@picreation/core'
import type { DocumentSnapshot } from '@picreation/plugin-api'
import type { Backends } from './backend'
import type { Components } from './components'
import type { Downloads } from './downloads'
import type { StepRuns } from './editSteps'
import type { ModelLibrary } from './modelLibrary'
import { pluginApi, type Payer, type PluginApiError, type PluginApiOptions, type PluginApiServices, type PluginCaller } from './pluginApi'
import type { PluginManager } from './pluginManager'
import type { PrefsStore } from './prefs'
import type { ProcessSupervisor } from './processes'
import type { EnvInfo } from './shared/api'
import { KernelError } from './shared/rpc'
import type { AskAnswer, AskRequest } from './shared/ask'
import { GpuArbiter } from './gpu/arbiter'
import { SpendGate, type OutsideSpend, type SpendRequest } from './spend'

/** A caller from plugin `id`. */
const from = (id: string): PluginCaller => ({ id, actor: `plugin:${id}` })
const caller = from('test.a')
/** The runs of edit steps, with run `r1` of `test.a` under way and nothing else done. */
const STEP_RUNS: StepRuns = {
  running: (plugin, run) => plugin === 'test.a' && run === 'r1',
  redraw: vi.fn(),
  engine: vi.fn(),
  read: vi.fn(),
  write: vi.fn(),
  resize: vi.fn(),
}

/** A service whose every member fails the test if a call reaches it. */
const untouched = new Proxy(
  {},
  {
    get: () => () => {
      throw new Error('a refused call ran')
    },
  },
)

function services(overrides: Partial<PluginApiServices> = {}): PluginApiOptions {
  const { agentTools, steps, ask, spend, execute, read, ...common } = overrides
  const refused = (): never => {
    throw new Error('a refused call ran')
  }
  return {
    dataDir: '/data',
    projectApi: {
      agentTools: agentTools ?? { execute: refused },
      steps: steps ?? STEP_RUNS,
      ask: ask ?? refused,
      spend: spend ?? { run: refused },
      execute: execute ?? refused,
      read: read ?? refused,
    },
    backends: untouched as Backends,
    // Its plugin's exit reaches the components whatever the plugin did.
    components: { ...(untouched as Components), unregister: () => {} } as unknown as Components,
    library: untouched as ModelLibrary,
    queue: untouched as Downloads,
    processes: untouched as ProcessSupervisor,
    net: untouched as PluginApiServices['net'],
    tell: () => {},
    name: (plugin) => plugin,
    invoke: untouched as PluginApiServices['invoke'],
    declares: (plugin, backend) => plugin === 'test.a' && backend === 'a',
    ...common,
  }
}

const CATALOG = { ready: true, models: [], capabilities: [], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }

describe('pluginApi', () => {
  it.each([
    ['backends.catalog', ['a', 'ready']],
    ['backends.library', [7, {}]],
    ['components.need', []],
    ['downloads.cancel', [42]],
    ['downloads.enqueue', ['d1', { urls: ['file:///etc/passwd'], file: 'x', into: 'models', name: 'x' }]],
    ['models.classify', [{ kind: 'nonsense' }]],
    ['models.register', [{ path: 'relative/model.safetensors' }]],
    ['document.execute', ['']],
    ['gpu.devices', ['all']],
  ])('refuses %s with arguments %j that do not fit its schema, before it runs', async (method, args) => {
    await expect(pluginApi(services()).call(caller, method, args)).rejects.toMatchObject({ code: 'invalid' })
  })

  it('answers no on a worker without stepping aside to ask', async () => {
    const api = pluginApi({ ...services(), projectApi: undefined })
    const fromWorker = { ...caller, aside: async () => expect.fail('asked') }
    await expect(api.call(fromWorker, 'ask', [{ title: '继续？', accept: '继续' }])).resolves.toBe(false)
  })

  it.each([
    { name: 'NC', commercial: 'false' },
    { name: 'NC', commercial: true, terms: '' },
    { name: 'NC', commercial: true, terms: 'x'.repeat(801) },
    { name: 'NC', commercial: false, terms: `a${String.fromCharCode(0x202e)}b` },
    { name: 'NC', commercial: false, url: 'javascript:alert(1)' },
    { name: 'NC', commercial: false, url: 'https://user@example.org' },
  ])('rejects invalid licence metadata in both plugin reports (%j)', async (licence) => {
    const model = { id: 'm', name: 'M', licence }
    const api = pluginApi(services())
    await expect(api.call(caller, 'backends.catalog', ['a', { ...CATALOG, models: [model] }])).rejects.toMatchObject({ code: 'invalid' })
    await expect(api.call(caller, 'backends.library', ['a', { items: [model] }])).rejects.toMatchObject({ code: 'invalid' })
  })

  it('does not accept a plugin’s own claim that an install was approved', async () => {
    const api = pluginApi(services())
    await expect(api.call(caller, 'models.setup', ['env'])).rejects.toMatchObject({ code: 'refused' })
  })

  it('still validates questions on a worker', async () => {
    const api = pluginApi({ ...services(), projectApi: undefined })
    await expect(api.call(caller, 'ask', [{ title: '继续？' }])).rejects.toMatchObject({ code: 'invalid' })
  })

  it.each<[string, unknown[]]>([
    ['document.read', []],
    ['document.execute', ['picture.run', {}]],
    ['agentTools.execute', ['call', 'picture.run', {}]],
    ['edit.engine', ['r1', 'task', {}]],
    ['spend.begin', [{ title: '生成配音', estimate: { amount: 0.5, currency: 'CNY' } }]],
    ['spend.end', ['handle', null]],
  ])('refuses %s on a worker even when the caller can pay or ask', async (method, args) => {
    const api = pluginApi({ ...services(), projectApi: undefined })
    const fromWorker = { ...caller, payer: async () => expect.fail('paid'), aside: async () => expect.fail('asked') }
    await expect(api.call(fromWorker, method, args)).rejects.toMatchObject({
      name: 'PluginApiError',
      code: 'refused',
      message: expect.stringContaining('工作机'),
    })
  })

  it.each<[string, unknown[]]>([
    ['gpu.devices', []],
    ['gpu.acquire', ['lease', { label: '生成' }]],
    ['gpu.holding', [0]],
    ['gpu.release', ['lease']],
    ['python.ready', ['torch']],
    ['python.install', ['torch']],
    ['python.derive', ['torch', { name: 'extra', requirements: [] }]],
  ])('refuses %s in a server project without local compute', async (method, args) => {
    await expect(pluginApi(services()).call(caller, method, args)).rejects.toMatchObject({
      name: 'PluginApiError',
      code: 'refused',
      message: '服务器的运行环境由所有者管理',
    })
  })

  it.each(['models.forget', 'constructor'])('refuses the method %s it does not have, naming it', async (method) => {
    await expect(pluginApi(services()).call(caller, method, [])).rejects.toMatchObject({
      code: 'not-found',
      message: `内核没有提供 ${method}`,
    })
  })

  it.each([
    ['test.a', 'taken', [['a', CATALOG, false]]],
    ['test.b', 'refused', []],
  ])('a catalog for backend a from %s is %s, since a plugin reports only the backends it declares', async (id, outcome, taken) => {
    const catalog = vi.fn()
    const api = pluginApi(services({ backends: { catalog } as unknown as Backends }))
    const settled = await api.call(from(id), 'backends.catalog', ['a', CATALOG]).then(
      () => 'taken',
      (error: PluginApiError) => error.code,
    )
    expect(settled).toBe(outcome)
    expect(catalog.mock.calls).toEqual(taken)
  })

  it.each([
    ['test.a', 'r1', 'drawn'],
    ['test.b', 'r1', 'refused'],
    ['test.a', 'r2', 'refused'],
  ])('a redraw from %s for run %s is %s, since a plugin draws only within a run of its own under way', async (id, run, outcome) => {
    const redraw = vi.fn(async () => [])
    const steps: StepRuns = { ...STEP_RUNS, redraw }
    const request = { input: '/tmp/in.png', prompt: '', strength: 0.5, seed: null }
    const settled = await pluginApi(services({ steps }))
      .call(from(id), 'edit.redraw', [run, request])
      .then(
        () => 'drawn',
        (error: PluginApiError) => error.code,
      )
    expect(settled).toBe(outcome)
    expect(redraw).toHaveBeenCalledTimes(outcome === 'drawn' ? 1 : 0)
  })

  it.each([
    ['pixels for its size', 2 * 2 * 4, 'written'],
    ['fewer pixels than its size', 2 * 2 * 3, 'invalid'],
  ])('a picture an edit step writes with %s is %s', async (_, bytes, outcome) => {
    const write = vi.fn(async () => {})
    const settled = await pluginApi(services({ steps: { ...STEP_RUNS, write } }))
      .call(from('test.a'), 'edit.image.write', ['r1', { width: 2, height: 2, data: new Uint8Array(bytes) }, '/tmp/run/out.png'])
      .then(
        () => 'written',
        (error: PluginApiError) => error.code,
      )
    expect(settled).toBe(outcome)
    expect(write).toHaveBeenCalledTimes(outcome === 'written' ? 1 : 0)
  })

  const PROGRAM = { name: 'engine', command: 'engine', args: [] }
  // A plugin runs with the app's rights: no call waits for something its manifest declares.
  it.each<[string, unknown[]]>([
    ['components.need', ['uv']],
    ['process.supervise', ['h', PROGRAM]],
    ['process.run', ['h', PROGRAM]],
    ['document.execute', ['picture.run', {}]],
    ['document.read', []],
    ['models.register', [{ path: '/models/a.safetensors' }]],
    ['models.register', [{ path: '/data/plugins/test.b/a.safetensors' }]],
  ])('%s %j runs for a plugin whose manifest declares nothing', async (method, args) => {
    const ran = vi.fn(() => ({ ok: true, result: null }))
    const api = pluginApi(
      services({
        components: { need: ran } as unknown as Components,
        library: { register: ran } as unknown as ModelLibrary,
        execute: ran as unknown as PluginApiServices['execute'],
        read: ran as unknown as PluginApiServices['read'],
        processes: {
          get: () => undefined,
          supervise: () => (ran(), { onLine: () => {}, onState: () => {} }),
          run: ran,
        } as unknown as ProcessSupervisor,
      }),
    )
    await api.call(caller, method, args)
    expect(ran).toHaveBeenCalledTimes(1)
  })

  it('refuses a write sent with the revision the plugin read once a record it changes was written since', async () => {
    const bus = new CommandBus(builtinCommands, { newId: () => 'n1', onListenerError: (error) => expect.fail(String(error)) })
    bus.execute({ command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: {} }, actor: 'user' })
    const api = pluginApi(
      services({ read: () => ({ document: bus.document, rev: bus.rev }), execute: (invocation) => bus.execute(invocation) }),
    )
    const writer = caller
    const { rev } = (await api.call(writer, 'document.read', [])) as DocumentSnapshot
    bus.execute({ command: 'node.move', args: { moves: [{ id: 'n1', position: { x: 5, y: 5 } }] }, actor: 'user' })
    const write = api.call(writer, 'document.execute', ['node.move', { moves: [{ id: 'n1', position: { x: 9, y: 9 } }] }, { baseRev: rev }])
    await expect(write).rejects.toMatchObject({ code: 'stale' })
    expect(bus.document.nodes.n1?.position).toEqual({ x: 5, y: 5 })
  })

  it('answers gpu.devices with what the kernel’s GPU probe sees', async () => {
    const devices = [
      { index: 0, name: 'NVIDIA GeForce RTX 4090 Laptop GPU', vendor: 'nvidia' as const, driver: '580.95.05', totalBytes: 2 ** 34 },
    ]
    expect(await pluginApi(services({ gpu: { devices: async () => devices } })).call(caller, 'gpu.devices', [])).toEqual(devices)
  })
})

describe('context.gpu at the facade', () => {
  const runs = from
  /** The facade over an arbiter with room for anything, and the plugins as their turns began. */
  function leases() {
    const arbiter = new GpuArbiter({
      measure: async () => ({ free: 24 * 2 ** 30, held: new Map() }),
      reclaim: async () => {},
      stop: async () => {},
      log: () => {},
      changed: () => {},
    })
    const api = pluginApi(services({ arbiter }))
    const answered: string[] = []
    const acquire = (id: string, handle: string) =>
      api.call(runs(id), 'gpu.acquire', [handle, { bytes: 0, label: id }]).then((value) => {
        answered.push(`${id}/${handle}`)
        return value
      })
    return { api, answered, acquire }
  }

  it.each([
    ['releases its lease', (api: ReturnType<typeof pluginApi>) => api.call(runs('test.a'), 'gpu.release', ['l1'])],
    ['has its process exit', async (api: ReturnType<typeof pluginApi>) => api.exited('test.a')],
  ])('passes the turn on once its plugin %s', async (_, end) => {
    const { api, answered, acquire } = leases()
    await acquire('test.a', 'l1')
    const waiting = acquire('test.b', 'l1')
    await end(api)
    await waiting
    expect(answered).toEqual(['test.a/l1', 'test.b/l1'])
  })

  it('calls off a wait its plugin releases before its turn, answering nothing rather than failing', async () => {
    const { api, answered, acquire } = leases()
    await acquire('test.a', 'l1')
    const called = acquire('test.b', 'gone')
    const next = acquire('test.c', 'l1')
    await api.call(runs('test.b'), 'gpu.release', ['gone'])
    await expect(called).resolves.toBeUndefined()
    expect(answered).toEqual(['test.a/l1', 'test.b/gone'])
    // Were test.b's wait still queued, it would take the turn test.a ends, and test.c would wait for ever.
    await api.call(runs('test.a'), 'gpu.release', ['l1'])
    await next
    expect(answered).toEqual(['test.a/l1', 'test.b/gone', 'test.c/l1'])
  })
})

describe('context.ask at the facade', () => {
  const QUESTION = { title: '安装节点包「X」1.0？', message: '节点包是 Python 代码', accept: '安装' }

  it.each([
    ['accept', true],
    ['decline', false],
    ['timeout', false],
    ['unavailable', false],
    ['cancel', false],
  ] as const)('puts the question as the plugin’s to a page that may administer, and only %s says yes: %s', async (action, yes) => {
    const asked: AskRequest[] = []
    const ask = async (request: AskRequest): Promise<AskAnswer> => {
      asked.push(request)
      return action === 'accept' ? { action, values: {} } : { action }
    }
    const api = pluginApi(services({ ask, name: () => 'ComfyUI' }))
    expect(await api.call(caller, 'ask', [QUESTION])).toBe(yes)
    expect(asked).toEqual([{ ...QUESTION, origin: { kind: 'plugin', label: 'ComfyUI' }, scope: 'admin' }])
  })

  it('puts the question to the person the call it is asked in is for', async () => {
    const asked: AskRequest[] = []
    const ask = async (request: AskRequest): Promise<AskAnswer> => {
      asked.push(request)
      return { action: 'decline' }
    }
    const api = pluginApi(services({ ask, name: () => 'ComfyUI' }))
    await api.call({ ...caller, account: 'ann' }, 'ask', [QUESTION])
    expect(asked.map((r) => r.account)).toEqual(['ann'])
  })

  it.each([
    ['says who asks', { ...QUESTION, origin: { kind: 'budget', label: '预算' } }],
    ['breaks the card’s lines', { ...QUESTION, message: '第一行\n第二行' }],
  ])('refuses a question that %s', async (_, question) => {
    const api = pluginApi(services({ ask: untouched as PluginApiServices['ask'] }))
    await expect(api.call(caller, 'ask', [question])).rejects.toMatchObject({ code: 'invalid' })
  })

  it.each<[string, (api: ReturnType<typeof pluginApi>, call: AbortController) => void]>([
    ['the process exits', (api) => api.exited(caller.id)],
    ['nobody waits any more for the call they are asked in', (_, call) => call.abort()],
  ])('calls off its plugin’s questions when %s', async (_, end) => {
    let signal: AbortSignal | undefined
    const ask = (_: AskRequest, given: AbortSignal) =>
      new Promise<AskAnswer>((resolve) => {
        signal = given
        given.addEventListener('abort', () => resolve({ action: 'cancel' }))
      })
    const api = pluginApi(services({ ask }))
    const call = new AbortController()
    const answer = api.call({ ...caller, signal: call.signal }, 'ask', [QUESTION])
    await vi.waitFor(() => expect(signal).toBeDefined())
    end(api, call)
    await expect(answer).resolves.toBe(false)
  })
})

describe('context.spend at the facade', () => {
  const DUB = { title: '生成配音', estimate: { amount: 0.5, currency: 'CNY' } }
  /** Whoever paid for each spend, and what the spend said it cost once done. */
  function paying() {
    const paid: { by: string; cost: unknown }[] = []
    const pay = (by: string) => async (spend: Pick<OutsideSpend, 'spend'>) => {
      paid.push({ by, cost: await spend.spend() })
      return {}
    }
    return { paid, pay }
  }

  it.each([
    ['the caller’s payer', true, 'payer'],
    ['the plugin itself, in the call’s turn, with no payer', false, 'plugin:test.a plugin:test.a:7'],
  ])('hands a spend to %s, done once the plugin says what it cost', async (_, withPayer, by) => {
    const { paid, pay } = paying()
    const gate = { run: (s: SpendRequest | OutsideSpend) => pay(`${s.actor} ${s.turn}`)(s as OutsideSpend) }
    const api = pluginApi(services({ spend: gate }))
    const from = { ...caller, turn: 'plugin:test.a:7', ...(withPayer ? { payer: pay('payer') } : {}) }
    const handle = await api.call(from, 'spend.begin', [DUB])
    expect(paid).toEqual([])
    await api.call(from, 'spend.end', [handle, { amount: 0.6, currency: 'CNY' }])
    await vi.waitFor(() => expect(paid).toEqual([{ by, cost: [{ amount: 0.6, currency: 'CNY' }] }]))
  })

  it('hands a spend of the plugin’s own to the gate as the spend of the person the call is for', async () => {
    const accounts: (string | undefined)[] = []
    const gate = {
      run: async (s: SpendRequest | OutsideSpend) => {
        accounts.push(s.account)
        await (s as OutsideSpend).spend()
        return {}
      },
    }
    const api = pluginApi(services({ spend: gate }))
    const from = { ...caller, account: 'ann' }
    await api.call(from, 'spend.end', [await api.call(from, 'spend.begin', [DUB]), null])
    expect(accounts).toEqual(['ann'])
  })

  it('refuses on a server a spend of the plugin’s own in a call that names nobody', async () => {
    const gate = new SpendGate({
      session: () => expect.fail('weighed a spend that names nobody'),
      budget: () => null,
      accountNeeded: true,
      ask: async () => expect.fail('asked about a spend that names nobody'),
      warn: (message) => expect.fail(message),
    })
    const api = pluginApi(services({ spend: gate }))
    await expect(api.call(caller, 'spend.begin', [DUB])).rejects.toMatchObject({
      code: 'refused',
      message: expect.stringContaining('没有指明花费记在谁名下'),
    })
  })

  it('counts the estimate of a spend whose process exits before it says what it cost', async () => {
    const { paid, pay } = paying()
    const api = pluginApi(services())
    await api.call({ ...caller, payer: pay('payer') }, 'spend.begin', [DUB])
    api.exited(caller.id)
    await vi.waitFor(() => expect(paid).toEqual([{ by: 'payer', cost: undefined }]))
  })

  it('refuses to begin a spend its payer refuses, with why', async () => {
    const payer: Payer = async () => {
      throw new Error('未生成配音：没有同意这笔花费')
    }
    const api = pluginApi(services())
    await expect(api.call({ ...caller, payer }, 'spend.begin', [DUB])).rejects.toMatchObject({
      code: 'refused',
      message: '未生成配音：没有同意这笔花费',
    })
  })
})

describe('context.net at the facade', () => {
  const library = { dir: '/models', unreachable: async () => undefined } as unknown as ModelLibrary
  const FILE = { urls: ['https://hub.example/a.bin'] }

  it.each([
    ['its data folder', '/data/plugins/test.a/cache/a.bin', 'done'],
    ['the library’s folder', '/models/hub/a.bin', 'done'],
    ['its own folder', '/plugins/test.a/a.bin', 'refused'],
    ['another plugin’s data folder', '/data/plugins/test.b/a.bin', 'refused'],
    ['a path that climbs out of its data folder', '/data/plugins/test.a/../test.b/a.bin', 'refused'],
    ['a folder beside its data folder', '/data/plugins/test.a-x/a.bin', 'refused'],
    ['the data folder itself', '/data/plugins/test.a', 'refused'],
    ['a relative path', 'a.bin', 'invalid'],
  ])('a download into %s is %s', async (_, file, outcome) => {
    const download = vi.fn(async (_request: { target: string }) => ({ url: FILE.urls[0]! }))
    const api = pluginApi(services({ library, net: { download } as unknown as PluginApiServices['net'] }))
    const hub = caller
    const settled = await api.call(hub, 'net.download', ['h', FILE, file]).then(
      () => 'done',
      (error: PluginApiError) => error.code,
    )
    expect(settled).toBe(outcome)
    expect(download.mock.calls.map(([request]) => request.target)).toEqual(outcome === 'done' ? [file] : [])
  })

  it('refuses a download into a folder of the library that is gone, saying why, before fetching anything', async () => {
    const download = vi.fn()
    const gone = { dir: '/models', unreachable: async () => '下载位置 /models 不存在' } as unknown as ModelLibrary
    const api = pluginApi(services({ library: gone, net: { download } as unknown as PluginApiServices['net'] }))
    const hub = caller
    await expect(api.call(hub, 'net.download', ['h', FILE, '/models/a.bin'])).rejects.toMatchObject({
      code: 'refused',
      message: '下载位置 /models 不存在',
    })
    expect(download).not.toHaveBeenCalled()
  })

  it('refuses a second download into a file that is downloading, since both would write its part file', async () => {
    let finish = () => {}
    const download = vi.fn(async () => {})
    download.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)))
    const api = pluginApi(services({ library, net: { download } as unknown as PluginApiServices['net'] }))
    const hub = caller
    const first = api.call(hub, 'net.download', ['h1', FILE, '/models/a.bin'])
    await expect(api.call(hub, 'net.download', ['h2', FILE, '/models/a.bin'])).rejects.toMatchObject({ code: 'refused' })
    finish()
    await first
    // Once the first is done, the file is free again.
    await api.call(hub, 'net.download', ['h3', FILE, '/models/a.bin'])
    expect(download).toHaveBeenCalledTimes(2)
  })

  it('calls off the downloads of a plugin whose process is gone, and only of that plugin', async () => {
    const signals: AbortSignal[] = []
    const download = vi.fn((_request: unknown, signal: AbortSignal) => {
      signals.push(signal)
      return new Promise<void>(() => {})
    })
    const api = pluginApi(services({ library, net: { download } as unknown as PluginApiServices['net'] }))
    void api.call(from('test.a'), 'net.download', ['h', FILE, '/models/a.bin'])
    void api.call(from('test.b'), 'net.download', ['h', FILE, '/models/b.bin'])
    api.exited('test.a')
    // The kernel checks the folder before it starts either.
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false])
  })

  it.each([
    [32 * 1024 * 1024, 'answered'],
    [32 * 1024 * 1024 + 1, 'refused'],
  ])('answers net.fetch with a body of %i bytes: %s, since the body is capped at 32 MiB', async (bytes, outcome) => {
    const piece = new Uint8Array(1024 * 1024)
    let left = bytes
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (left === 0) return controller.close()
        const next = Math.min(left, piece.byteLength)
        left -= next
        controller.enqueue(piece.subarray(0, next))
      },
    })
    const net = { fetch: async () => new Response(body) } as unknown as PluginApiServices['net']
    const hub = caller
    const settled = await pluginApi(services({ net }))
      .call(hub, 'net.fetch', ['h', 'https://hub.example/big', {}])
      .then(
        (answer) => ((answer as { body: Uint8Array }).body.byteLength === bytes ? 'answered' : 'cut'),
        (error: PluginApiError) => error.code,
      )
    expect(settled).toBe(outcome)
  })
})

describe('context.python at the facade', () => {
  const PYTHON = '/envs/test.a/torch-0123456789ab/bin/python'
  const runner = caller

  /** test.a's environment `torch`, absent until an install, which builds it or fails for `problem`. */
  function envs(problem?: string) {
    let python: string | null = null
    let built = false
    const state = (): EnvInfo['state'] => (python ? 'ready' : problem && built ? 'failed' : 'absent')
    const list = (): EnvInfo[] => [
      {
        plugin: 'test.a',
        id: 'torch',
        name: 'Torch 运行环境',
        state: state(),
        previous: false,
        ...(built && problem ? { problem, detail: 'hash mismatch for numpy' } : {}),
      },
    ]
    return {
      settled: async () => {},
      list,
      info: (plugin: string, id: string) => list().find((e) => e.plugin === plugin && e.id === id),
      python: () => python,
      install: async () => {
        built = true
        if (problem) throw new KernelError('unavailable', problem)
        python = PYTHON
      },
      derive: async () => ({ added: [] }),
    }
  }

  it('ready refuses in words for the user before the environment is installed, and gives its Python after', async () => {
    const api = pluginApi(services({ envs: envs() }))
    await expect(api.call(runner, 'python.ready', ['torch'])).rejects.toMatchObject({
      code: 'refused',
      message: '未安装运行环境：在「引擎与平台」中安装「Torch 运行环境」',
    })
    await api.call(runner, 'python.install', ['torch'])
    expect(await api.call(runner, 'python.ready', ['torch'])).toBe(PYTHON)
  })

  it('install rejects with why the build failed, which the kernel only puts in the state', async () => {
    const api = pluginApi(services({ envs: envs('uv pip install 失败：哈希不符') }))
    await expect(api.call(runner, 'python.install', ['torch'])).rejects.toMatchObject({
      code: 'refused',
      message: expect.stringContaining('uv pip install 失败：哈希不符'),
      detail: 'hash mismatch for numpy',
    })
  })

  it('refuses another plugin the environment', async () => {
    await expect(pluginApi(services({ envs: envs() })).call(from('test.b'), 'python.ready', ['torch'])).rejects.toMatchObject({
      code: 'not-found',
    })
  })

  it('tells the plugin once the Python its environment gives changed, not at the first look', async () => {
    const told: [string, string, unknown][] = []
    const env = envs()
    const api = pluginApi(services({ envs: env, tell: (plugin, topic, payload) => told.push([plugin, topic, payload]) }))
    api.envs(env.list())
    api.envs(env.list())
    expect(told).toEqual([])
    await env.install()
    api.envs(env.list())
    expect(told).toEqual([['test.a', 'python.changed', { id: 'torch' }]])
  })
})

describe('the facade’s contract', () => {
  // A method reaches only the services the facade is built over. None of them saves the user's settings, whose file and
  // folder settings name the programs a plugin runs and the folders it reads, so neither a plugin nor an agent working
  // through one can set them.
  // eslint-disable-next-line vitest/expect-expect -- the assertions are on types, which `pnpm typecheck` checks
  it('no plugin api method writes plugin settings', () => {
    type Service = PluginApiServices[keyof PluginApiServices]
    expectTypeOf<Extract<Service, Pick<PrefsStore, 'update'>>>().toBeNever()
    expectTypeOf<Extract<Service, Pick<PluginManager, 'saveSetting'>>>().toBeNever()
    expectTypeOf<Extract<Service, PluginManager['saveSetting']>>().toBeNever()
  })
})
