import type { NodeRecord, Outcome } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import { TEXT } from '@picreation/kernel/shared/text'
import { act as react, createElement, useState } from 'react'
import { expect, it, vi } from 'vitest'
import * as act from '../../actions'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { cardRect, intersects } from '../geometry'
import { useDraft, type DraftState } from './useDraft'
import { NOTHING } from './useScene'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. Finishing a draft
// blurs the focused element, which it tells from other things on the page by `HTMLElement`.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('HTMLElement', class {})
})

interface Seen {
  drafting: DraftState
  selection: ReadonlySet<string>
}

interface Finish {
  /** Other models picked to make the recipe with too. */
  others?: act.ModelPick[]
  /**
   * What happens meanwhile is not rendered yet when the kernel's answer is handled, as with a selection set when a
   * promise settles.
   */
  unrendered?: boolean
}

const another = (seen: Seen) => seen.drafting.setSelection(new Set(['b']))

const storeOf = (nodes: Record<string, NodeRecord>) => {
  const session = {
    document: { nodes, edges: {} },
    // Level with the revision the kernel answers with: a recipe made with other models too waits for the page to catch
    // up. The picture is not in the page's copy then, so no other model runs and the picture alone is selected.
    rev: 1,
    runs: [],
    backend: { models: [], samplers: [], schedulers: [], controls: [] },
    settings: { width: 1024, height: 1024, count: 1 },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

/** Mounts a canvas drafting into `store`, handing each render's draft state and selection to `see`. */
const mountDrafting = (store: Store, see: (seen: Seen) => void) => {
  const Canvas = () => {
    const [selection, setSelection] = useState(NOTHING)
    const drafting = useDraft({
      store,
      runs: new Map(),
      byId: new Map(),
      selection,
      setSelection,
      elsewhere: false,
      compare: () => undefined,
    })
    see({ drafting, selection })
    return null
  }
  return mount(createElement(Canvas))
}

it.each<[string, NodeRecord]>([
  ['a text', { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: '雾中灯塔' } }],
  ['a plugin node', { id: 'n', type: 'acme.thing', position: { x: 0, y: 0 }, params: {} }],
])('a new picture asked for on top of %s is drafted clear of its card', async (_, node) => {
  let seen = {} as Seen
  const page = mountDrafting(storeOf({ [node.id]: node }), (s) => (seen = s))
  const card = cardRect(node)
  await page.settle(() => seen.drafting.startDraft({ x: card.x + card.w / 2, y: card.y + card.h / 2 }))
  const ghost = seen.drafting.ghost
  expect(ghost).not.toBeNull()
  expect(ghost && intersects(ghost, card)).toBe(false)
})

it.each<[string, (seen: Seen) => void, string[], boolean, Finish]>([
  ['nothing else happens meanwhile', () => undefined, ['a'], false, {}],
  ['another draft starts meanwhile', (seen) => seen.drafting.startDraft({ x: 400, y: 0 }), [], true, {}],
  ['another picture is selected meanwhile', another, ['b'], false, {}],
  ['another picture is selected meanwhile, not rendered yet', another, ['b'], false, { unrendered: true }],
  [
    'another draft starts meanwhile, the recipe made with other models too',
    (seen) => seen.drafting.startDraft({ x: 400, y: 0 }),
    [],
    true,
    { others: [{ model: 'm2', tier: 'fast' }] },
  ],
])(
  'a picture made from a draft is selected once the kernel has made it, unless the person moved on: %s',
  async (_, meanwhile, selected, drafting, { others = [], unrendered = false }) => {
    const store = storeOf({})
    let made: (outcome: Outcome) => void = () => undefined
    vi.spyOn(api, 'execute').mockReturnValue(new Promise((resolve) => (made = resolve)))
    let seen = {} as Seen
    const page = mountDrafting(store, (s) => (seen = s))
    await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '甲')))
    let finished = Promise.resolve()
    // Not waited for here: the kernel has yet to make the picture.
    await page.settle(() => {
      finished = seen.drafting.finishDraft(others.length > 0, others)
    })
    const answer = () => made({ ok: true, rev: 1, result: { id: 'a' } })
    if (unrendered) {
      // React renders what is set in its scope only once the scope ends, which here is after the draft has finished.
      await react(async () => {
        meanwhile(seen)
        answer()
        await finished
      })
    } else {
      await page.settle(() => meanwhile(seen))
      await page.settle(answer)
      await finished
    }
    expect([...seen.selection]).toEqual(selected)
    expect(seen.drafting.draft !== null).toBe(drafting)
  },
)
