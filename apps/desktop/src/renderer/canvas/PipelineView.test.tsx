import type { BackendSummary, EnvInfo, PipelineInfo, Session } from '@picreation/kernel/shared/api'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import type { Shell } from '../../shared/shell'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { useToasts } from '../toast'
import { OnServer } from '../ui/labels'
import { PipelineView } from './PipelineView'

// The page in a browser: its modules read the window and location at import. React checks the window for a focused
// iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
/** The desktop app's shell where a test sets one, the page being in a browser otherwise. */
const desktop = vi.hoisted(() => ({ shell: undefined as Shell | undefined }))
vi.mock(import('../shell'), async (real) => ({
  ...(await real()),
  get shell() {
    return desktop.shell
  },
}))

it('the 流程 of an imported picture says it has none, rather than reading one forever', async () => {
  const params = { name: '导入', recipe: null, results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }], current: 0, size: 320 }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    runs: [],
    backend: { models: [], backends: [], runsOn: {} },
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  const page = mount(<PipelineView store={new Store(session as unknown as Session, { state: 'idle' })} id="p" />)
  await page.settle()
  expect(page.text()).toBe('导入的图片没有生成参数，也就没有流程。')
})

const offers = { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] }
it.each([
  ['a cloud platform’s, offered no VAE or sampler, has neither', offers, false],
  ['a local one, offered both, has both', { ...offers, vaes: [{ id: 'ft-mse', name: 'vae-ft-mse' }], samplers: ['euler'] }, true],
])('the 流程 shows the settings a model takes, as the inspector does, and 种子 always: %s', async (_, given, taken) => {
  const model = { id: 'cloud:a:flux-pro', name: 'M', tiers: [''], capabilities: ['text-to-image'], backend: 'a' }
  const backend = { models: [model], backends: [{ id: 'a', offers: given }], runsOn: {} }
  const recipe = defaultRecipe({ model: model.id, tier: '', width: 512, height: 384, count: 1 }, backend, '灯塔')
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    runs: [],
    backend,
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit'] },
  }
  // The kernel's request names the model by the platform's own id, not the catalog's.
  const request = { ...recipe, model: 'flux-pro', kind: 'image', dir: '/run' }
  vi.spyOn(api, 'pipeline').mockResolvedValue({ request, models: [], inputs: [], steps: [] } as unknown as PipelineInfo)
  const page = mount(<PipelineView store={new Store(session as unknown as Session, { state: 'idle' })} id="p" />)
  await page.settle()
  const text = page.text()
  expect({ sampler: text.includes('采样器'), vae: text.includes('VAE'), seed: text.includes('种子') }).toEqual({
    sampler: taken,
    vae: taken,
    seed: true,
  })
})

const OPEN = '在 ComfyUI 中打开'

/**
 * The 流程 of a picture of a ComfyUI workflow, run by a backend that is `b` over one that edits and whose engine's page
 * is on its loopback, as a page `server` or not shows it, with the Python environments `envs`, the toasts showing and
 * what `window.open` was asked.
 */
async function workflowFlow(b: Partial<BackendSummary>, server = false, envs: EnvInfo[] = []) {
  const model = { id: 'workflow:flux.json', name: 'Flux', tiers: [''], capabilities: ['text-to-image'], backend: 'comfyui' }
  const comfy = { id: 'comfyui', name: 'ComfyUI', plugin: 'picreation.backend-comfyui', ready: true, offers, edits: true }
  const engine = { name: 'ComfyUI', version: '0.45.0', page: 'http://127.0.0.1:8188/' }
  const backend = { models: [model], backends: [{ ...comfy, engine, ...b }], runsOn: {} }
  const recipe = defaultRecipe({ model: model.id, tier: '', width: 512, height: 384, count: 1 }, backend, '灯塔')
  const params = { name: '灯塔', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const session = {
    document: { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    runs: [],
    backend,
    envs,
    models: { models: [] },
    contributions: { entries: [] },
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  const request = { ...recipe, kind: 'image', dir: '/run' }
  vi.spyOn(api, 'pipeline').mockResolvedValue({ request, models: [], inputs: [], steps: [] } as unknown as PipelineInfo)
  const opened = vi.fn()
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, open: opened })
  const toasts: string[][] = [[]]
  function Toasts() {
    toasts[0] = useToasts().map((t) => t.text)
    return null
  }
  const page = mount(
    <OnServer value={server}>
      <PipelineView store={new Store(session as unknown as Session, { state: 'idle' })} id="p" />
      <Toasts />
    </OnServer>,
  )
  await page.settle()
  return { page, opened, toasts: () => toasts[0] }
}

it('a page on the kernel’s machine opens the engine’s page once the workflow is in its list', async () => {
  const edit = vi.spyOn(api, 'engineEdit').mockResolvedValue({ url: 'http://127.0.0.1:8188/' })
  const { page, opened, toasts } = await workflowFlow({})
  await page.click(OPEN)
  expect({ edited: edit.mock.calls, opened: opened.mock.calls, told: toasts() }).toEqual({
    edited: [['p']],
    opened: [['http://127.0.0.1:8188/', '_blank', 'noopener']],
    told: expect.arrayContaining(['已在 ComfyUI 中打开']),
  })
})

const BUILT: EnvInfo[] = [{ plugin: 'picreation.backend-comfyui', id: 'comfyui', name: 'ComfyUI', state: 'ready', previous: false }]

const LAN = { name: 'ComfyUI', version: '0.45.0', page: 'http://192.168.1.5:8188/' }

it.each<[string, Partial<BackendSummary>, boolean, EnvInfo[], string, Shell?]>([
  ['on a server', { machine: SERVER_MACHINE }, true, [], '仅本机：ComfyUI 在服务器上运行，这台设备打不开它的页面'],
  ['for a remote machine’s engine', { machine: 'm1' }, false, [], '仅本机：ComfyUI 在远程机器上运行，这台设备打不开它的页面'],
  [
    'for a remote machine’s engine not running',
    { machine: 'm1', ready: false },
    false,
    [],
    '仅本机：ComfyUI 在远程机器上运行，这台设备打不开它的页面',
  ],
  ['while the engine is not installed', { ready: false }, false, [], '未安装：需要「ComfyUI」'],
  ['while the engine is not running', { ready: false }, false, BUILT, '未启动：「ComfyUI」没有运行'],
  [
    'for a plain http page on another address, in the desktop app',
    { engine: LAN },
    false,
    [],
    '不支持：只能打开本机或 https 地址',
    {} as Shell,
  ],
])('%s the button is greyed and opens nothing', async (_, b, server, envs, tip, shell) => {
  desktop.shell = shell
  const edit = vi.spyOn(api, 'engineEdit').mockResolvedValue({ url: 'http://127.0.0.1:8188/' })
  const { page, opened } = await workflowFlow(b, server, envs)
  await page.click(OPEN)
  const button = page.tagged('button').find((a) => a['aria-label'] === OPEN)
  expect({
    tip: button?.['data-tip'],
    greyed: button?.['aria-disabled'],
    edited: edit.mock.calls.length,
    opened: opened.mock.calls.length,
  }).toEqual({
    tip,
    greyed: 'true',
    edited: 0,
    opened: 0,
  })
})

it('a backend without edit shows no button', async () => {
  const { page } = await workflowFlow({ edits: undefined })
  expect(page.said()).not.toContain(OPEN)
})

it('a failed edit shows its reason and opens nothing', async () => {
  const reason = '不支持：这个工作流是 API 格式，ComfyUI 打不开'
  vi.spyOn(api, 'engineEdit').mockRejectedValue(new Error(reason))
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const { page, opened, toasts } = await workflowFlow({})
  await page.click(OPEN)
  expect({ told: toasts(), opened: opened.mock.calls.length }).toEqual({ told: expect.arrayContaining([reason]), opened: 0 })
})
