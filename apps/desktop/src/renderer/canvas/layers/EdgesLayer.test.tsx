import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import type { Store } from '../../store'
import { EdgesLayer, type Line } from './EdgesLayer'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

/** A line from a picture at `from` to one at `to`, both 100 wide, on the same row. */
const line = (id: string, from: number, to: number): Line => ({
  id,
  from: `${id}-a`,
  to: `${id}-b`,
  a: { x: from, y: 0, w: 100, h: 100 },
  b: { x: to, y: 0, w: 100, h: 100 },
  ends: [`${id}-a`, `${id}-b`],
  role: 'reference',
  real: true,
})

it('draws only the lines that pass through the part of the world in view', () => {
  const page = mount(
    <EdgesLayer
      store={{} as Store}
      edges={[line('in', 0, 300), line('across', -2000, 2000), line('out', 5000, 5300)]}
      link={null}
      rectOf={() => null}
      edgeSelected={null}
      selected={new Set()}
      zoom={0.1}
      depth={false}
      near={{ x: -100, y: -100, w: 800, h: 600 }}
    />,
  )
  expect(page.tagged('g').map((g) => g['data-edge'])).toEqual(['in', 'across'])
})
