import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, nodeRect, readImage } from '@picreation/kernel/shared/image'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { useGesture } from '../hooks/usePointerGestures'
import { CardTiers } from '../lod'
import { View } from '../view'
import { BarsLayer } from './BarsLayer'
import { NodesLayer, type Picture } from './NodesLayer'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. Nothing is laid
// out here, so a recipe bar has no size to measure and sits below what it belongs to.
vi.hoisted(() => {
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    devicePixelRatio: 1,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  vi.stubGlobal('HTMLElement', class {})
})

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const backend = { models: [], backends: [], runsOn: {} } as unknown as BackendInfo
const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 384, count: 1 }, backend, '海边的灯塔')
const node = {
  id: 'n1',
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: '灯塔', recipe, results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 3 }], current: 0, size: 320 },
}
const p = readImage(node)
if (!p) throw new Error('not a picture')
const picture: Picture = { node, p, rect: nodeRect(node, p), frame: undefined }

/** Picture `n1` selected on the 2D canvas, drawn as a card with its recipe bar under it. */
function selectedCard() {
  const store = new Store(
    {
      document: { nodes: { n1: node }, edges: {} },
      rev: 0,
      runs: [],
      backend,
      settings: { model: 'm', tier: '', width: 512, height: 384, count: 1 },
      models: { models: [] },
      preferences: { canvas2d: true },
      contributions: { entries: [] },
      plugins: { plugins: [], problems: [] },
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
      downloads: { downloads: [] },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const view = new View()
  const tiers = new CardTiers()
  const none = () => undefined
  const selected = new Set(['n1'])
  const Scene = () => {
    const gestures = useGesture()
    return (
      <>
        <NodesLayer
          store={store}
          view={view}
          tiers={tiers}
          doc={store.state.doc}
          runs={new Map()}
          backend={backend}
          items={[picture]}
          cards={[]}
          rectOf={() => picture.rect}
          hidden={new Map()}
          selected={selected}
          solo="n1"
          open={undefined}
          layer={null}
          moving={[]}
          near={selected}
          zoom={1}
          settledZoom={1}
          actions={{ run: none, cancel: none, fix: none, review: none }}
          editing={null}
          link={null}
          picking={null}
          dropping={null}
          pulled={[]}
          ghost={null}
          quiet={false}
          pulsed={null}
          found={null}
          picks={{}}
        />
        <BarsLayer
          store={store}
          view={view}
          tiers={tiers}
          draft={null}
          ghost={null}
          changeDraft={none}
          finishDraft={none}
          cancelDraft={none}
          solo="n1"
          rectOf={() => picture.rect}
          depth={false}
          still={true}
          details={{ id: 'n1', tab: null }}
          setDetails={none}
          variant={none}
          openDepth={none}
          drawFrom={none}
          edit={() => undefined}
          picks={{}}
          setPicks={none}
          runModels={none}
          sweep={none}
          editing={null}
          byId={new Map([['n1', picture]])}
          gestures={gestures}
          selected={selected}
          hidden={new Map()}
          showsStatus={() => false}
          soloFrame={undefined}
          membersOf={() => []}
          group={none}
          compare={none}
          tidy={none}
          review={none}
          dock={null}
        />
      </>
    )
  }
  const page = mount(<Scene />)
  return { page, store, view, tier: () => page.tagged('div').find((a) => a['data-node'] === 'n1')?.['data-tier'] }
}

// The picture is 320 × 240. At `full` its prompt takes the 40 px under it; at `compact` it has none. In full the bar shows
// only as the card's ⚙ asks.
it.each([
  ['65 %, inside the hysteresis band below full, under its prompt', 0.65, 'full', 280],
  ['50 %, under its picture once the card steps down', 0.5, 'compact', 240],
])('a selected card’s recipe bar sits by the card as drawn once a zoom to %s', async (_, z, drawn, y) => {
  const { page, store, view, tier } = selectedCard()
  await page.settle(() => store.set({ fullBar: true }))
  await page.settle(() => view.setCamera({ x: 0, y: 0, z }))
  await page.settle(() => vi.advanceTimersByTime(120))
  expect(tier()).toBe(drawn)
  expect(page.styleOf('recipe-anchor')?.transform).toMatch(new RegExp(`^translate\\(160px, ${y}px\\)`))
})

/** The buttons that run the picture, by what they say: the card's and the recipe bar's. */
const runButtons = (page: ReturnType<typeof selectedCard>['page']) => page.said().filter((b) => b.includes('生成'))

it('a card drawn in full holds the one run button, and its ⚙ hands it with the rest to the recipe bar and back', async () => {
  const { page } = selectedCard()
  await page.settle()
  const onCard = { bar: page.styleOf('recipe-anchor') !== undefined, runs: runButtons(page).length }
  await page.click('更多设置：种子、不要出现、对比和细节')
  const toBar = { bar: page.styleOf('recipe-anchor') !== undefined, runs: runButtons(page).length }
  await page.click('收起到卡片')
  const back = { bar: page.styleOf('recipe-anchor') !== undefined, runs: runButtons(page).length }
  expect([onCard, toBar, back]).toEqual([
    { bar: false, runs: 1 },
    { bar: true, runs: 1 },
    { bar: false, runs: 1 },
  ])
})
