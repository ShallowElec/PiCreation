import { builtinCommands, CommandBus, type ProjectDocument } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { appCommands } from './commands'
import { activeEpisode, emptyFilm, filmSchema } from './shared/film'
import { defaultRecipe, IMAGE, projectCost, readImage, shownResult, type ImageParams, type Recipe } from './shared/image'
import type { Step } from './shared/steps'

const asset = (n: number) => `${String(n).repeat(64)}.png`
const yuan = (amount: number) => ({ amount, currency: 'CNY' })

/** A picture with one inpaint step whose last run made three variants, the first shown, for ¥0.3 in all. */
function edited(): CommandBus {
  const step: Step = { id: 's', on: true, kind: 'picreation.steps-basic:inpaint', version: 1, settings: { count: 3 } }
  const variants = [1, 2, 3].map((n) => ({ asset: asset(n), width: 64, height: 64, seed: 10 + n, cost: yuan(0.1) }))
  const [first] = variants
  const output = {
    asset: first!.asset,
    width: 64,
    height: 64,
    made: { input: asset(0), step: { kind: step.kind, version: step.version, settings: step.settings }, seed: 11, cost: yuan(0.3) },
    variants,
  }
  const params: ImageParams = {
    name: '图',
    recipe: null,
    results: [{ asset: asset(0), width: 64, height: 64 }],
    current: 0,
    size: 256,
    steps: [step],
    outputs: { s: output },
  }
  const document: ProjectDocument = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  return new CommandBus([...builtinCommands, ...appCommands(() => undefined)], {
    newId: () => 'x',
    document,
    onListenerError: (error) => {
      throw error
    },
  })
}

const choose = (bus: CommandBus, variant: number, step = 's') =>
  bus.execute({ command: 'image.chooseVariant', args: { id: 'p', step, variant }, actor: 'user' })
const output = (bus: CommandBus) => readImage(bus.document.nodes['p'])!.outputs['s']!

describe('image.chooseVariant', () => {
  it('choosing a variant shows it and undo shows the one before', () => {
    const bus = edited()
    expect(choose(bus, 1)).toMatchObject({ ok: true })
    expect(shownResult(readImage(bus.document.nodes['p'])!)?.asset).toBe(asset(2))
    expect(output(bus).made.seed).toBe(12)
    bus.undo({ actor: 'user' })
    expect(shownResult(readImage(bus.document.nodes['p'])!)?.asset).toBe(asset(1))
    expect(output(bus).made.seed).toBe(11)
  })

  it('a step’s variants all still count toward the project’s cost once another is chosen', () => {
    const bus = edited()
    choose(bus, 2)
    expect(projectCost(bus.document)).toEqual([yuan(0.3)])
    expect(output(bus).variants).toHaveLength(3)
  })

  it.each([
    ['a variant past the last', 3, 's'],
    ['a step with no output', 0, 'gone'],
  ])('refuses %s and leaves the picture as it was', (_, variant, step) => {
    const bus = edited()
    const before = bus.document
    expect(choose(bus, variant, step)).toMatchObject({ ok: false })
    expect(bus.document).toBe(before)
  })
})

describe('image.setRecipes', () => {
  const picture = (id: string, count: number) => ({
    id,
    type: IMAGE,
    position: { x: 0, y: 0 },
    params: {
      name: id,
      recipe: defaultRecipe({ model: 'm', tier: 'high', width: 512, height: 512, count }, none, '灯塔'),
      results: [],
      current: 0,
      size: 256,
    },
  })
  const none = { models: [], backends: [], runsOn: {} } as unknown as Parameters<typeof defaultRecipe>[1]
  const counts = (bus: CommandBus) => ['a', 'b'].map((id) => readImage(bus.document.nodes[id])?.recipe?.count)

  it('sets the fields of every picture listed, keeping their others, and one undo puts all of them back', () => {
    const document = { nodes: { a: picture('a', 1), b: picture('b', 3) }, edges: {} } as unknown as ProjectDocument
    const bus = new CommandBus([...builtinCommands, ...appCommands(() => undefined)], {
      newId: () => 'x',
      document,
      onListenerError: (error) => {
        throw error
      },
    })
    const items = [
      { id: 'a', recipe: { count: 2, tier: 'low' } },
      { id: 'b', recipe: { count: 2 } },
    ]
    expect(bus.execute({ command: 'image.setRecipes', args: { items }, actor: 'user' })).toMatchObject({ ok: true })
    const a = readImage(bus.document.nodes['a'])?.recipe
    const set = { counts: counts(bus), tier: a?.tier, prompt: a?.prompt }
    bus.undo({ actor: 'user' })
    expect([set, counts(bus)]).toEqual([{ counts: [2, 2], tier: 'low', prompt: '灯塔' }, [1, 3]])
  })
})

describe('image.setRecipe', () => {
  const none = { models: [], backends: [], runsOn: {} } as unknown as Parameters<typeof defaultRecipe>[1]
  /** The file the workflow `flow` was dropped as, which the card's recipe carries. */
  const source = { model: 'flow', plugin: 'acme.flow', asset: `${'f'.repeat(64)}.json` }

  /** A bus whose one card `p` is on the dropped workflow `flow`, carrying its file. */
  function dropped(): CommandBus {
    const recipe = { ...defaultRecipe({ model: 'flow', tier: 'high', width: 512, height: 512, count: 1 }, none, '灯塔'), source }
    const params: ImageParams = { name: '图', recipe, results: [], current: 0, size: 256, steps: [], outputs: {} }
    const document: ProjectDocument = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
    return new CommandBus([...builtinCommands, ...appCommands(() => undefined)], {
      newId: () => 'x',
      document,
      onListenerError: (error) => {
        throw error
      },
    })
  }
  const set = (bus: CommandBus, recipe: Record<string, unknown>) =>
    bus.execute({ command: 'image.setRecipe', args: { id: 'p', recipe }, actor: 'user' })
  const recipeOf = (bus: CommandBus) => readImage(bus.document.nodes['p'])?.recipe

  it('changing a card’s model away from its workflow drops the source, and one undo brings both back', () => {
    const bus = dropped()
    expect(set(bus, { model: 'm' })).toMatchObject({ ok: true })
    const changed = recipeOf(bus)
    bus.undo({ actor: 'user' })
    const undone = recipeOf(bus)
    expect({ changed: [changed?.model, changed?.source], undone: [undone?.model, undone?.source] }).toEqual({
      changed: ['m', undefined],
      undone: ['flow', source],
    })
  })

  it('changing a card’s prompt keeps its workflow source', () => {
    const bus = dropped()
    set(bus, { prompt: '夜景' })
    expect(recipeOf(bus)?.source).toEqual(source)
  })

  it('empty sets of plugins’ values leave the recipe holding none, as a recipe made before any were set', () => {
    const bus = dropped()
    set(bus, { plugins: { 'acme.flow': { steps: 8 } }, modelFields: { 'acme.flow': { steps: { model: 'flow', title: '步数' } } } })
    set(bus, { plugins: {}, modelFields: {} })
    expect(Object.keys(recipeOf(bus) ?? {}).filter((key) => key === 'plugins' || key === 'modelFields')).toEqual([])
  })
})

describe('image.setCurrent', () => {
  it('shows another result as one undo step named 设为当前, and undo shows the one before', () => {
    const results = [0, 1].map((n) => ({ asset: asset(n), width: 64, height: 64 }))
    const params: ImageParams = { name: '图', recipe: null, results, current: 0, size: 256, steps: [], outputs: {} }
    const document: ProjectDocument = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
    const bus = new CommandBus([...builtinCommands, ...appCommands(() => undefined)], {
      newId: () => 'x',
      document,
      onListenerError: (error) => {
        throw error
      },
    })
    const current = () => readImage(bus.document.nodes['p'])?.current
    bus.execute({ command: 'image.setCurrent', args: { id: 'p', index: 1 }, actor: 'user' })
    const set = { current: current(), label: bus.undoLabel }
    bus.undo({ actor: 'user' })
    expect([set, current()]).toEqual([{ current: 1, label: '设为当前' }, 0])
  })
})

describe('image.removeResults', () => {
  /** A picture with results 0–3, result `current` shown, results 1 and 3 liked; made from a recipe unless `imported`. */
  function pictureWith(current: number, imported = false): CommandBus {
    const results = [0, 1, 2, 3].map((n) => ({ asset: asset(n), width: 64, height: 64, ...(n % 2 ? { liked: true } : {}) }))
    const none = { models: [], backends: [], runsOn: {} } as unknown as Parameters<typeof defaultRecipe>[1]
    const recipe = imported ? null : defaultRecipe({ model: 'm', tier: '', width: 64, height: 64, count: 1 }, none, '灯塔')
    const params: ImageParams = { name: '图', recipe, results, current, size: 256, steps: [], outputs: {} }
    const document: ProjectDocument = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
    return new CommandBus([...builtinCommands, ...appCommands(() => undefined)], {
      newId: () => 'x',
      document,
      onListenerError: (error) => {
        throw error
      },
    })
  }
  /** Removes the results made as `files`, by their files. */
  const remove = (bus: CommandBus, files: number[]) =>
    bus.execute({ command: 'image.removeResults', args: { id: 'p', assets: files.map(asset) }, actor: 'user' })
  /** The assets of the picture's results, and the one it shows. */
  const state = (bus: CommandBus) => {
    const p = readImage(bus.document.nodes['p'])!
    return { results: p.results.map((r) => r.asset), shown: p.results[p.current]?.asset }
  }

  it.each([
    ['a result not shown keeps the one shown', 2, [0], [1, 2, 3], 2],
    ['a result named twice removes it once and keeps the one shown', 3, [0, 0], [1, 2, 3], 3],
    ['the result shown makes the newest one left shown', 1, [1], [0, 2, 3], 3],
    ['the newest result, shown, makes the one before it shown', 3, [3], [0, 1, 2], 2],
  ])('removing %s, and one undo brings it back as it was', (_, current, files, left, shown) => {
    const bus = pictureWith(current)
    const before = state(bus)
    expect(remove(bus, files)).toMatchObject({ ok: true })
    const removed = { ...state(bus), label: bus.undoLabel }
    bus.undo({ actor: 'user' })
    expect([removed, state(bus)]).toEqual([{ results: left.map(asset), shown: asset(shown), label: '删除结果' }, before])
  })

  it('removing the results not liked keeps the liked ones with their marks', () => {
    const bus = pictureWith(0)
    remove(bus, [0, 2])
    const p = readImage(bus.document.nodes['p'])!
    expect(p.results.map((r) => [r.asset, r.liked])).toEqual([
      [asset(1), true],
      [asset(3), true],
    ])
  })

  it('removing every result of a picture made from a recipe leaves it with none, to make again', () => {
    const bus = pictureWith(0)
    expect(remove(bus, [0, 1, 2, 3])).toMatchObject({ ok: true })
    expect(state(bus)).toEqual({ results: [], shown: undefined })
  })

  it.each([
    ['a file the picture does not list', false, [4]],
    ['the last result of an imported picture', true, [0, 1, 2, 3]],
  ])('refuses to remove %s and leaves the picture as it was', (_, imported, files) => {
    const bus = pictureWith(0, imported)
    const before = bus.document
    expect(remove(bus, files)).toMatchObject({ ok: false })
    expect(bus.document).toBe(before)
  })

  it('a removal sent again, as from a copy that does not show the first yet, is refused and takes no other result', () => {
    const bus = pictureWith(0)
    remove(bus, [1])
    const once = bus.document
    expect(remove(bus, [1])).toMatchObject({ ok: false })
    expect(bus.document).toBe(once)
  })
})

describe('image.setSteps', () => {
  const mask: Step = { id: 'm', on: true, kind: 'acme.steps:inpaint', version: 1, settings: { mask: null, strength: 1 } }
  const other: Step = { id: 'o', on: true, kind: 'acme.steps:adjust', version: 1, settings: {} }
  const fieldType = (kind: string, key: string) => (kind === 'acme.steps:inpaint' && key === 'mask' ? 'mask' : 'number')

  it.each<[string, Step[], Step[]]>([
    ['添加步骤', [mask], [mask, other]],
    ['删除步骤', [mask, other], [other]],
    ['移动步骤', [mask, other], [other, mask]],
    ['停用步骤', [mask], [{ ...mask, on: false }]],
    ['修改遮罩', [mask], [{ ...mask, settings: { ...mask.settings, mask: asset(1) } }]],
    ['修改步骤设置', [mask], [{ ...mask, settings: { ...mask.settings, strength: 0.5 } }]],
  ])('names the undo step %s for what replacing the steps did', (label, before, after) => {
    const results = [{ asset: asset(0), width: 64, height: 64 }]
    const params: ImageParams = { name: '图', recipe: null, results, current: 0, size: 256, steps: before, outputs: {} }
    const document: ProjectDocument = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
    const bus = new CommandBus([...builtinCommands, ...appCommands(fieldType)], {
      newId: () => 'x',
      document,
      onListenerError: (error) => {
        throw error
      },
    })
    expect(bus.execute({ command: 'image.setSteps', args: { id: 'p', steps: after }, actor: 'user' })).toMatchObject({ ok: true })
    expect(bus.undoLabel).toBe(label)
  })
})

describe('canvas.arrange', () => {
  it('moves pictures and grows their frame as one step, which one undo takes back whole', () => {
    const document: ProjectDocument = {
      nodes: {
        a: { id: 'a', type: 'acme.note', position: { x: 40, y: 40 }, params: {} },
        f: { id: 'f', type: 'frame', position: { x: 0, y: 0 }, params: { name: '组', w: 360, h: 300, collapsed: false } },
      },
      edges: {},
    }
    const bus = new CommandBus([...builtinCommands, ...appCommands(() => undefined)], {
      newId: () => 'x',
      document,
      onListenerError: (error) => {
        throw error
      },
    })
    const args = { moves: [{ id: 'a', position: { x: 66, y: 572 } }], frames: [{ id: 'f', w: 360, h: 820 }] }
    const shown = () => ({ a: bus.document.nodes['a']!.position, f: bus.document.nodes['f']!.params['h'] })
    expect(bus.execute({ command: 'canvas.arrange', args, actor: 'user' })).toMatchObject({ ok: true })
    const arranged = shown()
    bus.undo({ actor: 'user' })
    expect([arranged, shown()]).toEqual([
      { a: { x: 66, y: 572 }, f: 820 },
      { a: { x: 40, y: 40 }, f: 300 },
    ])
  })
})

describe('series editing', () => {
  const first = { title: '海边', script: '潮声', shots: [] }
  it('switches scripts and independent edits together while keeping the shared library and undoing as one step', () => {
    const bus = edited()
    const film = emptyFilm()
    film.materials.push({
      id: 'pier',
      source: { asset: asset(1), kind: 'image', name: '码头' },
      tags: [],
      origin: '',
      collection: '',
      created: 1,
    })
    activeEpisode(film).cuts[0]!.name = '对白提前'
    expect(bus.execute({ command: 'film.save', args: { film, story: first }, actor: 'user' }).ok).toBe(true)
    const before = bus.document
    const read = () => filmSchema.parse(bus.document.nodes['film']?.params)
    const open = (id: string, name?: string) => bus.execute({ command: 'film.switch', args: { id, name }, actor: 'user' })
    expect(open('two', '夜航').ok).toBe(true)
    expect(bus.document.nodes['story']?.params).toEqual({ title: '', script: '', shots: [] })
    expect(activeEpisode(read()).cuts[0]?.name).toBe('剪辑 1')
    expect(read().materials).toEqual(film.materials)
    bus.undo({ actor: 'user' })
    expect(bus.document).toEqual(before)
    bus.redo({ actor: 'user' })
    expect(bus.execute({ command: 'story.save', args: { ...first, script: '汽笛' }, actor: 'user' }).ok).toBe(true)
    expect(open(film.activeEpisode).ok).toBe(true)
    expect(bus.document.nodes['story']?.params).toEqual(first)
    expect(activeEpisode(read()).cuts[0]?.name).toBe('对白提前')
    expect(open('two').ok).toBe(true)
    expect(bus.document.nodes['story']?.params['script']).toBe('汽笛')
  })

  it('refuses to replace a newer edit or write a project after its episode changed', () => {
    const bus = edited()
    const save = (film: unknown) => bus.execute({ command: 'film.save', args: { film }, baseRev: 0, actor: 'user' })
    expect(save(emptyFilm()).ok).toBe(true)
    const next = emptyFilm()
    activeEpisode(next).name = '另一集'
    expect(save(next)).toMatchObject({ ok: false, code: 'stale' })
    expect(bus.execute({ command: 'film.switch', args: { id: 'two', name: '夜航' }, actor: 'user' }).ok).toBe(true)
    expect(save(next).ok).toBe(false)
    expect(bus.document.nodes['film']?.params['activeEpisode']).toBe('two')
  })
})

describe('a layout line', () => {
  const line = (id: string, from: string, to: string, port = 'control') => ({
    id,
    from: { node: from, port: 'image' },
    to: { node: to, port },
  })
  type Layout = Recipe['control']['from']

  /** Pictures `a`, `b`, `p` and `q`, the last two taking their layouts for what `p` and `q` say, with `edges` among them. */
  function lined(edges: ReturnType<typeof line>[], p?: Layout, q?: Layout): CommandBus {
    const base = defaultRecipe(
      { model: 'm', tier: '', width: 64, height: 64, count: 1 },
      { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
      '海',
    )
    const node = (id: string, from?: Layout) => {
      const recipe: Recipe = { ...base, control: { ...base.control, ...(from && { from }) } }
      return [id, { id, type: IMAGE, position: { x: 0, y: 0 }, params: { name: id, recipe, results: [], current: 0, size: 256 } }]
    }
    return new CommandBus([...builtinCommands, ...appCommands(() => undefined)], {
      newId: () => 'new',
      document: {
        nodes: Object.fromEntries([node('a'), node('b'), node('p', p), node('q', q)]),
        edges: Object.fromEntries(edges.map((e) => [e.id, e])),
      },
      onListenerError: (error) => {
        throw error
      },
    })
  }
  const layoutOf = (bus: CommandBus, id: string) => readImage(bus.document.nodes[id])?.recipe?.control.from

  it.each<[string, CommandBus, string, object, string, Layout]>([
    ['a new one is taken for a photo', lined([]), 'edge.connectLayout', { from: 'a', to: 'p' }, 'p', 'picture'],
    [
      'one in the place of another is taken for what that was',
      lined([line('e', 'a', 'p')]),
      'edge.connectLayout',
      { from: 'b', to: 'p', replace: 'e' },
      'p',
      undefined,
    ],
    [
      'one that had another role is taken for a photo',
      lined([line('e', 'a', 'p', 'reference')]),
      'edge.rewire',
      { id: 'e', to: { node: 'p', port: 'control' } },
      'p',
      'picture',
    ],
    [
      'one moved to another picture is taken there for what it was',
      lined([line('e', 'a', 'p')], undefined, 'picture'),
      'edge.rewire',
      { id: 'e', to: { node: 'q', port: 'control' } },
      'q',
      undefined,
    ],
    [
      'one pasted along with the picture it comes from is taken for a photo',
      lined([]),
      'canvas.paste',
      {
        nodes: [{ key: 'k', type: IMAGE, position: { x: 0, y: 0 }, params: readImage(lined([]).document.nodes['a']) }],
        edges: [{ from: 'k', to: 'p', port: 'control', fromPort: 'image' }],
      },
      'p',
      'picture',
    ],
  ])('%s, and one undo takes both back', (_, bus, command, args, to, expected) => {
    const before = bus.document
    expect(bus.execute({ command, args, actor: 'user' })).toMatchObject({ ok: true })
    expect(Object.values(bus.document.edges).map((e) => e.to)).toEqual([{ node: to, port: 'control' }])
    expect(layoutOf(bus, to)).toBe(expected)
    bus.undo({ actor: 'user' })
    expect(bus.document).toEqual(before)
  })
})

describe('story.save', () => {
  const draft = { title: '潮汐', script: '早上。\n\n  晚上。  ', shots: [] }

  it('keeps the exact script in the project and undoes edits independently of pictures', () => {
    const bus = edited()
    const original = bus.document
    const save = (script: string) => bus.execute({ command: 'story.save', actor: 'user', args: { ...draft, script } })
    expect(save(draft.script).ok).toBe(true)
    expect(bus.document.nodes['story']?.params).toEqual(draft)
    expect(save('下一场').ok).toBe(true)
    bus.undo({ actor: 'user' })
    expect(bus.document.nodes['story']?.params).toEqual(draft)
    bus.undo({ actor: 'user' })
    expect(bus.document).toEqual(original)
  })

  it('rejects a competing first draft without creating a second story', () => {
    const bus = edited()
    expect(bus.execute({ command: 'story.save', args: draft, actor: 'user', baseRev: 0 }).ok).toBe(true)
    expect(bus.execute({ command: 'story.save', args: { ...draft, script: '另一个窗口' }, actor: 'user', baseRev: 0 })).toMatchObject({
      ok: false,
      code: 'stale',
    })
    expect(bus.document.nodes['story']?.params).toEqual(draft)
  })

  it('rejects ambiguous shot identities but allows blank descriptions and labels', () => {
    const bus = edited()
    const shot = {
      id: 'wave',
      number: '',
      action: '',
      scene: '',
      people: '',
      source: '',
      sound: '潮声',
      duration: '',
      references: '',
      imageIds: [],
    }
    const save = (shots: (typeof shot)[]) => bus.execute({ command: 'story.save', args: { ...draft, shots }, actor: 'user' })
    expect(save([shot, shot])).toMatchObject({ ok: false, code: 'invalid_args' })
    expect(save([shot, { ...shot, id: 'lamp', sound: '' }]).ok).toBe(true)
  })
})
