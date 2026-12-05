import type { BackendInfo, Preferences, Session } from '@picreation/kernel/shared/api'
import { IMAGE, nodeRect, readImage } from '@picreation/kernel/shared/image'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { CardTiers } from '../lod'
import { View } from '../view'
import { NodesLayer, type Picture } from './NodesLayer'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, devicePixelRatio: 1 })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Moving the camera ends any glide under way, which Node has no frames for.
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
})

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const MADE = `${'a'.repeat(64)}.png`
const node = {
  id: 'n1',
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: '灯塔', recipe: null, results: [{ asset: MADE, width: 4, height: 3 }], current: 0, size: 320 },
}
const p = readImage(node)
if (!p) throw new Error('not a picture')
const picture: Picture = { node, p, rect: nodeRect(node, p), frame: undefined }

/** The nodes layer with picture `n1` in view, on a canvas whose 2D cards are `canvas2d`, with other `preferences`. */
function layer(canvas2d: boolean, preferences: Partial<Preferences> = {}) {
  const store = new Store(
    {
      document: { nodes: { n1: node }, edges: {} },
      rev: 0,
      runs: [],
      preferences: { canvas2d, ...preferences } as Preferences,
      contributions: { entries: [] },
      plugins: { plugins: [], problems: [] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const view = new View()
  const none = () => undefined
  /** The layer as drawn at `zoom`, with its thumbnails sized for `settledZoom` and `solo` selected on its own. */
  const scene = (zoom = 1, settledZoom = 1, solo: string | null = null) => (
    <NodesLayer
      store={store}
      view={view}
      tiers={new CardTiers()}
      doc={store.state.doc}
      runs={new Map()}
      backend={{ models: [], backends: [], runsOn: {} } as unknown as BackendInfo}
      items={[picture]}
      cards={[]}
      rectOf={() => picture.rect}
      hidden={new Map()}
      selected={new Set(solo ? [solo] : [])}
      solo={solo}
      open={undefined}
      layer={null}
      moving={[]}
      near={new Set(['n1'])}
      zoom={zoom}
      settledZoom={settledZoom}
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
  )
  const page = mount(scene())
  return { page, view, scene, tier: () => page.tagged('div').find((a) => a['data-node'] === 'n1')?.['data-tier'] }
}

it('changes a picture’s level of detail as the zoom passes, and its thumbnail only once the zoom settles', async () => {
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      decode = () => Promise.resolve()
    },
  )
  const { page, scene } = layer(false)
  const shown = () => ({ level: page.tagged('div').find((d) => d['data-node'] === 'n1')?.class, src: page.tagged('img')[0]?.src })
  page.show(scene(0.25, 0.25))
  await page.settle()
  expect(shown()).toEqual({ level: 'node thumb', src: `thumbs/128/${MADE}` })
  // Zooming in, still under way.
  page.show(scene(1, 0.25))
  await page.settle()
  expect(shown()).toEqual({ level: 'node full', src: `thumbs/128/${MADE}` })
})

it.each([
  [false, undefined],
  [true, 'full'],
])('with the 2D canvas %s, a picture is drawn as a card at a tier: %s', async (canvas2d, tier) => {
  const { page, tier: drawn } = layer(canvas2d)
  await page.settle()
  expect(drawn()).toBe(tier)
})

it('a card changes its tier only once the zoom has stood still for 120 ms', async () => {
  const { page, view, tier } = layer(true)
  await page.settle()
  // 320 world px at 50 % is 160 px on screen: compact.
  await page.settle(() => view.setCamera({ x: 0, y: 0, z: 0.5 }, { zooming: true }))
  await page.settle(() => vi.advanceTimersByTime(100))
  await page.settle(() => view.setCamera({ x: 0, y: 0, z: 0.45 }, { zooming: true }))
  await page.settle(() => vi.advanceTimersByTime(100))
  expect(tier()).toBe('full')
  await page.settle(() => vi.advanceTimersByTime(20))
  expect(tier()).toBe('compact')
})

it.each([false, true])(
  'with the 2D canvas %s, decodes the full file of a picture selected on its own, ahead of it opening in depth',
  async (canvas2d) => {
    const decoded: string[] = []
    vi.stubGlobal(
      'Image',
      class {
        src = ''
        decode = () => {
          decoded.push(this.src)
          return Promise.resolve()
        }
      },
    )
    const { page, scene } = layer(canvas2d, { depthView: true })
    await page.settle()
    const before = decoded.length
    page.show(scene(1, 1, 'n1'))
    await page.settle()
    expect(decoded.slice(before)).toEqual([`assets/${MADE}`])
  },
)
