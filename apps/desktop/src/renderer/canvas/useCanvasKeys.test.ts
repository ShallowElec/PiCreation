import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { Store } from '../store'
import { keyHandlers } from './useCanvasKeys'

// The page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

/** What the 2D canvas's keys do to a page with the `canvas2d` preference `canvas2d`. */
function press(command: 'add' | 'selectTool' | 'panTool', canvas2d: boolean, from: 'select' | 'pan' = 'select') {
  const store = new Store({ runs: [], preferences: { canvas2d } } as unknown as Session, { state: 'idle' })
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
] as const)('on the 2D canvas %s', (_, command, from, after) => {
  expect(press(command, true, from)).toEqual(after)
})

it.each(['add', 'selectTool', 'panTool'] as const)('on the old canvas %s does nothing', (command) => {
  expect(press(command, false, 'select')).toEqual({ tool: 'select', adding: false, kept: false })
})
