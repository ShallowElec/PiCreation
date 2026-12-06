import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { besidePort, PortPopover } from './Ports'
import { View } from './view'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it.each([
  ['a port the model can take offers to add a picture or pick one on the canvas', null, ['添加', '从画布选'], '还没有连接', 'pick'],
  ['a port the model cannot take says why and offers another model', '这个模型不接受底图', ['换模型'], '这个模型不接受底图', 'changeModel'],
] as const)('%s', async (_, blocker, buttons, says, last) => {
  const done: string[] = []
  const page = mount(
    <PortPopover
      view={new View()}
      rect={{ x: 0, y: 0, w: 320, h: 240 }}
      role="init"
      blocker={blocker}
      add={() => done.push('add')}
      pick={() => done.push('pick')}
      changeModel={() => done.push('changeModel')}
    />,
  )
  expect(page.said()).toEqual(buttons)
  expect(page.text()).toContain(says)

  await page.click(buttons.at(-1) as string)
  expect(done).toEqual([last])
})

const SIZE = { w: 200, h: 120 }
const ROOM = { w: 1200, h: 800 }
it.each([
  ['left of the port, centred on it, when there is room there', { x: 600, y: 400 }, { x: 378, y: 340 }],
  ['right of the port when the rail leaves no room left of it', { x: 200, y: 400 }, { x: 222, y: 340 }],
  ['moved down to stay inside when the port is near the top', { x: 600, y: 20 }, { x: 378, y: 8 }],
  ['moved up to stay inside when the port is near the bottom', { x: 600, y: 790 }, { x: 378, y: 672 }],
  ['moved in from the right edge when neither side has room', { x: 1150, y: 400 }, { x: 928, y: 340 }],
])('a port’s popover opens %s', (_, port, at) => {
  expect(besidePort(port, SIZE, ROOM, 64)).toEqual(at)
})
