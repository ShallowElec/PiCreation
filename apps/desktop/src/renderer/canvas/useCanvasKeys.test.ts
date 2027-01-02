import type { Session } from '@picreation/kernel/shared/api'
import { APP_KEYBINDINGS } from '@picreation/kernel/shared/appContributions'
import { defaultRecipe, IMAGE, NOTHING_OFFERED } from '@picreation/kernel/shared/image'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { createElement } from 'react'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { holdModal } from '../modal'
import { Store } from '../store'
import { openDelivery } from '../chrome/ExportCard'
import { toast } from '../toast'
import { runAll } from './CardControls'
import { Text } from './controls'
import { underWay } from './gesture'
import type { Incoming } from './incoming'
import { keyHandlers, useCanvasKeys, type CanvasKeys } from './useCanvasKeys'

// What runs is the run button's business (CardControls.test); here, only which pictures the key hands it.
vi.mock(import('./CardControls'), async (original) => ({ ...(await original()), runAll: vi.fn() }))
vi.mock(import('../chrome/ExportCard'), async (original) => ({ ...(await original()), openDelivery: vi.fn() }))
vi.mock(import('../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

// The page's modules read the window and location at import. The window hears the keys the canvas listens for. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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

it('Ctrl+Enter on a selected frame runs the pictures it holds, as its 生成 button does', () => {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const scene = {
    selected: new Set(['f', 'b']),
    solo: null,
    frameById: new Map([['f', {}]]),
    membersOfFrame: (id: string) => (id === 'f' ? ['a', 'b'] : []),
  }
  const { handlers } = keyHandlers({ store, scene, draftRun: { current: null } } as unknown as Parameters<typeof keyHandlers>[0])
  handlers.run({} as KeyboardEvent)
  expect(vi.mocked(runAll).mock.calls.map(([, ids]) => ids)).toEqual([['a', 'b']])
})

it('Ctrl+Enter while a new picture is written runs it, as its 生成 button does', () => {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const ran: string[] = []
  const draftRun = { current: () => void ran.push('draft') }
  const scene = { selected: new Set(), solo: null }
  const runPicture = (id: string) => ran.push(id)
  const { handlers } = keyHandlers({ store, scene, draftRun, runPicture } as unknown as Parameters<typeof keyHandlers>[0])
  handlers.run({} as KeyboardEvent)
  expect(ran).toEqual(['draft'])
})

it.each([true, false])('Ctrl+Enter uses the draft price, not the selected picture’s opposite price (paid draft: %s)', (paid) => {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  store.set({ agentLine: true })
  const sent: string[] = []
  const draftRun = { current: () => void sent.push('draft') }
  const runPicture = (id: string) => sent.push(id)
  const targets = { store, scene: { solo: 'other' }, draftRun, runPicture }
  const { handlers } = keyHandlers(targets as unknown as Parameters<typeof keyHandlers>[0])
  mount(null)
  const box = { getBoundingClientRect: () => ({ left: 900, top: 300, right: 980, bottom: 328, width: 80, height: 28 }) }
  // The node is drawn before the draft, both with their run buttons under the conversation.
  const drawn = [
    ['.node', { ...box, hasAttribute: () => !paid }],
    ['.draft-card', { ...box, hasAttribute: () => paid }],
    ['.ask-panel', box],
  ] as const
  Object.assign(document, { querySelector: (query: string) => drawn.find(([name]) => query.includes(name))?.[1] ?? null })
  const press = (repeat: boolean) => {
    handlers.run({ repeat, ctrlKey: true, key: 'Enter' } as KeyboardEvent)
    return [store.state.agentLine, ...sent]
  }
  const first = paid ? [false] : [true, 'draft']
  expect([press(false), press(true)]).toEqual([first, first])
  if (paid) press(false)
  expect([store.state.agentLine, ...sent]).toEqual([!paid, 'draft'])
})

it.each([
  ['the editor shortcut', false, true],
  ['the editor shortcut submitted by a prompt', true, true],
  ['plain Enter in a draft prompt', true, false],
  ['plain Enter on the location chip', false, false],
] as const)('holding %s cannot press the newly focused option', async (_, prompt, modified) => {
  const chip = !prompt && !modified
  class Target {
    tagName = 'BUTTON'
    attrs: Record<string, string> = {}
    option = false
    hasAttribute = (name: string) => name in this.attrs
    matches = (selector: string) =>
      this.tagName === 'BUTTON' && (selector.includes('button') || (this.option && selector === '.place-pick'))
  }
  vi.stubGlobal('HTMLElement', Target)
  const run = vi.fn()
  const keys = {
    handlers: { run },
    keymap: APP_KEYBINDINGS.filter((b) => b.command === 'run').map((b) => ({ ...b, plugin: APP, label: '生成' })),
    context: { canvas: true, edit: modified, 'scope.run': true },
    editing: modified,
  } as unknown as CanvasKeys
  const submit = vi.fn()
  const page = mount(
    createElement(() => {
      useCanvasKeys(keys, { current: null })
      return prompt ? createElement(Text, { name: '描述', value: '雾', onCommit: vi.fn(), onSubmit: submit }) : null
    }),
  )
  const enter = async (repeat: boolean, mod: boolean, submitted = false) => {
    const mac = navigator.platform.startsWith('Mac')
    const event = Object.assign(new Event('keydown', { cancelable: true }), {
      key: 'Enter',
      code: 'Enter',
      repeat,
      ctrlKey: mod && !mac,
      metaKey: mod && mac,
      shiftKey: false,
      altKey: false,
      isComposing: false,
    })
    const target = new Target()
    target.option = chip && repeat
    if (submitted) {
      target.tagName = 'TEXTAREA'
      target.attrs = page.tagged('textarea')[0]!
      // React's input polyfill needs focusin before the first keydown, even when the prompt is already filled.
      await page.enter('描述', '')
      await page.fire('keydown', '描述', { ...event, preventDefault: () => event.preventDefault() })
    }
    Object.defineProperty(event, 'target', { value: target })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }
  expect(await enter(false, modified, prompt)).toBe(!chip)
  // Even after releasing Ctrl, Enter is still held over the new button.
  expect(await enter(true, false)).toBe(true)
  window.dispatchEvent(Object.assign(new Event('keyup'), { code: 'Enter' }))
  expect(await enter(false, false)).toBe(false)
  expect(submit).toHaveBeenCalledTimes(prompt ? 1 : 0)
  expect(run).toHaveBeenCalledTimes(!prompt && modified ? 1 : 0)
  page.show(null)
})

it.each([false, true])('a letter bound to run still repeats in a text field (editing: %s)', (editing) => {
  class Field {
    tagName = 'INPUT'
    matches = () => false
  }
  vi.stubGlobal('HTMLElement', Field)
  const run = vi.fn()
  const keys = {
    handlers: { run },
    keymap: [{ command: 'run', keys: ['G'], plugin: APP, label: '生成', when: 'canvas' }],
    context: { canvas: true, edit: editing, 'scope.run': true },
    editing,
  } as unknown as CanvasKeys
  const page = mount(
    createElement(() => {
      useCanvasKeys(keys, { current: null })
      return null
    }),
  )
  const field = new Field()
  for (const repeat of [false, true]) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), {
      key: 'g',
      code: 'KeyG',
      repeat,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      altKey: false,
    })
    Object.defineProperty(event, 'target', { value: field })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)
  }
  expect(run).not.toHaveBeenCalled()
  page.show(null)
})

it('Ctrl+E on a picture’s page exports the state looked at, as its button does', () => {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const asset = `${'a'.repeat(64)}.png`
  const step = { id: 's', on: true, kind: 'test.steps:cut', version: 1, settings: {} }
  const { on: _on, id: _id, ...call } = step
  const outputs = { s: { asset: `${'b'.repeat(64)}.png`, width: 4, height: 3, made: { input: asset, step: call } } }
  const doc = { results: [{ asset, width: 4, height: 3 }], current: 0, steps: [step], outputs }
  const page = { node: 'p', doc, at: { card: null } }
  const { handlers } = keyHandlers({ store, scene: { selected: new Set(['p']) }, page } as unknown as Parameters<typeof keyHandlers>[0])
  handlers.export({} as KeyboardEvent)
  expect(vi.mocked(openDelivery).mock.calls).toEqual([[store, 'export', { picks: [{ node: 'p', state: { step: null, asset } }] }]])
})

it('Shift+P goes to the project page', async () => {
  const store = new Store({ runs: [], preferences: {}, principal: { scopes: [] } } as unknown as Session, { state: 'idle' })
  store.set({ home: false })
  const { handlers } = keyHandlers({ store, scene: {} } as unknown as Parameters<typeof keyHandlers>[0])
  handlers.library({} as KeyboardEvent)
  await vi.waitFor(() => expect(store.state.home).toBe(true))
})

it('P writes in the one picture selected, keeping its letter, and Escape closes its card before it lets go of it', () => {
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, NOTHING_OFFERED, '灯塔')
  const n1 = { id: 'n1', type: IMAGE, position: { x: 0, y: 0 }, params: { name: '灯塔', recipe, results: [], current: 0, size: 320 } }
  const backend = { models: [], backends: [], runsOn: {} }
  const document = { nodes: { n1 }, edges: {} }
  const store = new Store({ runs: [], preferences: {}, document, backend } as unknown as Session, { state: 'idle' })
  const setSelection = vi.fn()
  const scene = { selected: new Set(['n1']), solo: 'n1' }
  const view = { tiers: { of: () => 'full' } }
  const targets = { store, scene, view, setSelection, setEdgeSelected: vi.fn() }
  const { handlers, deselect } = keyHandlers(targets as unknown as Parameters<typeof keyHandlers>[0])
  const preventDefault = vi.fn()
  handlers.prompt({ preventDefault } as unknown as KeyboardEvent)
  const pressed = { writes: store.state.writePrompt, kept: preventDefault.mock.calls.length }
  store.set({ writePrompt: null, openCard: 'n1' })
  deselect()
  const once = { open: store.state.openCard, letGo: setSelection.mock.calls.length }
  deselect()
  expect({ pressed, once, twice: setSelection.mock.calls.length }).toEqual({
    pressed: { writes: 'n1', kept: 1 },
    once: { open: null, letGo: 0 },
    twice: 1,
  })
})

it.each([
  ['too small for its controls opens 更多参数', 'compact', false],
  ['not made yet leaves its card, whose controls show already, as it is', 'full', true],
])('P on a picture whose workflow takes no words, %s', (_, tier, folded) => {
  const recipe = defaultRecipe({ model: 'm', tier: '', width: 512, height: 512, count: 1 }, NOTHING_OFFERED, '')
  const n1 = { id: 'n1', type: IMAGE, position: { x: 0, y: 0 }, params: { name: '', recipe, results: [], current: 0, size: 320 } }
  const backend = { models: [{ id: 'm', backend: 'b', takes: ['size'] }], backends: [{ id: 'b', ready: true }], runsOn: {} }
  const store = new Store({ runs: [], preferences: {}, document: { nodes: { n1 }, edges: {} }, backend } as unknown as Session, {
    state: 'idle',
  })
  store.set({ inspectorFolded: true })
  const targets = { store, scene: { selected: new Set(['n1']), solo: 'n1' }, view: { tiers: { of: () => tier } } }
  const { handlers } = keyHandlers(targets as unknown as Parameters<typeof keyHandlers>[0])
  handlers.prompt({ preventDefault: () => undefined } as unknown as KeyboardEvent)
  const { inspectorFolded, openCard, writePrompt } = store.state
  expect({ inspectorFolded, openCard, writePrompt }).toEqual({ inspectorFolded: folded, openCard: null, writePrompt: null })
})

it('I opens 更多参数, and closes it again', () => {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const { handlers } = keyHandlers({ store, scene: {} } as unknown as Parameters<typeof keyHandlers>[0])
  const folded = [1, 2].map(() => {
    handlers.inspector({} as KeyboardEvent)
    return store.state.inspectorFolded
  })
  expect(folded).toEqual([false, true])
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
    shown === null ? [] : [{ command: 'image.setCurrent', args: { id: 'n1', index: shown } }],
  )
})

it('a paste the shell makes for a menu’s 粘贴 lands where the menu was, and the next ⌘V where the pointer is', () => {
  const store = new Store({ runs: [], preferences: {}, principal: { scopes: ['view', 'edit'] } } as unknown as Session, { state: 'idle' })
  const bringIn = vi.fn()
  const { paste } = keyHandlers({
    store,
    scene: {},
    view: { camera: { x: 20, y: 10, z: 2 } },
    local: (e: PointerEvent) => ({ x: e.clientX, y: e.clientY }),
    center: () => ({ x: 0, y: 0 }),
    menuPaste: { current: { x: 40, y: 50 } },
    bring: { bringIn, busyElsewhere: () => false },
  } as unknown as Parameters<typeof keyHandlers>[0])
  vi.stubGlobal('HTMLElement', class {})
  function Keys() {
    useCanvasKeys({ paste } as CanvasKeys, { current: null })
    return null
  }
  const page = mount(createElement(Keys))
  const words = { files: [], getData: (type: string) => (type === 'text/plain' ? '雾中灯塔' : '') }
  const pasteWords = () => window.dispatchEvent(Object.assign(new Event('paste'), { clipboardData: words }))
  // The project bar overlaps the canvas but is a sibling of it, so only the window hears this move.
  window.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: 120, clientY: 30 }))
  pasteWords()
  pasteWords()
  window.dispatchEvent(Object.assign(new Event('pointerout'), { relatedTarget: null }))
  pasteWords()
  page.show(null)
  expect(bringIn.mock.calls.map(([, at]) => at)).toEqual([
    { x: 40, y: 50 },
    { x: 50, y: 10 },
    { x: 0, y: 0 },
  ])
})

/** What a paste of `data` brings in, by kind, and what it says, on a page whose person holds `scopes` on its project. */
function pasted(scopes: string[], data: { files: File[]; getData(type: string): string }) {
  const store = new Store({ runs: [], preferences: {}, principal: { scopes } } as unknown as Session, { state: 'idle' })
  const bringIn = vi.fn<(what: Incoming) => void>()
  vi.mocked(toast).mockClear()
  const { paste } = keyHandlers({
    store,
    scene: {},
    center: () => ({ x: 0, y: 0 }),
    menuPaste: { current: null },
    bring: { bringIn, busyElsewhere: () => false },
  } as unknown as Parameters<typeof keyHandlers>[0])
  paste({ clipboardData: data, preventDefault() {} } as unknown as ClipboardEvent)
  return { brought: bringIn.mock.calls.map(([what]) => what.kind), said: vi.mocked(toast).mock.calls.map(([text]) => text) }
}

it('a paste in a project shared to be looked at only brings nothing in and says to ask its owner', () => {
  const words = { files: [], getData: (type: string) => (type === 'text/plain' ? '雾中灯塔' : '') }
  expect(pasted(['view'], words)).toEqual({ brought: [], said: ['仅查看：向所有者申请编辑'] })
})

it('a project file pasted by a device that may only look does not come in, and says to ask the owner', () => {
  const file = { files: [new File([], '海边.picreation')], getData: () => '' }
  expect(pasted(['view'], file)).toEqual({ brought: [], said: ['仅查看：向所有者申请编辑'] })
})

it('a project file pasted in a project shared to be looked at only still comes in, as a project of its own', () => {
  const file = { files: [new File([], '海边.picreation')], getData: () => '' }
  expect(pasted(['view', 'own'], file)).toEqual({ brought: ['project'], said: [] })
})

it('V puts away the active tool on the picture page', () => {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const putAway = vi.fn()
  const { handlers } = keyHandlers({ store, scene: {}, page: { do: { putAway } } } as unknown as Parameters<typeof keyHandlers>[0])
  handlers.selectTool({} as KeyboardEvent)
  expect(putAway).toHaveBeenCalledOnce()
})

/**
 * What `key` does on the picture's page, with the focus on `target`, a button there `pressed` with the pointer or come to
 * by the keys, and a tool in hand that works at once, or not; or, `reviewing`, in 浏览结果 over it, with the target `within` one of its parts.
 */
function keyed(
  key: string,
  target: 'button' | 'slider' | 'field' | 'picture' | 'audio',
  { instant = true, pressed = true, reviewing = false, within = '' } = {},
) {
  const kinds = {
    button: ['BUTTON', 'button'],
    slider: ['INPUT', '[type="range"]'],
    field: ['INPUT', ''],
    picture: ['DIV', ''],
    audio: ['AUDIO', ''],
  }
  const [tagName, is] = kinds[target] as [string, string]
  class Focused {
    tagName = tagName
    isContentEditable = false
    matches = (selector: string) => is !== '' && selector.includes(is)
    closest = (selector: string) => (selector.includes(within) && within ? { matches: (s: string) => s === within } : null)
  }
  vi.stubGlobal('HTMLElement', Focused)
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const [putAway, chooseStepBy, pick] = [vi.fn(() => true), vi.fn(), vi.fn()]
  const page = { instant, hand: {}, do: { putAway } }
  const keys = {
    ...keyHandlers({ store, scene: {}, page, chooseStepBy, review: { pick } } as unknown as Parameters<typeof keyHandlers>[0]),
    keymap: APP_KEYBINDINGS.map((b) => ({ ...b, plugin: APP, label: b.command })),
    context: { canvas: true, [reviewing ? 'review' : 'edit']: true, 'scope.view': true, 'scope.edit': true },
    editing: !reviewing,
    reviewing,
  } as unknown as CanvasKeys
  const mounted = mount(
    createElement(() => {
      useCanvasKeys(keys, { current: null })
      return null
    }),
  )
  const [focused, other] = [new Focused(), new Focused()]
  window.dispatchEvent(Object.assign(new Event('pointerdown'), { composedPath: () => [{}, pressed ? focused : other, {}] }))
  const modifiers = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false }
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key, code: key, ...modifiers })
  Object.defineProperty(event, 'target', { value: focused })
  window.dispatchEvent(event)
  mounted.show(null)
  return {
    picked: pick.mock.calls.length > 0,
    ended: putAway.mock.calls.length > 0,
    chose: chooseStepBy.mock.calls.length > 0,
    kept: event.defaultPrevented,
  }
}

it.each([
  ['ends a tool that works at once, on the button pressed last too, which it does not press again', 'button', {}, true],
  ['stays with a button the keys went to, which it presses', 'button', { pressed: false }, false],
  ['ends it on a slider just moved', 'slider', {}, true],
  ['stays with a field being typed in', 'field', {}, false],
  ['stays with a button of a tool that has yet to run', 'button', { instant: false }, false],
] as const)('Enter %s', (_, target, how, ends) => {
  expect(keyed('Enter', target, how)).toEqual({ picked: false, ended: ends, chose: false, kept: ends })
})

it.each([
  ['picks the result shown, not the button of the canvas behind that still has the focus', '.canvas', true],
  ['presses a button of its own that has the focus', '.review', false],
  ['presses a button of the header that has the focus', '', false],
])('Enter in 浏览结果 %s', (_, within, picks) => {
  expect(keyed('Enter', 'button', { reviewing: true, within })).toMatchObject({ picked: picks, kept: picks })
})

it.each([
  ['button', false],
  ['field', false],
  ['picture', true],
  ['audio', false],
] as const)('Space on a %s is taken for a pan: %s', (target, pans) => {
  expect(keyed('Space', target, { pressed: false }).kept).toBe(pans)
})

it.each([
  ['picture', true],
  ['slider', false],
  ['audio', false],
] as const)('an arrow on the %s looks at the next step: %s', (target, chose) => {
  expect(keyed('ArrowRight', target).chose).toBe(chose)
})

it.each(['maskBrush', 'maskLasso', 'maskObject'] as const)(
  '%s keeps its letter out of the words of the tool it takes in hand',
  (command) => {
    const { handlers } = keyHandlers({ scene: {}, page: { do: { markWith: vi.fn() } } } as unknown as Parameters<typeof keyHandlers>[0])
    const letter = new Event('keydown', { cancelable: true }) as KeyboardEvent
    handlers[command](letter)
    expect(letter.defaultPrevented).toBe(true)
  },
)

it('the fit shortcut on the picture page fits the picture and keeps the rest of the canvas away', () => {
  const fitEdit = vi.fn()
  const fitAll = vi.fn()
  const { handlers } = keyHandlers({ scene: {}, page: {}, fitEdit, navigation: { fitAll } } as unknown as Parameters<typeof keyHandlers>[0])
  handlers.fitAll({} as KeyboardEvent)
  expect(fitEdit).toHaveBeenCalledOnce()
  expect(fitAll).not.toHaveBeenCalled()
})

it.each([false, true])('Escape cancels any gesture, puts away the tool and then leaves the picture (dragging %s)', (dragging) => {
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const exitEdit = vi.fn()
  const cancel = vi.fn()
  if (dragging) underWay(cancel)
  const putAway = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
  const keys = {
    ...keyHandlers({ store, scene: {}, page: { do: { putAway } } } as unknown as Parameters<typeof keyHandlers>[0]),
    keymap: [{ command: 'escape', plugin: APP, keys: ['Escape'], when: 'canvas', label: '退出或取消选择' }],
    context: { canvas: true, edit: true },
    editing: true,
    exitEdit,
  } as unknown as CanvasKeys
  function Keys() {
    useCanvasKeys(keys, { current: null })
    return null
  }
  const page = mount(createElement(Keys))
  const focus = vi.fn()
  vi.spyOn(document, 'querySelector').mockReturnValue({ focus } as unknown as Element)
  const modifiers = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false }
  const escape = () => window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape', code: 'Escape', ...modifiers }))
  if (dragging) escape()
  expect(cancel).toHaveBeenCalledTimes(dragging ? 1 : 0)
  expect(putAway).not.toHaveBeenCalled()
  expect(focus).not.toHaveBeenCalled()
  escape()
  expect(putAway).toHaveBeenCalledOnce()
  // The button of the tool keeps no ring, as if it were still in hand.
  expect(focus).toHaveBeenCalledOnce()
  expect(exitEdit).not.toHaveBeenCalled()
  escape()
  expect(exitEdit).toHaveBeenCalledOnce()
  page.show(null)
})

it('Escape in a field with words in it on a picture’s page only leaves the field, and in an empty one goes on', () => {
  const [dropTool, blur] = [vi.fn(() => true), vi.fn()]
  const keys = {
    keymap: [{ command: 'escape', plugin: APP, keys: ['Escape'], when: 'canvas', label: '退出或取消选择' }],
    context: { canvas: true, edit: true },
    editing: true,
    dropTool,
  } as unknown as CanvasKeys
  function Keys() {
    useCanvasKeys(keys, { current: null })
    return null
  }
  const page = mount(createElement(Keys))
  const modifiers = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false }
  const seen = ['金色', ''].map((value) => {
    const key = Object.assign(new Event('keydown'), { key: 'Escape', code: 'Escape', ...modifiers })
    Object.defineProperty(key, 'target', { value: { value, selectionStart: value.length, blur } })
    window.dispatchEvent(key)
    return [blur.mock.calls.length, dropTool.mock.calls.length]
  })
  expect(seen).toEqual([
    [1, 0],
    [1, 1],
  ])
  page.show(null)
})

it('Ctrl+, opens 设置 at the section it showed last, as its entry in the sidebar does', () => {
  // What a key's target is typing in is asked of the page's elements, which the fake window has none of.
  vi.stubGlobal('HTMLElement', class {})
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  store.set({ lastSection: { settings: 'network' } })
  const keys = {
    ...keyHandlers({ store, scene: {} } as unknown as Parameters<typeof keyHandlers>[0]),
    keymap: APP_KEYBINDINGS.filter((b) => b.command === 'settings').map((b) => ({ ...b, plugin: APP, label: '设置' })),
    context: { canvas: true, selection: true },
  } as unknown as CanvasKeys
  function Keys() {
    useCanvasKeys(keys, { current: null })
    return null
  }
  const page = mount(createElement(Keys))
  const mod = navigator.platform.startsWith('Mac') ? { metaKey: true } : { ctrlKey: true }
  const modifiers = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...mod }
  window.dispatchEvent(Object.assign(new Event('keydown'), { key: ',', code: 'Comma', ...modifiers }))
  expect(store.state.place).toEqual({ place: 'settings', section: 'network' })
  page.show(null)
})

it('Ctrl+, opens 设置 while 浏览结果 holds the canvas keys', () => {
  vi.stubGlobal('HTMLElement', class {})
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const keys = {
    ...keyHandlers({ store, scene: {} } as unknown as Parameters<typeof keyHandlers>[0]),
    keymap: APP_KEYBINDINGS.filter((b) => b.command === 'settings').map((b) => ({ ...b, plugin: APP, label: '设置' })),
    context: { canvas: true, review: true, 'scope.view': true },
    comparing: true,
  } as unknown as CanvasKeys
  function Keys() {
    useCanvasKeys(keys, { current: null })
    return null
  }
  const page = mount(createElement(Keys))
  const mod = navigator.platform.startsWith('Mac') ? { metaKey: true } : { ctrlKey: true }
  const modifiers = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...mod }
  window.dispatchEvent(Object.assign(new Event('keydown'), { key: ',', code: 'Comma', ...modifiers }))
  expect(store.state.place).toEqual({ place: 'settings' })
  page.show(null)
})

it('Ctrl+, stays with a modal that owns the keyboard', () => {
  vi.stubGlobal('HTMLElement', class {})
  const store = new Store({ runs: [], preferences: {} } as unknown as Session, { state: 'idle' })
  const keys = {
    ...keyHandlers({ store, scene: {} } as unknown as Parameters<typeof keyHandlers>[0]),
    keymap: APP_KEYBINDINGS.filter((b) => b.command === 'settings').map((b) => ({ ...b, plugin: APP, label: '设置' })),
    context: { canvas: true, 'scope.view': true },
  } as unknown as CanvasKeys
  function Keys() {
    useCanvasKeys(keys, { current: null })
    return null
  }
  const page = mount(createElement(Keys))
  const release = holdModal('permission')
  const mod = navigator.platform.startsWith('Mac') ? { metaKey: true } : { ctrlKey: true }
  const modifiers = { metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, isComposing: false, ...mod }
  window.dispatchEvent(Object.assign(new Event('keydown'), { key: ',', code: 'Comma', ...modifiers }))
  expect(store.state.place).toEqual({ place: 'canvas' })
  release()
  page.show(null)
})
