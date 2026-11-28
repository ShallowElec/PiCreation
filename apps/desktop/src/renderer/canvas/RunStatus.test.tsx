import type { RunState, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import type { ReactNode } from 'react'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { useCardContent } from './Layers'
import { NodeBar } from './RecipeBar'
import { vramLine } from './RunStatus'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const GiB = 2 ** 30
it.each<[string, RunState | undefined, string | null]>([
  [
    'a run with 80 % of the memory in use',
    { node: 'n', state: 'running', progress: 0.5, vram: { usedBytes: 12.8 * GiB, totalBytes: 16 * GiB } },
    '显存 12.8 / 16.0 GB',
  ],
  ['a run with less in use', { node: 'n', state: 'running', progress: 0.5, vram: { usedBytes: 12.7 * GiB, totalBytes: 16 * GiB } }, null],
  ['a run at a provider, which reports none', { node: 'n', state: 'running', progress: 0.5 }, null],
  ['a picture not running', undefined, null],
])('a picture says the GPU’s memory in use only once it is 80 % full on a local run: %s', (_, run, line) => {
  expect(vramLine(run)).toBe(line)
})

const FAILED: RunState = {
  node: 'n',
  state: 'failed',
  message: '显存不足',
  fixes: [{ label: '释放 ComfyUI' }, { label: '改用 768×768' }],
}

/** A store with picture `n`, whose run failed out of memory, for a page that may do what `scopes` allow. */
function storeWith(scopes: string[]) {
  const backend = { models: [], capabilities: [], samplers: [], schedulers: [], controls: [], vaes: [], loras: [] }
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 1024, height: 1024, count: 1 }, backend)
  const params = { name: '海', recipe, results: [], current: 0, size: 260 }
  const session = {
    document: { nodes: { n: { id: 'n', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} },
    rev: 0,
    runs: [FAILED],
    backend: { ...backend, id: 'b', ready: true, runsOn: {}, backends: [] },
    models: { models: [] },
    plugins: { plugins: [], problems: [] },
    preferences: { depthView: true },
    contributions: { entries: [] },
    downloads: { downloads: [] },
    principal: { scopes },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

const none = () => undefined
const DetailFoot = ({ store }: { store: Store }) => <>{useCardContent(store, 'n', 1, FAILED, 'fresh')?.foot}</>

/** Where an open picture shows its status. */
const PLACES: Record<string, (store: Store) => ReactNode> = {
  'recipe bar': (store) => (
    <NodeBar
      store={store}
      id="n"
      tab={null}
      onTab={none}
      onVariant={none}
      onOpen={none}
      onDraw={none}
      onEdit={undefined}
      also={[]}
      setAlso={none}
      onModels={none}
      onSweep={none}
      onReview={none}
    />
  ),
  'detail card': (store) => <DetailFoot store={store} />,
}

it.each(Object.keys(PLACES))(
  'the %s of an open picture whose run failed offers its fixes beside the status, and a click makes one',
  async (place) => {
    const apply = vi.spyOn(api, 'applyFix').mockResolvedValue(undefined)
    const page = mount(PLACES[place]!(storeWith(['view', 'edit', 'run'])))
    expect(page.text()).toContain('生成失败：显存不足')
    expect(page.said()).toEqual(expect.arrayContaining(['释放 ComfyUI', '改用 768×768']))
    await page.click('改用 768×768')
    expect(apply).toHaveBeenCalledWith('n', 1)
  },
)

it.each(Object.keys(PLACES))('the %s offers no fixes to a page that may not run', (place) => {
  const page = mount(PLACES[place]!(storeWith(['view'])))
  expect(page.text()).toContain('生成失败：显存不足')
  expect(page.said()).not.toContain('改用 768×768')
})
