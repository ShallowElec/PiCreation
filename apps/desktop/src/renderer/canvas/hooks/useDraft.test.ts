import type { NodeRecord, Outcome, ProjectDocument } from '@picreation/core'
import type { BackendInfo, RunState, Session } from '@picreation/kernel/shared/api'
import { connectBlocker, defaultRecipe, IMAGE, PROMPT, readImage, type ImageParams, type Recipe } from '@picreation/kernel/shared/image'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { TEXT, type TextMode } from '@picreation/kernel/shared/text'
import { act as react, createElement, StrictMode, useState } from 'react'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as act from '../../actions'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { holdModal } from '../../modal'
import { keepStart, Store, useStore, type AwaitedStart, type State } from '../../store'
import { storyOf } from '../../storyboard/fakeStory'
import { toast } from '../../toast'
import { endsInEdit, reopen, saveAll } from '../../unsaved'
import { Text } from '../controls'
import { cardRect, draftRect, intersects } from '../geometry'
import type { Picture } from '../layers/NodesLayer'
import { DRAFT, keepDrafts, useDraft, withDraft, type DraftState } from './useDraft'
import { NOTHING } from './useScene'
import { Boundary } from '../Mount'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. Finishing a draft
// blurs the focused element, which it tells from other things on the page by `HTMLElement`. What listens on the window
// is kept for a test to tell it the page goes.
const onWindow = vi.hoisted(() => {
  const heard = new Map<string, (event?: object) => void>()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: (event?: object) => void) => heard.set(type, listener),
    removeEventListener: (type: string) => heard.delete(type),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('HTMLElement', class {})
  return heard
})
vi.mock(import('../../unsaved'), async (original) => (await import('../../fakeUnsaved')).forgetful(await original()))

vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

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

const storeOf = (nodes: Record<string, NodeRecord>, edges: ProjectDocument['edges'] = {}) => {
  const session = {
    document: { nodes, edges },
    // Level with the revision the kernel answers with: a recipe made with other models too waits for the page to catch
    // up. The picture is not in the page's copy then, so no other model runs and the picture alone is selected.
    rev: 1,
    runs: [],
    backend: { models: [], samplers: [], schedulers: [], controls: [] },
    settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 },
    project: { dir: '/projects/sea' },
    principal: { id: 'me', scopes: ['view', 'edit', 'run'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

/**
 * Mounts a canvas drafting into `store`, with the pictures `byId` it shows, handing each
 * render's draft state and selection to `see`, and its flashes to `pulse`. The draft's words are written in its field,
 * 提示词. The picture `store` says is edited shows over it.
 */
const mountDrafting = (
  store: Store,
  see: (seen: Seen) => void,
  pulse: (id: string) => void = () => undefined,
  byId: ReadonlyMap<string, Picture> = new Map(),
  /** While it says so, the canvas throws as it is drawn. */
  breaks: () => boolean = () => false,
) => {
  const Canvas = () => {
    const [selection, setSelection] = useState(NOTHING)
    const drafting = useDraft({
      store,
      byId,
      selection,
      setSelection,
      elsewhere: useStore(store, (s) => s.edited !== null),
      compare: () => undefined,
      pulse,
    })
    see({ drafting, selection })
    if (breaks()) throw new Error('the canvas is broken')
    const { draft, changeDraft } = drafting
    if (!draft) return null
    const onCommit = (prompt: string) => changeDraft((d) => ({ ...d, recipe: { ...d.recipe, prompt } }))
    return createElement(Text, { name: '提示词', value: draft.recipe.prompt, onCommit })
  }
  // Under StrictMode, as the app's page is, which runs each effect twice as it mounts.
  const canvas = createElement(Canvas)
  return mount(createElement(StrictMode, null, createElement(Boundary, { id: 'page canvas', failed: () => null, children: canvas })))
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

it.each<[string, act.Draft['inputs'], string[]]>([
  ['with nothing wired to it, goes', [], []],
  ['fed by a picture, stays as a picture not run', [{ from: 'p', role: 'reference' }], ['node.create']],
])('a draft with no words left by a click elsewhere, %s', async (_, inputs, sent) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  execute.mockClear()
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, inputs, act.newRecipe(store)))
  await react(() => seen.drafting.finishDraft(false))
  expect({ sent: execute.mock.calls.map(([r]) => r.command), draft: seen.drafting.draft }).toEqual({ sent, draft: null })
})

it('creative tools leave no empty picture after the last design choice is cleared', async () => {
  const execute = vi.spyOn(api, 'execute').mockClear()
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], { ...act.newRecipe(store), creation: { transparent: true } }))
  await page.settle(() => seen.drafting.changeDraft((draft) => act.patchDraft(store, draft, { creation: {} })))
  expect(seen.drafting.draft?.recipe).not.toHaveProperty('creation')
  await react(() => seen.drafting.leaveDraft())
  expect(seen.drafting.draft).toBeNull()
  expect(execute).not.toHaveBeenCalled()
})

it.each<[string, Recipe['creation']]>([
  ['laid out a subject', { regions: [{ label: 'object', caption: '灯塔', bbox: [0.1, 0.1, 0.4, 0.7] }] }],
  ['hid an unfinished box', { regions: [{ label: 'text', caption: '', bbox: [0, 0, 1, 1], hidden: true }] }],
  ['picked a palette', { style: { palette: ['#FA8072'] } }],
  ['requested transparency', { transparent: true }],
  [
    'planned motion',
    {
      motion: {
        subject: '海鸥',
        points: [
          { x: 0, y: 0, t: 0 },
          { x: 1, y: 1, t: 1 },
        ],
      },
    },
  ],
])('keeps a picture when the person %s before writing the overall description', async (_, creation) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  execute.mockClear()
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], { ...act.newRecipe(store), creation }))
  await react(() => seen.drafting.leaveDraft())
  expect(execute.mock.calls.map(([r]) => r)).toMatchObject([{ command: 'node.create', args: { params: { recipe: { creation } } } }])
})

it.each<[string, (drafting: DraftState) => unknown]>([
  ['closed', (drafting) => drafting.cancelDraft()],
  ['the kernel refused, as for an input just deleted by someone else', (drafting) => drafting.finishDraft(true)],
  [
    'the kernel refused once another, since closed, was begun',
    async (drafting) => {
      const refused = drafting.finishDraft(true)
      drafting.startDraft({ x: 800, y: 0 })
      await refused
      drafting.cancelDraft()
    },
  ],
])('the words of a draft %s start the next draft without words of its own', async (_, end) => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: false, code: 'failed', message: 'node p does not exist', rev: 1 })
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }))
  await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, recipe: { ...d.recipe, prompt: '雾中灯塔' } })))
  await react(async () => void (await end(seen.drafting)))
  await page.settle(() => seen.drafting.startDraft({ x: 400, y: 0 }))
  expect(seen.drafting.draft?.recipe.prompt).toBe('雾中灯塔')
})

it.each([
  ['the words of the draft closed before it', '雾中灯塔', '雾中灯塔'],
  ['the words suggested, with none kept', '', '黄昏时分海边的灯塔'],
])('a draft started with suggested words, as the first picture’s is, starts with %s', async (_, closed, prompt) => {
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }))
  await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, recipe: { ...d.recipe, prompt: closed } })))
  await page.settle(() => seen.drafting.cancelDraft())
  await page.settle(() => seen.drafting.startDraft({ x: 400, y: 0 }, [], undefined, undefined, '黄昏时分海边的灯塔'))
  expect(seen.drafting.draft?.recipe.prompt).toBe(prompt)
})

/** A backend running `m`, SDXL, which takes words, and `w`, a workflow that takes only a size. */
const wordsAndNone = () => {
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
  const model = (id: string, name: string, takes?: string[]) => ({
    id,
    name,
    backend: 'b',
    tiers: [''],
    capabilities: ['text-to-image'],
    ...(takes && { takes }),
  })
  return {
    models: [model('m', 'SDXL'), model('w', '工作流', ['size'])],
    backends: [{ id: 'b', name: 'b', ready: true, offers }],
    runsOn: {},
  } as unknown as BackendInfo
}

it('a closed draft’s words go to the next draft whose model takes words, not to one whose model takes none', async () => {
  const store = storeOf({})
  store.set({ backend: wordsAndNone() })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  const on = (model: string) => ({ ...act.newRecipe(store), model, prompt: '' })
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], { ...on('m'), prompt: '雾中灯塔' }))
  await page.settle(() => seen.drafting.cancelDraft())
  await page.settle(() => seen.drafting.startDraft({ x: 400, y: 0 }, [], on('w')))
  const wordless = seen.drafting.draft?.recipe.prompt
  await page.settle(() => seen.drafting.cancelDraft())
  await page.settle(() => seen.drafting.startDraft({ x: 800, y: 0 }, [], on('m')))
  expect([wordless, seen.drafting.draft?.recipe.prompt]).toEqual(['', '雾中灯塔'])
})

it.each<[string, act.Draft['inputs'], string, string[]]>([
  ['with nothing wired to it, goes', [], '', []],
  ['with words typed for another model before it, goes, as nothing shows them', [], '雾中灯塔', []],
  ['fed by a picture, stays as a picture not run', [{ from: 'p', role: 'reference' }], '', ['node.create']],
])('a draft whose model takes no words, left by Escape, does as a click elsewhere: %s', async (_, inputs, prompt, sent) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  execute.mockClear()
  const store = storeOf({})
  store.set({ backend: wordsAndNone() })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, inputs, { ...act.newRecipe(store), model: 'm', prompt }))
  await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, recipe: { ...d.recipe, model: 'w' } })))
  await react(() => seen.drafting.leaveDraft())
  expect({ sent: execute.mock.calls.map(([r]) => r.command), draft: seen.drafting.draft }).toEqual({ sent, draft: null })
})

it.each<[string, (drafting: DraftState) => Promise<void>]>([
  ['left by Escape', (drafting) => drafting.leaveDraft()],
  ['left by a click elsewhere', (drafting) => drafting.finishDraft(false)],
])(
  'a draft whose model takes no words, %s with nothing wired, gives the words typed for another model before it to the next draft that takes words',
  async (_, leave) => {
    vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
    const store = storeOf({})
    store.set({ backend: wordsAndNone() })
    let seen = {} as Seen
    const page = mountDrafting(store, (s) => (seen = s))
    await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], { ...act.newRecipe(store), model: 'm', prompt: '雾中灯塔' }))
    await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, recipe: { ...d.recipe, model: 'w' } })))
    await react(() => leave(seen.drafting))
    await page.settle(() => seen.drafting.startDraft({ x: 400, y: 0 }, [], { ...act.newRecipe(store), model: 'm', prompt: '' }))
    expect(seen.drafting.draft?.recipe.prompt).toBe('雾中灯塔')
  },
)

it.each<[string, act.Draft['inputs'], boolean]>([
  ['kept, fed by a picture', [{ from: 'p', role: 'reference' }], false],
  ['run', [], true],
])(
  'a draft whose model takes no words, %s, is made without the words typed for another model before it, which go to the next draft that takes words',
  async (_, inputs, start) => {
    const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
    execute.mockClear()
    vi.spyOn(api, 'run').mockResolvedValue({})
    const store = storeOf({})
    store.set({ backend: wordsAndNone() })
    let seen = {} as Seen
    const page = mountDrafting(store, (s) => (seen = s))
    await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, inputs, { ...act.newRecipe(store), model: 'm', prompt: '雾中灯塔' }))
    await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, recipe: { ...d.recipe, model: 'w' } })))
    await react(() => seen.drafting.finishDraft(start))
    const made = execute.mock.calls.find(([r]) => r.command === 'node.create')?.[0].args as { params: ImageParams } | undefined
    await page.settle(() => seen.drafting.startDraft({ x: 400, y: 0 }, [], { ...act.newRecipe(store), model: 'm', prompt: '' }))
    expect({ made: made?.params.recipe?.prompt, next: seen.drafting.draft?.recipe.prompt }).toEqual({ made: '', next: '雾中灯塔' })
  },
)

it('a new picture runs at once though a mask of another picture is still on its way to the project', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  const upload = Promise.withResolvers<void>()
  onTestFinished(() => upload.resolve())
  void endsInEdit({ name: '抠图', card: 'p', place: 'x', store: () => upload.promise })
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '灯塔')))
  await react(() => seen.drafting.finishDraft(true))
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([['a']])
})

it.each([
  ['a new picture', true],
  ['a picture on the canvas', false],
])(
  '%s whose model takes no words, run with a model picked in 对比 that takes them, says which one needs words and makes nothing',
  async (_, drafting) => {
    const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'b' } })
    execute.mockClear()
    const run = vi.spyOn(api, 'run').mockResolvedValue({})
    run.mockClear()
    const recipe = { ...defaultRecipe({ model: 'w', tier: '', width: 64, height: 64, count: 1 }, wordsAndNone()), prompt: '' }
    const params: ImageParams = { name: '工作流', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
    const store = storeOf(drafting ? {} : { a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params } })
    store.set({ backend: wordsAndNone(), models: { models: [] } as never, plugins: { plugins: [] } as never })
    let seen = {} as Seen
    const shown = new Map(drafting ? [] : [['a', {} as Picture]])
    const page = mountDrafting(store, (s) => (seen = s), undefined, shown)
    const others = [{ model: 'm', tier: '' }]
    if (drafting) {
      await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], recipe))
      await react(() => seen.drafting.finishDraft(true, others))
    } else {
      await page.settle(() => seen.drafting.setPicks({ a: others }))
      await react(async () => seen.drafting.runPicture('a'))
    }
    expect({
      told: vi.mocked(toast).mock.calls.at(-1)?.[0],
      sent: execute.mock.calls.length,
      ran: run.mock.calls.length,
      kept: !!seen.drafting.draft,
    }).toEqual({ told: '「SDXL」需要提示词：从对比中去掉它再生成', sent: 0, ran: 0, kept: drafting })
  },
)

it('a picture on the canvas refused for a model picked in 对比 that needs words opens alone in the inspector at 对比模型, marked', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'b' } })
  vi.spyOn(api, 'run').mockResolvedValue({})
  const recipe = { ...defaultRecipe({ model: 'w', tier: '', width: 64, height: 64, count: 1 }, wordsAndNone()), prompt: '' }
  const params: ImageParams = { name: '工作流', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
  const store = storeOf({ a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params } })
  store.set({ backend: wordsAndNone(), models: { models: [] } as never, plugins: { plugins: [] } as never })
  store.set({ inspectorFolded: true, foldedSections: ['提示词', '对比与网格'] })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s), undefined, new Map([['a', {} as Picture]]))
  await page.settle(() => seen.drafting.setPicks({ a: [{ model: 'm', tier: '' }] }))
  await react(async () => seen.drafting.runPicture('a'))
  const { inspectorFolded, foldedSections, refusedPick } = store.state
  expect({
    selected: [...seen.selection],
    inspectorFolded,
    foldedSections,
    refused: refusedPick && [refusedPick.id, refusedPick.model],
  }).toEqual({
    selected: ['a'],
    inspectorFolded: false,
    foldedSections: ['提示词'],
    refused: ['a', 'm'],
  })
})

/** `local` running `sketch` once the start asked for has come in (`ready`), and nothing before. */
const startedBackend = (ready: boolean) => {
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
  return {
    ...offers,
    models: [{ id: 'sketch', name: 'sketch', backend: 'local', tiers: ['high'], capabilities: ['text-to-image'] }],
    backends: [{ id: 'local', name: '本地', plugin: 'p', ready, offers }],
    runsOn: {},
  } as unknown as BackendInfo
}

it('做同款 cannot inherit an earlier request to run as soon as a model is ready', async () => {
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const recipe = { ...act.newRecipe(store, '灯塔'), seed: 42 }
  await page.settle(() => store.set({ awaitingStart: { ask: 1, call: 'taken' } }))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], recipe, { sameSeed: 42 }))
  await page.settle(() => store.set({ backend: startedBackend(true) }))
  expect(store.state.awaitingStart).toBeNull()
  expect(seen.drafting.draft?.recipe).toEqual(recipe)
  expect(run).not.toHaveBeenCalled()
})

it.each<[string, string | undefined, string, string[][]]>([
  ['a new picture takes the first available model and runs once', undefined, 'sketch', [['a']]],
  ['a copy keeps its original model and does not run on another', 'original', 'original', []],
  ['a copy can run on the model the person requested', 'sketch', 'sketch', [['a']]],
])('when a click away leaves a draft waiting on a start as a card, %s', async (_, model, expected, ran) => {
  const store = storeOf({})
  store.set({
    backend: startedBackend(false),
    settings: { model: '', tier: '', width: 1024, height: 1024, count: 1 } as never,
    models: { models: [] } as never,
    plugins: { plugins: [] } as never,
  })
  // The kernel makes the picture and changes its recipe, which the page's copy then shows.
  vi.spyOn(api, 'execute').mockImplementation(async ({ args }) => {
    const { doc, rev } = store.state
    const made = args as Pick<NodeRecord, 'position' | 'params'>
    const { params } = doc.nodes.a ?? made
    const recipe = { ...(params as ImageParams).recipe, ...(args as { recipe?: Partial<Recipe> }).recipe }
    store.set({ doc: { ...doc, nodes: { a: { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params: { ...params, recipe } } } } })
    return { ok: true, rev, result: { id: 'a' } }
  })
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  const base = act.newRecipe(store, '雾中灯塔')
  const recipe = model ? { ...base, model, tier: 'high', seed: 42 } : base
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], recipe, model ? { sameSeed: 42 } : undefined))
  await page.settle(() => store.set({ awaitingStart: { ask: 1, call: 'taken' } }))
  await react(() => seen.drafting.finishDraft(false))
  const waiting = store.state.awaitingStart?.picture
  await page.settle(() => store.set({ backend: startedBackend(true) }))
  await page.settle()
  expect({
    waiting,
    ran: run.mock.calls.map(([ids]) => ids),
    model: readImage(store.state.doc.nodes.a)?.recipe?.model,
    after: store.state.awaitingStart,
  }).toEqual({ waiting: 'a', ran, model: expected, after: null })
})

it('a draft being written as the canvas goes, as to 剧本, stays as a picture not run, with what was typed and its start', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }))
  await page.type('提示词', '雾中灯塔')
  store.set({ awaitingStart: { ask: 1, call: 'taken' } })
  page.show(null)
  await page.settle()
  expect(execute.mock.calls).toMatchObject([[{ command: 'node.create', args: { params: { recipe: { prompt: '雾中灯塔' } } } }]])
  expect([store.state.awaitingStart?.picture, run.mock.calls]).toEqual(['a', []])
})

const PAUSED = new KernelError('unavailable', '这个项目已暂停：重新打开页面')
const LOST = new TypeError('Failed to fetch')

/** The start a new picture waits on. */
const asked: AwaitedStart = { ask: 1, call: 'taken' }

/** A new picture with more to lose than its words: two are to be made, from picture `p`. */
const written: act.Draft = {
  at: { x: 3, y: 4 },
  recipe: defaultRecipe({ model: 'm', tier: '', width: 64, height: 64, count: 2 }, wordsAndNone(), '雾中灯塔'),
  inputs: [{ from: 'p', role: 'reference' }],
}
/** Picture `p`, which `written` is made from, out of its way. */
const p: NodeRecord = {
  id: 'p',
  type: IMAGE,
  position: { x: 5000, y: 0 },
  params: { name: '海边', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} },
}

it('does not replace or run a video configured on the storyboard when the start makes only another model available', async () => {
  const video = (id: string, ready: boolean): BackendInfo => {
    const info = startedBackend(ready)
    return { ...info, models: info.models.map((model) => ({ ...model, id, capabilities: ['image-to-video' as const] })) }
  }
  const results = [{ asset: `${'a'.repeat(64)}.png`, width: 512, height: 512 }]
  const frame = { ...p, params: { ...p.params, results } }
  const store = storeOf({ p: frame })
  store.set({ backend: video('chosen', true) })
  const run = vi.spyOn(api, 'run').mockClear().mockResolvedValue({})
  vi.mocked(toast).mockClear()
  const execute = vi
    .spyOn(api, 'execute')
    .mockClear()
    .mockImplementation(async ({ command, args }) => {
      if (command === 'canvas.paste') {
        const { nodes } = args as { nodes: NodeRecord[] }
        const a = { ...nodes[0]!, id: 'a' }
        const e = { id: 'e', from: { node: 'p', port: 'image' }, to: { node: 'a', port: 'first' } }
        store.set({ doc: { nodes: { p: frame, a }, edges: { e } } })
      }
      return { ok: true, rev: 1, result: { ids: ['a'] } }
    })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  const recipe = act.newRecipe(store, '雾中灯塔', { model: 'chosen', output: 'video' })
  await page.settle(() =>
    seen.drafting.startDraft({ x: 0, y: 0 }, [{ from: 'p', role: 'first' }], recipe, { moves: 'p', boardChoice: true }),
  )
  await page.settle(() => store.set({ backend: video('chosen', false), awaitingStart: { ask: 1, call: 'taken' } }))
  await react(() => seen.drafting.finishDraft(false))
  expect(store.state.awaitingStart?.picture).toBe('a')
  await page.settle(() => store.set({ backend: video('other', true) }))
  expect(store.state.awaitingStart).toBeNull()
  expect(vi.mocked(toast).mock.lastCall?.[0]).toBe('所选模型不可用，未生成，请换个模型')
  expect(execute.mock.calls.map(([request]) => request.command)).toEqual(['canvas.paste'])
  expect(run).not.toHaveBeenCalled()
})

/** Its picture `a` on the canvas, beside `p` and with the line from it. */
const withMade = (a: NodeRecord): ProjectDocument => ({
  nodes: { p, a },
  edges: { e: { id: 'e', from: { node: 'p', port: 'image' }, to: { node: 'a', port: 'reference' } } },
})

/** A canvas with `written` being written on it, which waits on `asked`; the kernel answers that it makes none by `refuse`. */
const writing = () => {
  const store = storeOf({ p })
  // A copy, as the kernel may never answer a test that ends for the one it asked for.
  store.set({ backend: inputBackend([{ id: 'm' }]), drafts: [{ ...written }], awaitingStart: asked })
  let answer: (error: Error) => void = () => undefined
  const execute = vi.spyOn(api, 'execute').mockReturnValue(new Promise((_, reject) => (answer = reject)))
  execute.mockClear()
  vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
  const seen = {} as Seen
  const see = (now: Seen) => Object.assign(seen, now)
  const page = mountDrafting(store, see)
  /** The picture the kernel makes when it does. */
  const made = () => {
    const args = execute.mock.calls[0]![0].args as NodeRecord & { nodes?: [NodeRecord] }
    const { position, params } = args.nodes?.[0] ?? args
    return { id: 'a', type: IMAGE, position, params }
  }
  return { store, seen, see, page, made, refuse: (error: Error) => page.settle(() => answer(error)) }
}

/** A window, by how a page loads in it with the project of `store`, which it keeps the drafts of over its pages. */
const windowed = () => {
  const kept = new Map<string, string>()
  return (store: Store) => {
    store.set({ project: { dir: '/a' } } as Partial<State>)
    keepStart(store, {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    })
    act.hearDrafts(store)
    return store
  }
}

it.each<[string, Error, boolean]>([
  ['run while the project is paused', PAUSED, true],
  ['run with the connection lost', LOST, true],
  ['left by a press away with the connection lost', LOST, false],
])('a new picture the kernel did not make, %s, is a draft again as it was', async (_, error, start) => {
  const { store, seen, page, refuse } = writing()
  await page.settle(() => void seen.drafting.finishDraft(start))
  await refuse(error)
  // Run, it has spent the start it waited on.
  expect([seen.drafting.draft, store.state.awaitingStart]).toMatchObject([written, start ? null : asked])
})

it.each([
  ['once the kernel has refused it', false],
  ['before the kernel does', true],
])('a new picture the canvas went without making, as to 剧本 with the connection lost, goes on on the one opened %s', async (_, early) => {
  const { store, seen, see, page, refuse } = writing()
  page.show(null)
  await page.settle()
  if (early) mountDrafting(store, see)
  await refuse(LOST)
  if (!early) mountDrafting(store, see)
  expect([seen.drafting.draft, store.state.awaitingStart]).toMatchObject([written, asked])
})

it.each<[string, string, boolean]>([
  ['gives its place to that one while nothing is in it', '', false],
  ['stays once words are typed in it', '雪', false],
  ['stays, under a picture opened over it too, once words are in it', '', true],
])('a new picture begun before the kernel refuses the one before it %s', async (_, typed, under) => {
  const { store, seen, page, refuse } = writing()
  await page.settle(() => void seen.drafting.finishDraft(false))
  await page.settle(() => seen.drafting.startDraft({ x: 900, y: 0 }, [], under ? act.newRecipe(store, '雪夜') : undefined))
  const begun = seen.drafting.draft
  // Its field sends what is typed only as it is left.
  Object.assign(document, { querySelector: () => ({ value: typed }) })
  if (under) await page.settle(() => store.set({ edited: { node: 'a', step: null } }))
  await refuse(PAUSED)
  await page.settle(() => store.set({ edited: null }))
  expect(seen.drafting.draft).toMatchObject(typed || under ? begun! : written)
})

it.each([
  ['goes on on the page that loads', false],
  ['is not written again where the kernel made it, and its picture waits on the start', true],
])('a new picture the page is loaded anew under before the kernel answers for it %s', async (_, makes) => {
  const load = windowed()
  const { store, seen, see, page, made } = writing()
  load(store)
  await page.settle(() => void seen.drafting.finishDraft(false))

  const { nodes, edges } = makes ? withMade(made()) : { nodes: { p }, edges: {} }
  const next = load(storeOf(nodes, edges))
  mountDrafting(next, see)
  const again: unknown = expect.objectContaining(written)
  expect([seen.drafting.draft, next.state.awaitingStart]).toEqual([
    makes ? null : again,
    { ...asked, ask: 0, ...(makes && { picture: 'a', runsWith: act.runsWith(next.state.doc, 'a') }) },
  ])
})

/** The kernel's answers to what the page asks it to make, in the order asked. */
const answering = () => {
  const answers: PromiseWithResolvers<Outcome>[] = []
  const execute = vi.spyOn(api, 'execute').mockImplementation(() => {
    answers.push(Promise.withResolvers())
    return answers.at(-1)!.promise
  })
  execute.mockClear()
  const prompts = () => execute.mock.calls.map(([r]) => (r.args as { params: ImageParams }).params.recipe?.prompt)
  return { answers, prompts }
}
/** The words of the drafts `page` goes on with, each closed for the next. */
const drafted = async (seen: Seen, page: ReturnType<typeof mountDrafting>) => {
  const words: string[] = []
  for (let d = seen.drafting.draft; d; d = seen.drafting.draft) {
    words.push(d.recipe.prompt)
    await page.settle(() => seen.drafting.cancelDraft())
  }
  return words
}
/** Writes a new picture of `words` on the canvas of `page`, and has it left, or run. */
const write = async (store: Store, seen: Seen, page: ReturnType<typeof mountDrafting>, words: string, run = false) => {
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: words.length * 900 }, [], act.newRecipe(store, words)))
  await page.settle(() => void seen.drafting.finishDraft(run))
}

it.each<[string, (page: ReturnType<typeof mountDrafting>) => Promise<unknown>]>([
  ['on the canvas', () => Promise.resolve()],
  [
    'after 剧本 took its place',
    (page) => {
      page.show(null)
      return page.settle()
    },
  ],
])('of three new pictures left %s before the kernel refuses the first, all are drafts again on the page that loads', async (_, goes) => {
  vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
  const { answers, prompts } = answering()
  const load = windowed()
  const store = load(storeOf({}))
  const seen = {} as Seen
  const see = (now: Seen) => Object.assign(seen, now)
  const page = mountDrafting(store, see)
  await write(store, seen, page, '雾')
  await write(store, seen, page, '雾中')
  await write(store, seen, page, '雾中灯塔')
  await goes(page)
  await page.settle(() => answers[0]?.reject(PAUSED))
  await page.settle(() => onWindow.get('pagehide')?.())
  expect(prompts()).toEqual(['雾'])

  const next = load(storeOf({}))
  const reopened = mountDrafting(next, see)
  expect(await drafted(seen, reopened)).toEqual(['雾中灯塔', '雾中', '雾'])
})

it('a new picture written while the kernel is asked for two others is kept as a picture is opened over it', async () => {
  vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
  const { answers } = answering()
  const store = storeOf({})
  const seen = {} as Seen
  const page = mountDrafting(store, (now) => Object.assign(seen, now))
  await write(store, seen, page, '雾')
  await write(store, seen, page, '雾中')
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 5000 }, [], act.newRecipe(store, '雾中灯塔')))
  await page.settle(() => store.set({ edited: { node: 'a', step: null } }))
  await page.settle(() => answers[0]?.reject(PAUSED))
  await page.settle(() => store.set({ edited: null }))
  expect(await drafted(seen, page)).toEqual(['雾中灯塔', '雾中', '雾'])
})

it('new pictures run before the kernel made the first are made and run in turn, whatever the run of the one before waits on', async () => {
  const { answers, prompts } = answering()
  // As while the person is asked whether to go past the budget.
  const run = vi.spyOn(api, 'run').mockReturnValue(new Promise(() => undefined))
  run.mockClear()
  const store = storeOf({})
  store.set({ backend: inputBackend([{ id: 'm' }]) })
  const seen = {} as Seen
  const page = mountDrafting(store, (now) => Object.assign(seen, now))
  await write(store, seen, page, '雾', true)
  await write(store, seen, page, '雾中', true)
  await write(store, seen, page, '雾中灯塔', true)
  const early = prompts()
  for (const [i, id] of ['a', 'b', 'c'].entries()) await page.settle(() => answers[i]?.resolve({ ok: true, rev: 1, result: { id } }))
  expect([early, prompts(), run.mock.calls.map(([ids]) => ids)]).toEqual([['雾'], ['雾', '雾中', '雾中灯塔'], [['a'], ['b'], ['c']]])
  expect([seen.drafting.draft, store.state.drafts]).toEqual([null, []])
})

it('a new picture that waits for the one before is not made once someone else has signed in', async () => {
  const { answers, prompts } = answering()
  const store = storeOf({})
  const seen = {} as Seen
  const page = mountDrafting(store, (now) => Object.assign(seen, now))
  await write(store, seen, page, '雾')
  await write(store, seen, page, '雾中灯塔')
  // As the store does then.
  await page.settle(() => store.set({ drafts: [], making: [] }))
  await page.settle(() => answers[0]?.resolve({ ok: true, rev: 1, result: { id: 'a' } }))
  expect(prompts()).toEqual(['雾'])
})

it.each<[string, act.ModelPick[]]>([
  ['its own model', []],
  ['others too', [{ model: 'm2', tier: 'fast' }]],
])('a new picture to run on %s does not run once someone else has signed in', async (_, others) => {
  const { answers } = answering()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '雾中灯塔')))
  await page.settle(() => void seen.drafting.finishDraft(true, others))
  const { position, params } = vi.mocked(api.execute).mock.calls[0]![0].args as NodeRecord
  const doc = { nodes: { a: { id: 'a', type: IMAGE, position, params } }, edges: {} }
  await page.settle(() => store.set({ doc, drafts: [], making: [] }))
  await page.settle(() => answers[0]?.resolve({ ok: true, rev: 1, result: { id: 'a' } }))
  expect([answers.length, run.mock.calls]).toEqual([1, []])
})

it('a new picture on the page the browser’s Back shows again is made once', async () => {
  const { answers, prompts } = answering()
  const store = storeOf({})
  const seen = {} as Seen
  const page = mountDrafting(store, (now) => Object.assign(seen, now))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '雾中灯塔')))
  await page.settle(() => onWindow.get('pagehide')?.())
  await page.settle(() => onWindow.get('pageshow')?.({ persisted: true }))
  const shown = seen.drafting.draft?.recipe.prompt
  await page.settle(() => void seen.drafting.finishDraft(false))
  await page.settle(() => answers[0]?.resolve({ ok: true, rev: 1, result: { id: 'a' } }))
  expect([shown, prompts(), seen.drafting.draft]).toEqual(['雾中灯塔', ['雾中灯塔'], null])
})

it.each([
  ['go once the page that loads finds a picture made of them', ['prompt', 'size'], undefined],
  // As a workflow, which the page that loads does not list yet.
  ['stay where the picture was made without them, its model taking no words', ['size'], '雾中灯塔'],
])('the words of the empty canvas %s', async (_, takes, left) => {
  const load = windowed()
  const { store, seen, page, made } = writing()
  load(store)
  store.set({ start: { recipe: written.recipe }, backend: inputBackend([{ id: 'm', takes }]) })
  await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, fromStart: true })))
  await page.settle(() => void seen.drafting.finishDraft(false))
  const { nodes, edges } = withMade(made())
  const next = load(storeOf(nodes, edges))
  expect(next.state.drafts).toEqual([])
  expect(next.state.start.recipe?.prompt).toBe(left)
})

it('a new picture being written as its project is deleted on another device goes on once this window opens the project again', async () => {
  const load = windowed()
  const { store, seen, see, page, refuse } = writing()
  load(store)
  page.show(null)
  await page.settle()
  await refuse(new KernelError('not-found', '项目已删除'))

  const next = load(storeOf({}))
  mountDrafting(next, see)
  expect([seen.drafting.draft, next.state.awaitingStart]).toMatchObject([written, { ...asked, ask: 0 }])
})

const over: [Partial<State>, Partial<State>] = [{ edited: { node: 'a', step: null } }, { edited: null }]
it.each<[string, boolean, [Partial<State>, Partial<State>]]>([
  ['a picture opened before the kernel refused it closes', false, over],
  ['a picture opened after closes', true, over],
])('a new picture the kernel did not make waits, as the page goes too, until %s', async (_, first, [opens, closes]) => {
  const { store, seen, page, refuse } = writing()
  await page.settle(() => void seen.drafting.finishDraft(false))
  if (first) await refuse(LOST)
  await page.settle(() => store.set(opens))
  if (!first) await refuse(LOST)
  await page.settle(() => onWindow.get('pagehide')?.())
  const meanwhile = seen.drafting.draft
  await page.settle(() => store.set(closes))
  expect([meanwhile, seen.drafting.draft, store.state.awaitingStart]).toMatchObject([null, written, asked])
})

it('a draft says it is being made until the page shows its picture, so an empty canvas does not come back in between', async () => {
  vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  const store = storeOf({})
  let arrive: () => void = () => undefined
  vi.spyOn(store, 'caughtUp').mockReturnValue(new Promise((resolve) => (arrive = resolve)))
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '甲')))
  await react(() => seen.drafting.finishDraft(true))
  const made = seen.drafting.making.length
  await page.settle(() => arrive())
  expect([made, seen.drafting.making.length]).toEqual([1, 0])
})

it.each<[string, ('answer' | 'show')[], number]>([
  ['answers before the page hears of the picture', ['answer', 'show'], 1],
  ['answers after', ['show', 'answer'], 0],
])('a new picture stays on the canvas as it was written until its picture stands there, where the kernel %s', async (_, order, between) => {
  const { answers } = answering()
  const store = storeOf({ p })
  store.set({ rev: 0, backend: inputBackend([{ id: 'm' }]), drafts: [written] })
  const seen = {} as Seen
  const page = mountDrafting(store, (now) => Object.assign(seen, now))
  await page.settle(() => void seen.drafting.finishDraft(true))
  // The next revision, which the page has yet to hear of.
  const rev = store.state.rev + 1
  const [{ position, params }] = (vi.mocked(api.execute).mock.calls[0]![0].args as { nodes: [NodeRecord] }).nodes
  const steps = {
    answer: () => answers[0]?.resolve({ ok: true, rev, result: { ids: ['a'] } }),
    show: () => store.set({ rev, doc: withMade({ id: 'a', type: IMAGE, position, params }) }),
  }
  const waiting = [seen.drafting.making]
  for (const step of order) {
    await page.settle(steps[step])
    waiting.push(seen.drafting.making)
  }
  expect([seen.drafting.draft, ...waiting]).toMatchObject([null, [written], between ? [written] : [], []])
})

it('Enter and Escape pressed again while a new picture is being made make no other and leave it there', async () => {
  const { prompts } = answering()
  const store = storeOf({})
  const seen = {} as Seen
  const page = mountDrafting(store, (now) => Object.assign(seen, now))
  await write(store, seen, page, '雾', true)
  await page.settle(() => void seen.drafting.finishDraft(true))
  await page.settle(() => void seen.drafting.leaveDraft())
  expect([prompts(), seen.drafting.making.map((d) => d.recipe.prompt)]).toEqual([['雾'], ['雾']])
})

it('a picture selected while a draft left by Escape is still being made stays selected', async () => {
  const { answers } = answering()
  const store = storeOf({ p })
  const seen = {} as Seen
  const page = mountDrafting(store, (now) => Object.assign(seen, now))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 900 }, [], act.newRecipe(store, '雾')))
  await page.settle(() => void seen.drafting.leaveDraft())
  await page.settle(() => seen.drafting.setSelection(new Set(['p'])))
  await page.settle(() => answers[0]?.resolve({ ok: true, rev: store.state.rev, result: { id: 'a', ids: ['a'] } }))
  expect([...seen.selection]).toEqual(['p'])
})

it('a new picture still being made shows on the canvas opened again, and another begun there lands clear of it', async () => {
  answering()
  const store = storeOf({})
  const seen = {} as Seen
  const see = (now: Seen) => Object.assign(seen, now)
  const page = mountDrafting(store, see)
  await write(store, seen, page, '雾')
  page.show(null)
  await page.settle()
  const again = mountDrafting(store, see)
  const [first] = seen.drafting.making
  await again.settle(() => seen.drafting.startDraft(first!.at))
  expect(first?.recipe.prompt).toBe('雾')
  expect(intersects(draftRect(first!), seen.drafting.ghost!)).toBe(false)
})

it.each<[string, boolean]>([
  ['run', true],
  ['left by a press away', false],
])('a new picture %s that the kernel did not make says why until it is asked for again, in the same way', async (_, start) => {
  const { store, seen, page, made, refuse } = writing()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  // Nothing waits to run it once it is there.
  store.set({ awaitingStart: null })
  await page.settle(() => void seen.drafting.finishDraft(start))
  vi.mocked(toast).mockClear()
  await refuse(LOST)
  const { message, detail, retry } = seen.drafting.notMade!
  expect([message, detail, vi.mocked(toast).mock.calls]).toEqual(['操作未完成，请重试', 'Failed to fetch', []])
  const { answers } = answering()
  await page.settle(retry!)
  expect([seen.drafting.notMade, seen.drafting.making]).toMatchObject([undefined, [written]])
  const picture = made()
  await page.settle(() => store.set({ doc: withMade(picture) }))
  await page.settle(() => answers[0]?.resolve({ ok: true, rev: store.state.rev, result: { ids: ['a'] } }))
  expect(run.mock.calls.map(([ids]) => ids)).toEqual(start ? [['a']] : [])
})

it.each<[string, boolean]>([
  ['run', true],
  ['left by a press away', false],
])('a new picture %s that the kernel made, its answer lost, goes on as if answered once its picture shows', async (_, start) => {
  const { store, seen, page, made, refuse } = writing()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  store.set({ awaitingStart: null })
  await page.settle(() => void seen.drafting.finishDraft(start))
  await refuse(LOST)
  const back = seen.drafting.draft
  await page.settle(() => store.set({ doc: withMade(made()) }))
  expect([back, seen.drafting.draft, [...seen.selection]]).toMatchObject([written, null, ['a']])
  expect(run.mock.calls.map(([ids]) => ids)).toEqual(start ? [['a']] : [])
})

it('生成 pressed without a connection leaves a new picture as it is written, to be asked for once that is back', async () => {
  const { store, seen, page } = writing()
  vi.mocked(toast).mockClear()
  await page.settle(() => store.set({ online: false }))
  await page.settle(() => void seen.drafting.finishDraft(true))
  await page.settle(() => store.set({ online: true }))
  expect([seen.drafting.draft, vi.mocked(api.execute).mock.calls, vi.mocked(toast).mock.calls]).toEqual([written, [], [['未连接，未生成']]])
})

it.each<[string, act.ModelPick[]]>([
  ['alone', []],
  ['with another model too', [{ model: 'm2', tier: '' }]],
])('a new picture asked for %s before the connection was lost does not run once its picture shows', async (_, others) => {
  const { store, seen, page, made, refuse } = writing()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  store.set({ backend: inputBackend([{ id: 'm' }, { id: 'm2' }]) })
  await page.settle(() => void seen.drafting.finishDraft(true, others))
  await page.settle(() => store.set({ online: false }))
  await refuse(LOST)
  vi.mocked(toast).mockClear()
  await page.settle(() => store.set({ online: true, doc: withMade(made()) }))
  expect([run.mock.calls, [...seen.selection], vi.mocked(toast).mock.calls]).toEqual([[], ['a'], [['连接中断，未生成']]])
  expect(seen.drafting.picks['a'] ?? []).toEqual(others)
})

it('a new picture whose answer was lost is asked for again under the same name, so that the kernel makes one', async () => {
  const { store, seen, page, refuse } = writing()
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 900 }, [], act.newRecipe(store, '雪夜')))
  await page.settle(() => void seen.drafting.finishDraft(true))
  await refuse(LOST)
  await page.settle(seen.drafting.notMade!.retry!)
  const [first, ...again] = vi.mocked(api.execute).mock.calls.map(([request]) => request.id)
  expect([typeof first, new Set(again)]).toEqual(['string', new Set([first])])
})

it.each<[string, Partial<act.Draft>, string]>([
  ['less a line it could not have', { inputs: [{ from: 'p', role: 'first' }] }, '雾中灯塔'],
  // The kernel keeps no words of its own in a picture that says what its shot does.
  ['for a shot rewritten since', { inputs: [], moves: 'p', recipe: { ...written.recipe, output: 'video', prompt: '潮水退去' } }, ''],
])('a new picture made %s, its answer lost, goes on once its picture shows', async (_, draft, prompt) => {
  const { store, seen, page, made, refuse } = writing()
  const docWith = (action: string, more: Record<string, NodeRecord> = {}): ProjectDocument => ({
    nodes: { p: { ...p, params: { ...p.params, shotId: 's1' } }, ...storyOf('s1', action), ...more },
    edges: {},
  })
  await page.settle(() => store.set({ awaitingStart: null, doc: docWith('潮水退去') }))
  await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, ...draft })))
  await page.settle(() => void seen.drafting.finishDraft(false))
  await refuse(LOST)
  const { params, ...node } = made()
  const recipe = { ...readImage({ params, ...node })!.recipe!, prompt }
  await page.settle(() => store.set({ doc: docWith('潮水涌来', { a: { ...node, params: { ...params, recipe } } }) }))
  expect([seen.drafting.draft, [...seen.selection]]).toEqual([null, ['a']])
})

it('a new picture whose answer was lost is asked for again in the same words, whatever its model takes by then', async () => {
  const { store, seen, page, refuse } = writing()
  await page.settle(() => void seen.drafting.finishDraft(false))
  await refuse(LOST)
  await page.settle(() => store.set({ backend: inputBackend([{ id: 'm', imageInputs: { maxImages: 0 } }]) }))
  await page.settle(seen.drafting.notMade!.retry!)
  const [first, ...again] = vi.mocked(api.execute).mock.calls.map(([request]) => request)
  expect(again).toEqual([first, first, first])
})

it('words left out of a new picture whose answer was lost come back in the next, though its model is not listed by then', async () => {
  const { store, seen, page, made, refuse } = writing()
  await page.settle(() => store.set({ awaitingStart: null, backend: inputBackend([{ id: 'm', takes: ['size'] }]) }))
  await page.settle(() => void seen.drafting.finishDraft(false))
  await refuse(LOST)
  await page.settle(() => store.set({ backend: inputBackend([]), doc: withMade(made()) }))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 900 }))
  expect(seen.drafting.draft?.recipe.prompt).toBe('雾中灯塔')
})

it('a new picture the kernel will not make as it was asked for is asked for as it is by then', async () => {
  const { store, seen, page, refuse } = writing()
  await page.settle(() => void seen.drafting.finishDraft(false))
  await refuse(LOST)
  // The first never reached the kernel, and the card its line comes from is deleted since.
  await page.settle(() => store.set({ doc: { nodes: {}, edges: {} } }))
  vi.mocked(api.execute).mockResolvedValue({ ok: false, code: 'conflict', message: 'p', rev: 1 })
  await page.settle(() => void seen.drafting.finishDraft(false))
  await page.settle(() => void seen.drafting.finishDraft(false))
  expect(vi.mocked(api.execute).mock.calls.map(([r]) => r.command)).toEqual([...Array<string>(3).fill('canvas.paste'), 'node.create'])
})

it('a new picture left less a line, its answer lost, is made with that line to run', async () => {
  const { store, seen, page, refuse } = writing()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  await page.settle(() => {
    store.set({ awaitingStart: null, doc: { nodes: { p, q: { ...p, id: 'q' } }, edges: {} } })
    // Its model takes one of the two.
    store.set({ backend: inputBackend([{ id: 'm', imageInputs: { maxImages: 1 } }]) })
  })
  await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, inputs: [...d.inputs, { from: 'q', role: 'reference' }] })))
  await page.settle(() => void seen.drafting.finishDraft(false))
  await refuse(LOST)
  await page.settle(() => store.set({ backend: inputBackend([{ id: 'm' }]) }))
  const { answers } = answering()
  await page.settle(() => void seen.drafting.finishDraft(true))
  await page.settle(() => answers[0]?.resolve({ ok: true, rev: 1, result: { ids: ['b'] } }))
  const sent = (vi.mocked(api.execute).mock.calls[0]![0].args as { edges: { from: string }[] }).edges.map((e) => e.from)
  expect([sent, run.mock.calls.map(([ids]) => ids)]).toEqual([['p', 'q'], [['b']]])
})

it.each<[string, (seen: Seen) => void, string]>([
  ['written otherwise', (seen) => seen.drafting.changeDraft((d) => ({ ...d, recipe: { ...d.recipe, prompt: '雪夜' } })), '雪夜'],
  // Its field sends what is typed only as it is left.
  ['typed on', () => Object.assign(document, { querySelector: () => ({ value: '雪夜' }) }), '雾中灯塔'],
])('a new picture %s since its answer was lost stays, clear of the picture once that shows, and runs nothing', async (_, edit, words) => {
  const { store, seen, page, made, refuse } = writing()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  await page.settle(() => void seen.drafting.finishDraft(true))
  await refuse(LOST)
  await page.settle(() => edit(seen))
  await page.settle(() => store.set({ doc: withMade(made()) }))
  expect([seen.drafting.draft?.recipe.prompt, run.mock.calls]).toEqual([words, []])
  expect(intersects(seen.drafting.ghost!, cardRect(made()))).toBe(false)
})

it.each<[string, Partial<act.Draft>]>([
  ['words', { recipe: { ...written.recipe, prompt: '雪夜' } }],
  ['settings', { recipe: { ...written.recipe, count: 1 } }],
  ['lines', { inputs: [] }],
])(
  'a new picture with other %s asked for once the first answer was lost is not taken for the first, which does not run',
  async (_, other) => {
    const { store, seen, page, made, refuse } = writing()
    const run = vi.spyOn(api, 'run').mockResolvedValue({})
    run.mockClear()
    await page.settle(() => void seen.drafting.finishDraft(true))
    await refuse(LOST)
    vi.spyOn(console, 'error').mockImplementationOnce(() => undefined)
    await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, ...other })))
    await page.settle(() => void seen.drafting.finishDraft(true))
    await page.settle(() => store.set({ doc: withMade(made()) }))
    expect(seen.drafting.draft).toMatchObject(other)
    expect(run.mock.calls).toEqual([])
  },
)

it('a new picture being written goes as someone else signs in, and does not run once its picture shows', async () => {
  const { store, seen, page, made, refuse } = writing()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  await page.settle(() => void seen.drafting.finishDraft(true))
  await refuse(LOST)
  const principal = { id: 'bob' } as State['principal']
  await page.settle(() => store.set({ principal, doc: withMade(made()), drafts: [], making: [] }))
  expect([seen.drafting.draft, run.mock.calls]).toEqual([null, []])
})

it('what one person was writing, on the canvas and before that, is not the next one’s who signs in, and is back with them', async () => {
  const { answers } = answering()
  const store = windowed()(storeOf({}))
  const seen = {} as Seen
  const page = mountDrafting(store, (now) => Object.assign(seen, now))
  await write(store, seen, page, '雾')
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 5000 }, [], act.newRecipe(store, '雾中灯塔')))
  /** `id` signs in from another tab, which this one finds out as its connection comes back. */
  const signIn = (id: string) => {
    const { project, backend, settings, doc: document, rev } = store.state
    const session = {
      project,
      backend,
      settings,
      document,
      rev,
      runs: [],
      principal: { ...store.state.principal, id },
    } as unknown as Session
    vi.spyOn(api, 'session').mockResolvedValueOnce(session)
    return page.settle(() => void store.reload())
  }
  await signIn('bob')
  const next = [seen.drafting.draft, store.state.drafts]
  await write(store, seen, page, '雪')
  await page.settle(() => answers.at(-1)?.resolve({ ok: true, rev: store.state.rev, result: { id: 'a' } }))
  await signIn('me')
  expect([next, await drafted(seen, page)]).toEqual([
    [null, []],
    ['雾中灯塔', '雾'],
  ])
})

it('a new picture moved before the kernel answers for it runs', async () => {
  const { store, seen, page } = writing()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  const answer = Promise.withResolvers<Outcome>()
  vi.mocked(api.execute).mockReturnValue(answer.promise)
  await page.settle(() => void seen.drafting.finishDraft(true))
  const [{ position, params }] = (vi.mocked(api.execute).mock.calls.at(-1)![0].args as { nodes: [NodeRecord] }).nodes
  for (const at of [position, { x: 2000, y: 0 }])
    await page.settle(() => store.set({ doc: withMade({ id: 'a', type: IMAGE, position: at, params }) }))
  await page.settle(() => answer.resolve({ ok: true, rev: 1, result: { ids: ['a'] } }))
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([['a']])
})

it('a new picture whose picture someone deleted before it was asked for again stays, says so, and is asked for as another', async () => {
  const { seen, page, refuse } = writing()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  await page.settle(() => void seen.drafting.finishDraft(true))
  await refuse(LOST)
  // The kernel answers as it did the first time.
  vi.mocked(api.execute).mockResolvedValue({ ok: true, rev: 1, result: { ids: ['a'] } })
  await page.settle(seen.drafting.notMade!.retry!)
  expect([seen.drafting.draft?.recipe.prompt, seen.drafting.notMade?.message]).toEqual(['雾中灯塔', '图片已被删除，请重试'])
  vi.mocked(api.execute).mockResolvedValue({ ok: true, rev: 1, result: { ids: ['b'] } })
  await page.settle(seen.drafting.notMade!.retry!)
  const names = vi.mocked(api.execute).mock.calls.map(([request]) => request.id)
  expect([names.length, new Set(names.slice(0, -1)).size, new Set(names).size]).toEqual([4, 1, 2])
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([['b']])
})

it('a new picture undone before the kernel answers for it neither comes back nor runs', async () => {
  const { answers } = answering()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  const { store, seen, page } = writing()
  const made = Promise.withResolvers<Outcome>()
  vi.mocked(api.execute).mockReturnValue(made.promise)
  await page.settle(() => void seen.drafting.finishDraft(true))
  const [{ position, params }] = (vi.mocked(api.execute).mock.calls.at(-1)![0].args as { nodes: [NodeRecord] }).nodes
  await page.settle(() => store.set({ doc: withMade({ id: 'a', type: IMAGE, position, params }) }))
  await page.settle(() => store.set({ doc: { nodes: { p }, edges: {} } }))
  const shown = seen.drafting.making
  await page.settle(() => made.resolve({ ok: true, rev: 1, result: { ids: ['a'] } }))
  expect([answers, shown, run.mock.calls, [...seen.selection]]).toEqual([[], [], [], []])
})

const gone = '参考「海边」已删除'
it.each<[string, (drafts: ReturnType<typeof writing>) => Promise<void>]>([
  [
    'while it was written',
    async ({ store, seen, page }) => {
      await page.settle(() => store.set({ doc: { nodes: {}, edges: {} } }))
      await page.settle(() => void seen.drafting.finishDraft(true))
    },
  ],
  [
    'before the kernel was asked for it, after the one before',
    async ({ store, seen, page }) => {
      const before = Promise.withResolvers<Outcome>()
      vi.mocked(api.execute).mockReturnValueOnce(before.promise)
      const { inputs, recipe } = written
      await page.settle(() => seen.drafting.startDraft({ x: 0, y: 900 }, [], act.newRecipe(store, '雪夜')))
      await page.settle(() => void seen.drafting.finishDraft(false))
      await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, inputs, recipe))
      await page.settle(() => void seen.drafting.finishDraft(true))
      await page.settle(() => store.set({ doc: { nodes: {}, edges: {} } }))
      await page.settle(() => before.resolve({ ok: true, rev: 1, result: { id: 'b' } }))
      vi.mocked(api.execute).mockClear()
    },
  ],
])('a new picture made from one deleted %s does not run without it, says so, and does once disconnected', async (_, lose) => {
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  const drafts = writing()
  const { seen, page } = drafts
  await lose(drafts)
  expect([seen.drafting.notMade?.message, vi.mocked(api.execute).mock.calls, run.mock.calls]).toEqual([gone, [], []])
  await page.settle(seen.drafting.notMade!.disconnect!)
  expect([seen.drafting.notMade, seen.drafting.draft?.inputs]).toEqual([undefined, []])
  vi.mocked(api.execute).mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  await react(() => seen.drafting.finishDraft(true))
  expect(run.mock.calls.map(([ids]) => ids)).toEqual([['a']])
})

it('a toast too says why the kernel did not make a new picture while something covers the canvas, as 模型库 does', async () => {
  const { seen, page, refuse } = writing()
  await page.settle(() => void seen.drafting.finishDraft(true))
  onTestFinished(holdModal('place'))
  vi.mocked(toast).mockClear()
  await refuse(PAUSED)
  expect([vi.mocked(toast).mock.calls, seen.drafting.notMade?.message]).toEqual([[[PAUSED.message]], PAUSED.message])
})

it('a new picture the kernel refused no longer says why once it is written otherwise', async () => {
  const { seen, page, refuse } = writing()
  await page.settle(() => void seen.drafting.finishDraft(true))
  await refuse(PAUSED)
  const why = seen.drafting.notMade?.message
  await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, recipe: { ...d.recipe, prompt: '雪夜' } })))
  expect([why, seen.drafting.notMade]).toEqual([PAUSED.message, undefined])
})

it('a toast says why the kernel did not make a new picture while another is written in its place', async () => {
  const { store, seen, page, refuse } = writing()
  await page.settle(() => void seen.drafting.finishDraft(false))
  await page.settle(() => seen.drafting.startDraft({ x: 900, y: 0 }, [], act.newRecipe(store, '雪夜')))
  vi.mocked(toast).mockClear()
  await refuse(PAUSED)
  expect([vi.mocked(toast).mock.calls, seen.drafting.notMade]).toEqual([[[PAUSED.message]], undefined])
})

it('a draft with words left by Escape stays as a picture not run, with nothing selected', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  execute.mockClear()
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '雾中灯塔')))
  await react(() => seen.drafting.leaveDraft())
  expect({ sent: execute.mock.calls.map(([r]) => r.command), draft: seen.drafting.draft, selected: [...seen.selection] }).toEqual({
    sent: ['node.create'],
    draft: null,
    selected: [],
  })
})

it.each<[string, Outcome, string[]]>([
  ['stays as a picture not run', { ok: true, rev: 1, result: { id: 'a' } }, []],
  ['is told as not saved, and written on, when it cannot be made', { ok: false, code: 'failed', rev: -1, message: '' }, ['新图片：未保存']],
])('a draft with words %s as the window goes', async (_, outcome, left) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue(outcome)
  execute.mockClear()
  const store = storeOf({})
  const forget = keepDrafts(store)
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  expect(await react(() => saveAll(true))).toEqual([])
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '雾中灯塔')))
  // Another page or project leaves it to the window.
  expect(await react(() => saveAll())).toEqual([])
  expect(await react(() => saveAll(true))).toEqual(left)
  forget()
  const draft = seen.drafting.draft?.recipe.prompt
  expect({ sent: execute.mock.calls.map(([r]) => r.command), draft }).toEqual({ sent: ['node.create'], draft: left[0] && '雾中灯塔' })
})

it.each<[string, Partial<State>, string[]]>([
  ['the words on the empty canvas', { start: { recipe: written.recipe } }, ['雾中灯塔']],
  [
    'new pictures no canvas shows',
    { drafts: [{ ...written, at: { x: 3, y: 900 }, recipe: { ...written.recipe, prompt: '雾' } }, written] },
    ['雾', '雾中灯塔'],
  ],
])('%s stay as pictures not run as the window goes, once each', async (_, kept, words) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  execute.mockClear()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  const store = storeOf({ p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params: {} } })
  store.set(kept)
  const forget = keepDrafts(store)
  expect([await saveAll(true), await saveAll(true)]).toEqual([[], []])
  forget()
  const made = execute.mock.calls.map(([{ args }]) => {
    const { params, nodes } = args as { params?: ImageParams; nodes?: [{ params: ImageParams }] }
    return (params ?? nodes![0].params).recipe?.prompt
  })
  expect([made, run.mock.calls]).toEqual([words, []])
})

it.each<[string, Partial<State>]>([
  ['the words on the empty canvas', { start: { recipe: written.recipe } }],
  ['a new picture no canvas shows', { drafts: [{ at: written.at, recipe: written.recipe, inputs: [] }] }],
])('%s, asked for again as the window closes, the first answer lost, make one picture', async (_, kept) => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const execute = vi.spyOn(api, 'execute').mockRejectedValue(LOST)
  execute.mockClear()
  const store = storeOf({})
  store.set(kept)
  const forget = keepDrafts(store)
  const first = await saveAll(true)
  execute.mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  expect([first, await saveAll(true)]).toEqual([['新图片：未保存'], []])
  forget()
  const [{ id }] = execute.mock.calls[0]!
  expect([typeof id, new Set(execute.mock.calls.map(([r]) => JSON.stringify(r))).size]).toEqual(['string', 1])
})

it('checks the live editor before reloading and retries the handoff without a second edit', async () => {
  const store = storeOf({})
  const reload = vi.fn()
  vi.stubGlobal('location', { hostname: '127.0.0.1', reload })
  const held = new Map<string, string>()
  const storage = {
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, text: string) => void held.set(key, text),
    removeItem: (key: string) => void held.delete(key),
  }
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  const denied = vi.spyOn(storage, 'setItem').mockImplementation(() => {
    throw new DOMException('Full', 'QuotaExceededError')
  })
  keepStart(store, storage)
  onTestFinished(keepDrafts(store))
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 4, y: 10 }, [], act.newRecipe(store, '无人经过的码头')))
  expect(store.state.drafts).toEqual([])
  await expect(reopen()).rejects.toThrow('新图片：未保存')
  expect(reload).not.toHaveBeenCalled()
  denied.mockRestore()
  await reopen()
  expect(reload).toHaveBeenCalledOnce()
  const next = storeOf({})
  keepStart(next, storage)
  expect(next.state.drafts).toMatchObject([{ recipe: { prompt: '无人经过的码头' } }])
})

it('a draft with nothing typed, its words a text’s, left by Escape goes with its line', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  execute.mockClear()
  const store = storeOf({ t: { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: '雾中灯塔' } } })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [{ from: 't', role: PROMPT }]))
  await react(() => seen.drafting.leaveDraft())
  expect({ sent: execute.mock.calls.length, draft: seen.drafting.draft }).toEqual({ sent: 0, draft: null })
})

/** A store holding text `t`, of `words`. */
const withText = (words: string) =>
  storeOf({ t: { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: words } } })
const fromText: act.Draft['inputs'] = [{ from: 't', role: PROMPT }]

it('a closed copy whose own words a text’s take the place of gives them to no next draft', async () => {
  const store = withText('水彩')
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, fromText, act.newRecipe(store, '雾'), undefined, undefined, 'replace'))
  await page.settle(() => seen.drafting.cancelDraft())
  await page.settle(() => seen.drafting.startDraft({ x: 400, y: 0 }))
  expect(seen.drafting.draft?.recipe.prompt).toBe('')
})

it('a copy whose own words a text’s take the place of, left, goes with its line as one with nothing typed', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  execute.mockClear()
  const store = withText('水彩')
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, fromText, act.newRecipe(store, '雾'), undefined, undefined, 'replace'))
  await react(() => seen.drafting.leaveDraft())
  expect({ sent: execute.mock.calls.length, draft: seen.drafting.draft }).toEqual({ sent: 0, draft: null })
})

it('a draft with words of its own runs though the text that adds to them is empty', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['a'] } })
  execute.mockClear()
  const store = storeOf({ t: { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: ' ' } } })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [{ from: 't', role: PROMPT }], act.newRecipe(store, '雾')))
  await react(() => seen.drafting.finishDraft(true))
  expect({ sent: execute.mock.calls.map(([r]) => r.command), kept: !!seen.drafting.draft }).toEqual({
    sent: ['canvas.paste'],
    kept: false,
  })
})

it('a draft run with no words of its own and an empty text says to write a prompt and stays', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['a'] } })
  execute.mockClear()
  const store = storeOf({ t: { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: ' ' } } })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [{ from: 't', role: PROMPT }]))
  await react(() => seen.drafting.finishDraft(true))
  expect({ told: vi.mocked(toast).mock.calls.at(-1)?.[0], sent: execute.mock.calls.length, kept: !!seen.drafting.draft }).toEqual({
    told: '先输入提示词',
    sent: 0,
    kept: true,
  })
})

const made: Outcome = { ok: true, rev: 1, result: { id: 'a' } }
it.each<[string, Outcome, string, Partial<Recipe>, string | undefined]>([
  ['goes once a picture is made of it', made, '雾中灯塔', {}, undefined],
  ['goes once a picture is made of it, written otherwise by then', made, '雾中灯塔', { prompt: '雪夜里的灯塔' }, undefined],
  ['stays when the kernel refuses the picture', { ok: false, code: 'failed', message: '画布已满', rev: 1 }, '雾中灯塔', {}, '雾中灯塔'],
  ['stays when a picture is made of other words', made, '另一句', {}, '雾中灯塔'],
  ['stays when a picture is made without it, its model taking no words', made, '雾中灯塔', { model: 'w' }, '雾中灯塔'],
])('what was written on the empty canvas %s', async (_, outcome, words, changed, left) => {
  vi.spyOn(console, 'warn').mockImplementationOnce(() => undefined)
  const execute = vi.spyOn(api, 'execute').mockResolvedValue(outcome)
  vi.spyOn(api, 'run').mockResolvedValue({})
  const store = storeOf({})
  const recipe = { ...act.newRecipe(store, '雾中灯塔'), model: 'm' }
  store.set({ backend: wordsAndNone(), start: { recipe } })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], { ...recipe, prompt: words }))
  await page.settle(() => seen.drafting.changeDraft((d) => ({ ...d, recipe: { ...d.recipe, ...changed } })))
  await react(() => seen.drafting.finishDraft(true))
  expect([execute.mock.calls[0]?.[0].command, store.state.start.recipe?.prompt]).toEqual(['node.create', left])
  // Answered for, it is no page's to go on with: its picture may be gone by then.
  expect(store.state.drafts).toEqual([])
})

it('a new picture being written is kept in this project, not run, before another opens from the canvas', async () => {
  let made: (outcome: Outcome) => void = () => undefined
  const execute = vi.spyOn(api, 'execute').mockReturnValueOnce(new Promise((resolve) => (made = resolve)))
  execute.mockClear()
  const run = vi.spyOn(api, 'run')
  run.mockClear()
  const another = vi.spyOn(api, 'newProject').mockResolvedValueOnce(null)
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], act.newRecipe(store, '雾中灯塔')))
  let opening = Promise.resolve()
  await page.settle(() => {
    opening = act.projects.create()
  })
  const early = another.mock.calls.length
  made({ ok: true, rev: 1, result: { id: 'a' } })
  await react(() => opening)
  expect({
    sent: execute.mock.calls.map(([r]) => r.command),
    early,
    opened: another.mock.calls.length,
    ran: run.mock.calls.length,
  }).toEqual({
    sent: ['node.create'],
    early: 0,
    opened: 1,
    ran: 0,
  })
})

it.each<[string, string, act.Draft['inputs'], boolean]>([
  ['with words still being typed goes on once the project is open in the window again', '雾中灯塔', [], true],
  ['with a line goes on too', '', [{ from: 'p', role: 'reference' }], true],
  ['with neither goes, as a press away drops it', '', [], false],
])('a new picture the page is loaded anew under, %s', async (_, typed, inputs, back) => {
  const store = storeOf({})
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 3, y: 4 }, inputs, act.newRecipe(store)))
  // The field typed in sends its words only as it is left.
  const type = () => seen.drafting.changeDraft((d) => ({ ...d, recipe: { ...d.recipe, prompt: typed } }))
  Object.assign(document, { activeElement: Object.assign(new HTMLElement(), { blur: type }) })
  await page.settle(() => onWindow.get('pagehide')?.())
  const written = seen.drafting.draft
  expect(written?.recipe.prompt).toBe(typed)

  const next = storeOf({})
  next.set({ drafts: store.state.drafts })
  mountDrafting(next, (s) => (seen = s))
  expect({ draft: seen.drafting.draft, left: next.state.drafts }).toEqual({ draft: back ? written : null, left: [] })
})

it.each<[string, TextMode | null]>([
  ['an old line', null],
  ['a line whose words take their place', 'replace'],
])(
  'a copy whose own words a text hides on %s, run while the text is empty, says to write there, flashes the text and stays',
  async (_, mode) => {
    const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['a'] } })
    execute.mockClear()
    const store = storeOf({ t: { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: ' ' } } })
    const flashed: string[] = []
    let seen = {} as Seen
    const page = mountDrafting(
      store,
      (s) => (seen = s),
      (id) => flashed.push(id),
    )
    const inputs: act.Draft['inputs'] = [{ from: 't', role: PROMPT }]
    await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, inputs, act.newRecipe(store, '雾'), undefined, undefined, mode))
    await react(() => seen.drafting.finishDraft(true))
    expect({
      told: vi.mocked(toast).mock.calls.at(-1)?.[0],
      flashed,
      sent: execute.mock.calls.length,
      kept: !!seen.drafting.draft,
    }).toEqual({
      told: '先写提示词片段',
      flashed: ['t'],
      sent: 0,
      kept: true,
    })
  },
)

it.each<[string, string[] | undefined, { sent: string[]; ran: string[][]; kept: boolean }]>([
  ['takes one says to write it and stays', undefined, { sent: [], ran: [], kept: true }],
  [
    'takes none, as a workflow that marks none, is made and run without one',
    ['size'],
    { sent: ['node.create'], ran: [['a']], kept: false },
  ],
])('a draft run with no words whose model %s', async (_, takes, done) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  execute.mockClear()
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  run.mockClear()
  const store = storeOf({})
  const recipe = { ...act.newRecipe(store), model: 'm', prompt: '' }
  const model = { id: 'm', name: 'm', backend: 'b', tiers: [''], capabilities: ['text-to-image'], ...(takes && { takes }) }
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
  store.set({ backend: { models: [model], backends: [{ id: 'b', name: 'b', ready: true, offers }], runsOn: {} } as never })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], recipe))
  await react(() => seen.drafting.finishDraft(true))
  expect({
    sent: execute.mock.calls.map(([r]) => r.command),
    ran: run.mock.calls.map(([ids]) => ids),
    kept: !!seen.drafting.draft,
  }).toEqual(done)
})

const inputBackend = (
  models: {
    id: string
    takes?: string[]
    imageInputs?: { mode?: 'references' | 'source'; maxImages?: number; required?: ('init' | 'first' | 'last')[] }
  }[],
) => {
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [{ id: 'd', name: 'Depth', kinds: ['depth'] }] }
  return {
    models: models.map((model) => ({
      ...model,
      name: model.id,
      backend: 'b',
      tiers: [''],
      capabilities: ['text-to-image', 'image-to-image', 'references', 'control'],
    })),
    backends: [{ id: 'b', name: 'b', ready: true, offers }],
    runsOn: {},
  } as unknown as BackendInfo
}

it.each<
  [
    string,
    { takes?: string[]; imageInputs?: { mode?: 'references' | 'source'; maxImages?: number; required?: ('init' | 'first' | 'last')[] } },
    act.Draft['inputs'],
    string,
  ]
>([
  ['a missing required image', { imageInputs: { required: ['init'] } }, [], '请添加底图'],
  [
    'too many reference images',
    { imageInputs: { mode: 'references', maxImages: 1 } },
    [
      { from: 'one', role: 'reference' },
      { from: 'two', role: 'reference' },
    ],
    '最多添加 1 张图片',
  ],
  ['a prompt a workflow does not accept', { takes: ['size'] }, [{ from: 't', role: PROMPT }], '当前工作流不接收提示词'],
])('a draft start blocked by %s stays unscheduled', async (_, model, inputs, reason) => {
  // Its page gone after, the draft stays as a picture not run.
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['a'] } })
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const backend = inputBackend([{ id: 'm', ...model }])
  const text = { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本 1', text: '雾' } }
  const store = storeOf({ t: text, one: { ...p, id: 'one' }, two: { ...p, id: 'two' } })
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 64, height: 64, count: 1 }, backend, '雾')
  store.set({ backend })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, inputs, recipe))
  await react(() => seen.drafting.finishDraft(true))
  expect({
    told: vi.mocked(toast).mock.calls.at(-1)?.[0],
    sent: execute.mock.calls.length,
    ran: run.mock.calls.length,
    kept: !!seen.drafting.draft,
  }).toEqual({
    told: reason,
    sent: 0,
    ran: 0,
    kept: true,
  })
})

const mapped: act.Draft['inputs'] = [{ from: 'p', role: 'control' }]
it('keeps the hand-drawn control map connected when leaving a draft without a prompt', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['a'] } })
  execute.mockClear()
  const params: ImageParams = { name: '涂鸦', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const store = storeOf({ p: { id: 'p', type: IMAGE, position: { x: 900, y: 0 }, params } })
  const backend = inputBackend([{ id: 'm' }])
  store.set({ backend })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 64, height: 64, count: 1 }, backend)
  const control = { ...recipe.control, adapter: 'd', kind: 'scribble' }
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, mapped, { ...recipe, control }))
  await react(() => seen.drafting.leaveDraft())
  expect(execute.mock.calls[0]?.[0].args).toMatchObject({
    nodes: [{ params: { recipe: { control } } }],
    edges: [{ from: 'p', port: 'control' }],
  })
})
it.each<[string, act.Draft['inputs'], string | undefined, 'picture' | undefined]>([
  ['a wire drawn to a draft as its layout brings a photo', [], 'p', 'picture'],
  ['a copy of a picture that follows a map follows it as one', mapped, undefined, undefined],
  ['a wire drawn in place of the map a copy follows brings a map', mapped, 'q', undefined],
])('%s, and the picture it becomes has it so', async (_, inputs, wired, from) => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { ids: ['a'] } })
  execute.mockClear()
  const params: ImageParams = { name: '', recipe: null, results: [], current: 0, size: 320, steps: [], outputs: {} }
  const photo = (id: string) => ({ id, type: IMAGE, position: { x: 900, y: 0 }, params })
  const store = storeOf({ p: photo('p'), q: photo('q') })
  const backend = inputBackend([{ id: 'm' }])
  store.set({ backend })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 64, height: 64, count: 1 }, backend, '雾')
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, inputs, recipe))
  if (wired) await page.settle(() => seen.drafting.feedDraft(wired, 'control'))
  await react(() => seen.drafting.finishDraft(false))
  const pasted = execute.mock.calls.map(([r]) => r.args as { nodes: { params: ImageParams }[]; edges: { port: string }[] })
  expect(pasted.map(({ nodes, edges }) => [nodes[0]?.params.recipe?.control.from, edges.map((e) => e.port)])).toEqual([[from, ['control']]])
})

it('a draft start checks the image inputs of every compared model before it clears the draft', async () => {
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'a' } })
  const run = vi.spyOn(api, 'run').mockResolvedValue({})
  const backend = inputBackend([{ id: 'main' }, { id: 'needs-image', imageInputs: { required: ['init'] } }])
  const store = storeOf({})
  const recipe = defaultRecipe({ model: 'main', tier: '', width: 64, height: 64, count: 1 }, backend, '雾')
  store.set({ backend })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }, [], recipe))
  await react(() => seen.drafting.finishDraft(true, [{ model: 'needs-image', tier: '' }]))
  expect({
    told: vi.mocked(toast).mock.calls.at(-1)?.[0],
    sent: execute.mock.calls.length,
    ran: run.mock.calls.length,
    kept: !!seen.drafting.draft,
  }).toEqual({
    told: '请添加底图',
    sent: 0,
    ran: 0,
    kept: true,
  })
})

it.each<[string, string | null]>([
  ['the picture it will feed, which would close a loop', '会连成一个圈'],
  ['another picture', null],
])("a draft started from a picture's empty port, for its own reference port, refuses %s", (_, refused) => {
  const backend = { models: [{ id: 'm', capabilities: ['text-to-image', 'image-to-image'] }], samplers: [], schedulers: [], controls: [] }
  const recipe = defaultRecipe({ model: 'm', tier: 'high', width: 64, height: 64, count: 1 }, backend as never, '灯塔')
  const picture = (id: string): NodeRecord => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe, results: [], current: 0, size: 256, steps: [], outputs: {} },
  })
  const doc = { nodes: { x: picture('x'), y: picture('y') }, edges: {} }
  const draft: act.Draft = { at: { x: 0, y: 0 }, recipe, inputs: [], feeds: { node: 'x', role: 'init' } }
  expect(connectBlocker(withDraft(doc, draft), refused ? 'x' : 'y', DRAFT, 'reference')).toBe(refused)
})

it('asking for the prompt of a picture not selected, as its card’s 重试 does, selects it alone for its field to take the keys', async () => {
  const backend = { models: [], samplers: [], schedulers: [], controls: [] }
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 64, height: 64, count: 1 }, backend as never, '')
  const picture = (id: string): NodeRecord => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: id, recipe, results: [], current: 0, size: 256, steps: [], outputs: {} },
  })
  const store = storeOf({ a: picture('a'), b: picture('b') })
  let seen = {} as Seen
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => another(seen))
  await page.settle(() => seen.drafting.askPrompt('a'))
  expect({ selected: [...seen.selection], asked: store.state.writePrompt }).toEqual({ selected: ['a'], asked: 'a' })
})

const theirs = '未继续：小李 提交的任务已暂停，只有本人能继续'
it.each([
  ['lets that run go', undefined, []],
  ['says whose it is when only its own person may', theirs, [[theirs]]],
])('running a picture whose run was held after a restart, as Ctrl+Enter does, %s', async (_, refused, said) => {
  const going = vi.spyOn(api, 'continueRuns')
  if (refused === undefined) going.mockResolvedValue(undefined)
  else going.mockRejectedValue(new Error(refused))
  vi.mocked(toast).mockClear()
  const startedBy = { account: refused === undefined ? 'me' : 'li', name: '' }
  const node: NodeRecord = {
    id: 'a',
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: { name: 'a', recipe: null, results: [], current: 0, size: 256, steps: [], outputs: {}, startedBy },
  }
  const held = new Map<string, RunState>([['a', { node: 'a', state: 'queued', kind: 'generate', paused: true }]])
  let seen = {} as Seen
  const store = storeOf({ a: node })
  store.set({ server: {} as never, principal: { ...store.state.principal, account: 'me' }, runs: held })
  const page = mountDrafting(store, (s) => (seen = s))
  await page.settle(() => seen.drafting.runPicture('a'))
  expect({ continued: going.mock.calls, said: vi.mocked(toast).mock.calls }).toEqual({ continued: [[['a']]], said })
})

it('keeps the words being typed for a new picture as a picture not run where the canvas falls', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const store = storeOf({})
  const execute = vi
    .spyOn(api, 'execute')
    .mockReset()
    .mockResolvedValue({ ok: true, rev: 1, result: ['a'] } as unknown as Outcome)
  let seen = {} as Seen
  let broken = false
  const see = (s: Seen) => (seen = s)
  const page = mountDrafting(store, see, undefined, undefined, () => broken)
  await page.settle(() => seen.drafting.startDraft({ x: 0, y: 0 }))
  await page.type('提示词', '雾中灯塔')
  broken = true
  await page.settle(() => seen.drafting.setSelection(new Set(['b'])))
  await page.settle()
  expect(JSON.stringify(execute.mock.calls)).toContain('雾中灯塔')
})
