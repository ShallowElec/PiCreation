import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { IMAGE, readImage } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { NodesLayer } from './NodesLayer'

// The page's modules read the window and location at import; React checks the window for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, devicePixelRatio: 1 })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const MADE = `${'a'.repeat(64)}.png`

it('changes a picture’s level of detail as the zoom passes, and its thumbnail only once the zoom settles', async () => {
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      decode = () => Promise.resolve()
    },
  )
  const node = {
    id: 'p',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: 'p', recipe: null, results: [{ asset: MADE, width: 4, height: 4 }], current: 0, size: 260, steps: [], outputs: {} },
  }
  const p = readImage(node)
  if (!p) throw new Error('not a picture')
  const doc = { nodes: { p: node }, edges: {} } as unknown as ProjectDocument
  const store = new Store({ runs: [], preferences: {}, contributions: { entries: [] }, plugins: { plugins: [] } } as unknown as Session, {
    state: 'idle',
  })
  const rect = { x: 0, y: 0, w: 260, h: 260 }
  const layer = (zoom: number, settledZoom: number) => (
    <NodesLayer
      store={store}
      doc={doc}
      runs={new Map()}
      backend={{} as BackendInfo}
      items={[{ node, p, rect, frame: undefined }]}
      cards={[]}
      rectOf={() => rect}
      hidden={new Map()}
      selected={new Set()}
      solo={null}
      open={undefined}
      layer={null}
      moving={[]}
      near={new Set(['p'])}
      zoom={zoom}
      settledZoom={settledZoom}
      actions={{ run: () => undefined, cancel: () => undefined, fix: () => undefined }}
      editing={null}
      link={null}
      dropping={null}
      pulled={[]}
      ghost={null}
      quiet={false}
      pulsed={null}
      found={null}
    />
  )
  const page = mount(layer(0.25, 0.25))
  const shown = () => ({ level: page.tagged('div').find((d) => d['data-node'] === 'p')?.class, src: page.tagged('img')[0]?.src })
  expect(shown()).toEqual({ level: 'node thumb', src: `thumbs/128/${MADE}` })
  // Zooming in, still under way.
  page.show(layer(1, 0.25))
  await page.settle()
  expect(shown()).toEqual({ level: 'node full', src: `thumbs/128/${MADE}` })
})
