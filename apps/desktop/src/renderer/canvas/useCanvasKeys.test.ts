import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { keyHandlers } from './useCanvasKeys'

// The page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

/** What the canvas's tool keys do, pressed with tool `from` picked. */
function press(command: 'add' | 'selectTool' | 'panTool', from: 'select' | 'pan' = 'select') {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  store.set({ tool: from })
  const { handlers } = keyHandlers({ store, scene: {} } as unknown as Parameters<typeof keyHandlers>[0])
  let kept = false
  handlers[command]({ preventDefault: () => (kept = true) } as unknown as KeyboardEvent)
  return { tool: store.state.tool, adding: store.state.openAdd, kept }
}

it.each([
  ['H picks the pan tool', 'panTool', 'select', { tool: 'pan', adding: false, kept: false }],
  ['V picks the select tool', 'selectTool', 'pan', { tool: 'select', adding: false, kept: false }],
  // Its letter must not land in the new picture's description, which takes the keys as it opens.
  ['A asks for a new picture, keeping its letter', 'add', 'select', { tool: 'select', adding: true, kept: true }],
] as const)('%s', (_, command, from, after) => {
  expect(press(command, from)).toEqual(after)
})

it('I folds the inspector, and opens it again', () => {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const { handlers } = keyHandlers({ store, scene: {} } as unknown as Parameters<typeof keyHandlers>[0])
  const folded = [1, 2].map(() => {
    handlers.inspector({} as KeyboardEvent)
    return store.state.inspectorFolded
  })
  expect(folded).toEqual([true, false])
})

it.each([
  ['opens the one picture selected to edit, keeping its letter', false, true, { edited: ['n1'], kept: true }],
  // Opening it again would forget the chosen step and where Esc takes the camera back to.
  ['while editing keeps the edit and its return camera', true, true, { edited: [], kept: false }],
  ['on a picture no step can edit leaves the letter alone', false, false, { edited: [], kept: false }],
] as const)('E %s', (_, editing, editable, after) => {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  store.set({ focus: { ...store.state.focus, edit: editing } })
  const edited: string[] = []
  const edit = (id: string) => editable && edited.push(id) > 0
  const { handlers } = keyHandlers({ store, scene: { solo: 'n1' }, edit } as unknown as Parameters<typeof keyHandlers>[0])
  let kept = false
  handlers.editPicture({ preventDefault: () => (kept = true) } as unknown as KeyboardEvent)
  expect({ edited, kept }).toEqual(after)
})

it.each<[string, number, 'previousResult' | 'nextResult', number | null]>([
  ['→ shows the next result', 0, 'nextResult', 1],
  ['← shows the one before', 1, 'previousResult', 0],
  ['→ stops at the newest', 2, 'nextResult', null],
  ['← stops at the first', 0, 'previousResult', null],
])('on the selected card %s', async (_, current, command, shown) => {
  const execute = vi
    .spyOn(api, 'execute')
    .mockClear()
    .mockResolvedValue({ ok: true, rev: 1 } as never)
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const p = { results: [{}, {}, {}], current }
  const scene = { solo: 'n1', byId: new Map([['n1', { p }]]) }
  const { handlers } = keyHandlers({ store, scene } as unknown as Parameters<typeof keyHandlers>[0])
  handlers[command]({} as KeyboardEvent)
  await Promise.resolve()
  expect(execute.mock.calls.map(([c]) => c)).toEqual(
    shown === null ? [] : [{ command: 'node.setParams', args: { id: 'n1', params: { current: shown } } }],
  )
})

it('a paste the shell makes for a menu’s 粘贴 lands where the menu was, and the next ⌘V where the pointer is', () => {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const bringIn = vi.fn()
  const { paste } = keyHandlers({
    store,
    scene: {},
    pointer: { current: null },
    center: () => ({ x: 0, y: 0 }),
    menuPaste: { current: { x: 40, y: 50 } },
    bring: { bringIn, busyElsewhere: () => false },
  } as unknown as Parameters<typeof keyHandlers>[0])
  const words = { clipboardData: { files: [], getData: (type: string) => (type === 'text/plain' ? '雾中灯塔' : '') }, preventDefault() {} }
  paste(words as unknown as ClipboardEvent)
  paste(words as unknown as ClipboardEvent)
  expect(bringIn.mock.calls.map(([, at]) => at)).toEqual([
    { x: 40, y: 50 },
    { x: 0, y: 0 },
  ])
})
