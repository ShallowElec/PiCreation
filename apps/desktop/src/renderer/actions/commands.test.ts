import type { NodeRecord, Outcome } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE, type ImageParams } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { Store } from '../store'
import { latestPrompt, setRecipe } from './commands'

// The store reads the page's window and location at import, which unit tests do not have.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

/** Picture `p` described as `prompt`. */
function picture(prompt: string): NodeRecord {
  const recipe = defaultRecipe(
    { model: 'm', tier: 'high', width: 64, height: 64, count: 1 },
    { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
    prompt,
  )
  const params: ImageParams = { name: '图', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  return { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params }
}

const changed = (rev: number, prompt: string) => ({
  broadcast: {
    rev,
    actor: 'user' as const,
    command: 'image.setRecipe',
    changes: [{ table: 'nodes' as const, id: 'p', after: picture(prompt) }],
  },
  history: {},
})

it('a description on its way is the latest until the document shows it, after which later changes count', async () => {
  let answer: (outcome: Outcome) => void = () => {}
  vi.spyOn(api, 'execute').mockImplementation(() => new Promise((resolve) => (answer = resolve)))
  const session = { document: { nodes: { p: picture('a cat') }, edges: {} }, rev: 0, runs: [] }
  const store = new Store(session as unknown as Session, { state: 'idle' })

  const sent = setRecipe(store, 'p', { prompt: 'a cat on grass' })
  expect(latestPrompt(store, 'p')).toBe('a cat on grass')
  answer({ ok: true, result: null, rev: 1 })
  await sent
  // The kernel answers before it broadcasts the change, so the document still has the old text.
  expect(latestPrompt(store, 'p')).toBe('a cat on grass')

  store.update(changed(1, 'a cat on grass'))
  store.update(changed(2, 'a dog'))
  await vi.waitFor(() => expect(latestPrompt(store, 'p')).toBe('a dog'))
})
