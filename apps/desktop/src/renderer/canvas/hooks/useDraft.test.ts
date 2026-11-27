import type { Outcome } from '@picreation/core'
import type { Session } from '@picreation/kernel/shared/api'
import { createElement, useState } from 'react'
import { expect, it, vi } from 'vitest'
import * as act from '../../actions'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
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
  select(ids: ReadonlySet<string>): void
}

it.each<[string, (seen: Seen) => void, string[], boolean]>([
  ['nothing else happens meanwhile', () => undefined, ['a'], false],
  ['another draft starts meanwhile', (seen) => seen.drafting.startDraft({ x: 400, y: 0 }), [], true],
  ['another picture is selected meanwhile', (seen) => seen.select(new Set(['b'])), ['b'], false],
])(
  'a picture made from a draft is selected once the kernel has made it, unless the person moved on: %s',
  async (_, meanwhile, selected, drafting) => {
    const session = {
      document: { nodes: {}, edges: {} },
      rev: 0,
      runs: [],
      backend: { models: [], samplers: [], schedulers: [], controls: [] },
      settings: { width: 1024, height: 1024, count: 1 },
    }
    const store = new Store(session as unknown as Session, { state: 'idle' })
    let made: (outcome: Outcome) => void = () => undefined
    vi.spyOn(api, 'execute').mockReturnValue(new Promise((resolve) => (made = resolve)))
    let seen = {} as Seen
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
      seen = { drafting, selection, select: setSelection }
      return null
    }
    const page = mount(createElement(Canvas))
    await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '甲')))
    let finished = Promise.resolve()
    // Not waited for here: the kernel has yet to make the picture.
    await page.settle(() => {
      finished = seen.drafting.finishDraft(false)
    })
    await page.settle(() => meanwhile(seen))
    await page.settle(() => made({ ok: true, rev: 1, result: { id: 'a' } }))
    await finished
    expect([...seen.selection]).toEqual(selected)
    expect(seen.drafting.draft !== null).toBe(drafting)
  },
)
