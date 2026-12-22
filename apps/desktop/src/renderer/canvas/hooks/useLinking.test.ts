import { defaultRecipe, IMAGE, type Role } from '@picreation/kernel/shared/image'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { afterEach, expect, it, vi } from 'vitest'
import { View } from '../view'
import { useLinking } from './useLinking'

vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})
afterEach(() => vi.unstubAllGlobals())

function Canvas(capabilities: string[], over?: Role) {
  const backend = { models: [{ id: 'film', capabilities }], samplers: [], schedulers: [], controls: [] } as unknown as BackendInfo
  const recipe = { ...defaultRecipe({ model: 'film', tier: '', width: 64, height: 64, count: 1 }, backend), output: 'video' as const }
  const p = { name: '镜头', recipe, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const position = { x: 0, y: 0 }
  const node = { id: 'shot', type: IMAGE, params: p, position }
  const doc = { nodes: { shot: node, source: { ...node, id: 'source' } }, edges: {} }
  const items = [{ node, p, rect: { ...position, w: 320, h: 320 }, frame: undefined }]
  const el = {
    closest: (selector: string) =>
      selector === '[data-node]'
        ? { getAttribute: () => 'shot' }
        : selector === '[data-port-in]' && over
          ? { getAttribute: () => over }
          : null,
  }
  vi.stubGlobal('document', { elementFromPoint: () => el })
  return useLinking({ view: new View(), doc, backend, items, hidden: new Map(), draft: null })
}

const center = { x: 160, y: 160 }
it('dropping a file on the middle of a first-frame-only card targets its only input', () => {
  expect(Canvas(['image-to-video']).socketUnder(center, 160, 160)).toMatchObject({ node: 'shot', zone: 'first' })
})

it('a line let go between the frame targets asks which frame to use', () => {
  const hit = Canvas(['image-to-video', 'last-frame']).landing('source', center, 160, 160)
  expect(hit).toMatchObject({ target: 'shot', choose: true })
})

it('the named last-frame area wins for a line and a file even when the first frame is free', () => {
  const { landing, socketUnder } = Canvas(['image-to-video', 'last-frame'], 'last')
  expect(landing('source', center, 160, 160)).toMatchObject({ target: 'shot', zone: 'last', choose: false })
  expect(socketUnder(center, 160, 160)).toMatchObject({ node: 'shot', zone: 'last', choose: false })
})

it('a file over a text-only card is handled by the card instead of silently creating a separate picture', () => {
  expect(Canvas(['text-to-video']).socketUnder(center, 160, 160)?.node).toBe('shot')
})
