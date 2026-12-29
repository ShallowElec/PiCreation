import { builtinCommands, CommandBus, type ProjectDocument } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { appCommands, type StepKindOf } from './commands'
import { filmId, type FilmEdit } from './shared/film'
import { defaultRecipe, IMAGE, projectCost, readImage, shownResult, stepChain, type ImageParams, type Recipe } from './shared/image'
import { resultsOf, stepsToRun, withResults, type Step, type StepResult } from './shared/steps'
import { TEXT } from './shared/text'
import { emptyCut } from './shared/timeline'

const asset = (n: number) => `${String(n).repeat(64)}.png`
const yuan = (amount: number) => ({ amount, currency: 'CNY' })

/**
 * A picture with one step that ran twice on it, first with the words 猫, making 1 and 2 for ¥0.2, then with 狗, making 3
 * for ¥0.1, which it shows; and once on another picture, making 4.
 */
function edited(): CommandBus {
  const call = (words: string) => ({ kind: 'picreation.steps-basic:inpaint', version: 1, settings: { prompt: words } })
  const result = (n: number, words: string, at: number, cost: number, input = 0): StepResult => ({
    asset: asset(n),
    width: 64,
    height: 64,
    made: { input: asset(input), step: call(words), seed: 10 + n, cost: yuan(cost), at },
  })
  const cat = [result(1, '猫', 2, 0.2), result(2, '猫', 2, 0.2)] as const
  const output = withResults(withResults(withResults(undefined, [result(4, '猫', 1, 0.4, 9)]), cat), [result(3, '狗', 3, 0.1)])
  const params: ImageParams = {
    name: '图',
    recipe: null,
    results: [{ asset: asset(0), width: 64, height: 64 }],
    current: 0,
    size: 256,
    steps: [{ id: 's', on: true, ...call('狗') }],
    outputs: { s: output },
  }
  const document: ProjectDocument = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  return new CommandBus([...builtinCommands, ...appCommands(() => null)], {
    newId: () => 'x',
    document,
    onListenerError: (error) => {
      throw error
    },
  })
}

const choose = (bus: CommandBus, n: number, step = 's') =>
  bus.execute({ command: 'image.chooseVariant', args: { id: 'p', step, asset: asset(n) }, actor: 'user' })

describe('image.chooseVariant', () => {
  it('shows an earlier run’s result with the settings that made it, and one undo puts both back', () => {
    const bus = edited()
    const now = () => {
      const p = readImage(bus.document.nodes['p'])!
      return [shownResult(p)?.asset, p.steps[0]?.settings['prompt'], stepsToRun(stepChain(p)).length]
    }
    expect(choose(bus, 2)).toMatchObject({ ok: true })
    expect(now()).toEqual([asset(2), '猫', 0])
    bus.undo({ actor: 'user' })
    expect(now()).toEqual([asset(3), '狗', 0])
  })

  /** Stores what a run made, as the session does. */
  const runs = (bus: CommandBus, ...made: [StepResult]) => {
    const outputs = { s: withResults(readImage(bus.document.nodes['p'])!.outputs['s'], made) }
    bus.execute({ command: 'node.setParams', args: { id: 'p', params: { outputs } }, actor: 'system' })
  }

  it('undone once the step ran again, shows the result it had with its own settings, not the new file under them', () => {
    const bus = edited()
    choose(bus, 2)
    const [cat] = resultsOf(readImage(bus.document.nodes['p'])!.outputs['s']).filter((r) => r.asset === asset(2))
    runs(bus, { ...cat!, asset: asset(5), made: { ...cat!.made, at: 9 } })
    bus.undo({ actor: 'user' })
    const [link] = stepChain(readImage(bus.document.nodes['p'])!)
    expect([link?.used?.asset, link?.used?.made.step.settings, link?.fresh]).toEqual([asset(3), { prompt: '狗' }, true])
  })

  it('tells two runs that made the same file apart by when each did', () => {
    const bus = edited()
    const [dog] = resultsOf(readImage(bus.document.nodes['p'])!.outputs['s'])
    // A step turned down to nothing twice makes the file it was given both times.
    runs(bus, { ...dog!, made: { ...dog!.made, step: { ...dog!.made.step, settings: { prompt: '鸟' } }, at: 9 } })
    const words = (at: number) => {
      bus.execute({ command: 'image.chooseVariant', args: { id: 'p', step: 's', asset: asset(3), at }, actor: 'user' })
      const [link] = stepChain(readImage(bus.document.nodes['p'])!)
      return [link?.step.settings['prompt'], link?.used?.made.at]
    }
    expect([words(9), words(3)]).toEqual([
      ['鸟', 9],
      ['狗', 3],
    ])
  })

  it('leaves every run of a step counting once toward the project’s cost, whichever result is chosen', () => {
    const bus = edited()
    const cost = () => projectCost(bus.document).map((c) => c.amount.toFixed(2))
    expect(cost()).toEqual(['0.70'])
    choose(bus, 2)
    expect(cost()).toEqual(['0.70'])
  })

  it.each([
    ['a result it does not have', 7, 's'],
    ['one it made from another picture than it reads now', 4, 's'],
    ['a step that is not there', 1, 'gone'],
  ])('refuses %s and leaves the picture as it was', (_, n, step) => {
    const bus = edited()
    const before = bus.document
    expect(choose(bus, n, step)).toMatchObject({ ok: false })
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

  it('sets the fields of every picture listed, and its name where given, keeping their others, and one undo puts all of them back', () => {
    const document = { nodes: { a: picture('a', 1), b: picture('b', 3) }, edges: {} } as unknown as ProjectDocument
    const bus = new CommandBus([...builtinCommands, ...appCommands(() => null)], {
      newId: () => 'x',
      document,
      onListenerError: (error) => {
        throw error
      },
    })
    const items = [
      { id: 'a', recipe: { count: 2, tier: 'low' }, name: '低' },
      { id: 'b', recipe: { count: 2 } },
    ]
    expect(bus.execute({ command: 'image.setRecipes', args: { items }, actor: 'user' })).toMatchObject({ ok: true })
    const names = () => ['a', 'b'].map((id) => readImage(bus.document.nodes[id])?.name)
    const a = readImage(bus.document.nodes['a'])?.recipe
    const set = { counts: counts(bus), tier: a?.tier, prompt: a?.prompt, names: names() }
    bus.undo({ actor: 'user' })
    expect([set, counts(bus), names()]).toEqual([{ counts: [2, 2], tier: 'low', prompt: '灯塔', names: ['低', 'b'] }, [1, 3], ['a', 'b']])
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
    return new CommandBus([...builtinCommands, ...appCommands(() => null)], {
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

  it.each([{ model: 'sound' }, { output: 'video' }])('drops the speech binding only when changing the task with %j', (patch) => {
    const bus = dropped()
    const speech = { backend: 'desk', plugin: 'reader' }
    set(bus, { model: 'kokoro', output: 'audio', speech })
    set(bus, { prompt: '旁白' })
    expect(recipeOf(bus)?.speech).toEqual(speech)
    set(bus, patch)
    expect(recipeOf(bus)?.speech).toBeUndefined()
    bus.undo({ actor: 'user' })
    expect(recipeOf(bus)).toMatchObject({ output: 'audio', model: 'kokoro', speech, prompt: '旁白' })
  })

  it('changing a card’s prompt keeps its workflow source', () => {
    const bus = dropped()
    set(bus, { prompt: '夜景' })
    expect(recipeOf(bus)?.source).toEqual(source)
  })

  it('takes a cleared design back to the original plain recipe without disturbing unrelated settings', () => {
    const bus = dropped()
    const before = recipeOf(bus)
    set(bus, { creation: { transparent: true } })
    set(bus, { creation: {} })
    expect(recipeOf(bus)).toEqual(before)
    bus.undo({ actor: 'user' })
    expect(recipeOf(bus)?.creation).toEqual({ transparent: true })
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
    const bus = new CommandBus([...builtinCommands, ...appCommands(() => null)], {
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

describe('image.replace', () => {
  const replace = (bus: CommandBus, n: number) =>
    bus.execute({ command: 'image.replace', args: { id: 'p', asset: asset(n), width: 32, height: 16 }, actor: 'user' })
  const held = (bus: CommandBus) => {
    const p = readImage(bus.document.nodes['p'])!
    return { results: p.results.map((r) => r.asset), shown: p.results[p.current]?.asset, steps: p.steps.length }
  }

  it('puts a new file in an imported picture’s place, keeps the old one and its steps, and undoes as 替换图片', () => {
    const bus = edited()
    replace(bus, 5)
    const label = bus.undoLabel
    const now = held(bus)
    bus.undo({ actor: 'user' })
    expect([now, label, held(bus)]).toEqual([
      { results: [asset(0), asset(5)], shown: asset(5), steps: 1 },
      '替换图片',
      { results: [asset(0)], shown: asset(0), steps: 1 },
    ])
  })

  it('goes back to a file the picture already has rather than list it twice', () => {
    const bus = edited()
    replace(bus, 5)
    replace(bus, 0)
    expect(held(bus)).toEqual({ results: [asset(0), asset(5)], shown: asset(0), steps: 1 })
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
    return new CommandBus([...builtinCommands, ...appCommands(() => null)], {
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

  it('removes just the chosen design when two runs share a composite, never the other on a stale delete', () => {
    const bus = pictureWith(1)
    const p = readImage(bus.document.nodes['p'])!
    const results = [7, 8, 9].map((at) => ({
      ...p.results[0]!,
      made: { recipe: p.recipe!, inputs: [], at },
      layers: [{ asset: asset(at), name: '云', x: 0, y: 0, scale: 1, opacity: 1, visible: false }],
    }))
    bus.execute({ command: 'node.setParams', args: { id: 'p', params: { results } }, actor: 'user' })
    expect(remove(bus, [0])).toMatchObject({ ok: false })
    const args = { id: 'p', assets: [{ asset: asset(0), at: 9 }] }
    const drop = () => bus.execute({ command: 'image.removeResults', args, actor: 'user' })
    expect(drop()).toMatchObject({ ok: true })
    expect(drop()).toMatchObject({ ok: false })
    const left = readImage(bus.document.nodes['p'])!
    expect(left.results.map((r) => r.layers![0]!.asset)).toEqual([asset(7), asset(8)])
    expect(left.results[left.current]!.made?.at).toBe(8)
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

describe('a picture’s edit steps', () => {
  const mask: Step = { id: 'm', on: true, kind: 'acme.steps:inpaint', version: 1, settings: { mask: null, strength: 1 } }
  const other: Step = { id: 'o', on: true, kind: 'acme.steps:adjust', version: 1, settings: {} }
  const kindOf: StepKindOf = (kind) =>
    kind === mask.kind
      ? {
          name: '局部重绘',
          settings: {
            mask: { type: 'mask', title: '重绘区域' },
            strength: { type: 'number', title: '重绘幅度' },
            words: { type: 'text', title: '修改内容' },
          },
        }
      : null
  const withSteps = (steps: Step[]) => {
    const results = [{ asset: asset(0), width: 64, height: 64 }]
    const params: ImageParams = { name: '图', recipe: null, results, current: 0, size: 256, steps, outputs: {} }
    const document: ProjectDocument = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
    const bus = new CommandBus([...builtinCommands, ...appCommands(kindOf)], {
      newId: () => 'x',
      document,
      onListenerError: (error) => {
        throw error
      },
    })
    /** Sends `command` for the person `account`, or with none for the owner of a computer of their own. */
    const run = (command: string, args: object, account?: string, turn?: string) =>
      bus.execute({
        command: `image.${command}`,
        args: { id: 'p', ...args },
        actor: 'user',
        ...(account && { account }),
        ...(turn && { turn }),
      })
    /** Each step by its id, a draft with whose it is: `m`, `d:ann`. */
    const order = () => readImage(bus.document.nodes['p'])!.steps.map((s) => (s.draft === undefined ? s.id : `${s.id}:${s.draft}`))
    return { bus, run, order }
  }

  it.each<[string, Step[], Step[]]>([
    ['添加步骤', [mask], [mask, other]],
    ['删除步骤', [mask, other], [other]],
    ['移动步骤', [mask, other], [other, mask]],
    ['停用步骤', [mask], [{ ...mask, on: false }]],
    ['修改重绘区域', [mask], [{ ...mask, settings: { ...mask.settings, mask: asset(1) } }]],
    ['修改内容', [mask], [{ ...mask, settings: { ...mask.settings, words: '黄昏' } }]],
    ['修改步骤设置', [mask], [{ ...mask, settings: { mask: asset(1), strength: 0.5 } }]],
  ])('name the undo step %s for what replacing them did', (label, before, after) => {
    const { bus, run } = withSteps(before)
    expect(run('setSteps', { steps: after })).toMatchObject({ ok: true })
    expect(bus.undoLabel).toBe(label)
  })

  it('hold one draft for each person, which their next tool’s takes the place of, while another person’s stays', () => {
    const { run, order } = withSteps([mask, other])
    run('putStep', { after: 'm', step: { ...mask, id: 'd', on: false } }, 'ann')
    run('putStep', { after: 'm', step: { ...mask, id: 'e', on: false } }, 'bo')
    run('putStep', { after: 'o', step: { ...other, id: 'f', on: false } }, 'ann')
    expect(order()).toEqual(['m', 'e:bo', 'o', 'f:ann'])
  })

  it('take a draft in as a step, others’ drafts staying where they are, and one undo makes it the draft it was', () => {
    const { bus, run, order } = withSteps([mask, other])
    run('putStep', { after: 'm', step: { ...mask, id: 'd', on: false }, set: 'mask' }, 'ann')
    run('putStep', { after: 'm', step: { ...mask, id: 'e', on: false }, set: 'strength' }, 'bo')
    const labels = [bus.undoLabel]
    run('putStep', { after: 'm', step: { ...mask, id: 'd' } }, 'ann')
    labels.push(bus.undoLabel)
    expect({ order: order(), labels }).toEqual({ order: ['m', 'e:bo', 'd', 'o'], labels: ['修改重绘幅度', '局部重绘'] })
    bus.undo({ actor: 'user' })
    expect(order()).toEqual(['m', 'd:ann', 'e:bo', 'o'])
  })

  it('name a draft that runs at once, and names no setting, for its tool, as one undo step with its run', () => {
    const { bus, run, order } = withSteps([mask])
    for (const on of [false, true]) run('putStep', { after: 'm', step: { ...mask, id: 'd', on } }, 'ann', 'visit:d')
    const label = bus.undoLabel
    bus.undo({ actor: 'user' })
    expect([label, order()]).toEqual(['局部重绘', ['m']])
  })

  it.each([
    ['removed, on the one before it', [other], ['d:ann', 'o']],
    ['moved, on it', [other, mask], ['o', 'm', 'd:ann']],
  ])('keep a draft, once the step it stands on is %s', (_, steps, left) => {
    const { run, order } = withSteps([mask, { ...mask, id: 'd', on: false, draft: 'ann' }, other])
    run('setSteps', { steps })
    expect(order()).toEqual(left)
  })

  it.each([
    [
      'its sender’s draft, which takes the place of the one they had',
      [other, { ...mask, id: 'f', on: false, draft: 'ann' }],
      ['o', 'f:ann'],
    ],
    ['the draft of another, which is not theirs to change', [other, { ...mask, id: 'e', on: false, draft: 'bo' }], ['o', 'd:ann']],
    ['the step a draft became', [other, { ...mask, id: 'd' }], ['o', 'd']],
  ])('replace the steps with a list that holds %s', (_, steps, left) => {
    const { bus, run, order } = withSteps([other, { ...mask, id: 'd', on: false, draft: 'ann' }])
    run('setSteps', { steps }, 'ann')
    expect(order()).toEqual(left)
    bus.undo({ actor: 'user' })
    expect(order()).toEqual(['o', 'd:ann'])
  })

  it('refuse a step put after one that is gone', () => {
    const { run, order } = withSteps([mask])
    expect(run('putStep', { after: 'gone', step: { ...mask, id: 'd' } })).toMatchObject({ ok: false })
    expect(order()).toEqual(['m'])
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
    const bus = new CommandBus([...builtinCommands, ...appCommands(() => null)], {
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
    return new CommandBus([...builtinCommands, ...appCommands(() => null)], {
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

describe('canvas.paste', () => {
  /** Pictures `p`, which every port that takes one line has one at, and `a`, which feeds it, as text `t` does. */
  function fed(): CommandBus {
    const recipe = defaultRecipe(
      { model: 'm', tier: '', width: 64, height: 64, count: 1 },
      { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
      '海',
    )
    const picture = (id: string) => ({
      id,
      type: IMAGE,
      position: { x: 0, y: 0 },
      params: { name: id, recipe, results: [], current: 0, size: 256 },
    })
    const line = (port: string, from = 'a', out = 'image') => ({ id: port, from: { node: from, port: out }, to: { node: 'p', port } })
    const lines = [line('prompt', 't', 'text'), ...['init', 'control', 'first', 'last', 'reference'].map((port) => line(port))]
    let made = 0
    return new CommandBus([...builtinCommands, ...appCommands(() => null)], {
      newId: () => `new${++made}`,
      document: {
        nodes: {
          a: picture('a'),
          p: picture('p'),
          t: { id: 't', type: TEXT, position: { x: 0, y: 0 }, params: { name: '文本', text: '水彩' } },
        },
        edges: Object.fromEntries(lines.map((e) => [e.id, e])),
      },
      onListenerError: (error) => {
        throw error
      },
    })
  }
  /** Pastes what feeds `p` at `port`: a text, or a picture. */
  const feed = (bus: CommandBus, port: string, replace?: string) => {
    const { type, position, params } = bus.document.nodes[port === 'prompt' ? 't' : 'a']!
    const edges = [{ from: 'k', to: 'p', port, fromPort: port === 'prompt' ? 'text' : 'image', ...(replace && { replace }) }]
    return bus.execute({ command: 'canvas.paste', args: { nodes: [{ key: 'k', type, position, params }], edges }, actor: 'user' })
  }
  const at = (bus: CommandBus, port: string) => Object.values(bus.document.edges).filter((e) => e.to.node === 'p' && e.to.port === port)

  it.each(['prompt', 'init', 'control', 'first', 'last'])(
    'adds nothing with a second line for port %s, unless it replaces the one there',
    (port) => {
      const bus = fed()
      const before = bus.document
      expect(feed(bus, port)).toMatchObject({ ok: false, code: 'failed' })
      expect(bus.document).toEqual(before)
      expect(feed(bus, port, port).ok).toBe(true)
      expect(at(bus, port).map((e) => e.from.node)).toEqual([expect.stringMatching(/^new/)])
    },
  )

  function draw(bus: CommandBus, port: string) {
    const { position, type, params } = bus.document.nodes['a']!
    const map = { asset: '0'.repeat(64) + '.png', width: 64, height: 64 }
    const control = { adapter: 'qwen', kind: 'pose', start: 0, end: 1, strength: 0.7 }
    const nodes = [{ key: 'k', type, position, params: { ...params, recipe: null, results: [map] } }]
    const edges = [{ from: 'k', fromPort: 'image', to: 'p', port, replace: port, control }]
    const result = bus.execute({ command: 'canvas.paste', args: { nodes, edges }, actor: 'user' })
    return { result, map, control }
  }

  it('replaces a map and its control settings in the same undo step', () => {
    const bus = fed()
    const before = bus.document
    const { result, map, control } = draw(bus, 'control')
    expect(result.ok).toBe(true)
    expect(readImage(bus.document.nodes['p'])?.recipe?.control).toEqual(control)
    const source = at(bus, 'control')[0]!.from.node
    expect(readImage(bus.document.nodes[source])?.results).toEqual([map])
    bus.undo({ actor: 'user' })
    expect(bus.document).toEqual(before)
  })

  it('rejects drawn control settings on a reference without replacing the previous line', () => {
    const bus = fed()
    const before = bus.document
    expect(draw(bus, 'reference').result.ok).toBe(false)
    expect(bus.document).toEqual(before)
  })

  it('adds one more line at a port that takes several', () => {
    const bus = fed()
    expect(feed(bus, 'reference').ok).toBe(true)
    expect(at(bus, 'reference')).toHaveLength(2)
  })

  it('copies a picture with all its lines, though an older project has two at a port that takes one', () => {
    const bus = fed()
    const { type, position, params } = bus.document.nodes['p']!
    const edges = ['a', 't', 't'].map((from) => ({
      from,
      to: 'k',
      port: from === 'a' ? 'init' : 'prompt',
      fromPort: from === 'a' ? 'image' : 'text',
    }))
    expect(bus.execute({ command: 'canvas.paste', args: { nodes: [{ key: 'k', type, position, params }], edges }, actor: 'user' }).ok).toBe(
      true,
    )
    expect(Object.keys(bus.document.edges)).toHaveLength(9)
  })
})

describe('film.save', () => {
  const draft = { title: '潮汐', script: '早上。\n\n  晚上。  ', shots: [] }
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
  const story = filmId('story', 'episode-1')
  const put = (id: string, params: Record<string, unknown>) => ({ put: [{ id, params }], remove: [] })
  const save = (bus: CommandBus, args: FilmEdit, baseRev?: number) =>
    bus.execute({ command: 'film.save', args, actor: 'user', ...(baseRev === undefined ? {} : { baseRev }) })

  it('keeps the exact script in the project and undoes edits independently of pictures', () => {
    const bus = edited()
    const original = bus.document
    save(bus, put(story, draft))
    expect(bus.document.nodes[story]?.params).toEqual(draft)
    save(bus, put(story, { ...draft, script: '下一场' }))
    bus.undo({ actor: 'user' })
    expect(bus.document.nodes[story]?.params).toEqual(draft)
    bus.undo({ actor: 'user' })
    expect(bus.document).toEqual(original)
  })

  it('refuses an edit of what someone changed since, and no other', () => {
    const bus = edited()
    const { id: _, ...cut } = { ...emptyCut('cut-1'), created: 0 }
    expect(save(bus, put(story, draft), 0).ok).toBe(true)
    expect(save(bus, put(story, { ...draft, script: '另一个窗口' }), 0)).toMatchObject({ ok: false, code: 'stale' })
    expect(save(bus, put(filmId('cut', 'episode-1', 'cut-1'), cut), 0).ok).toBe(true)
    expect(save(bus, put(filmId('story', 'episode-2'), draft), 0).ok).toBe(true)
    expect(bus.document.nodes[story]?.params).toEqual(draft)
  })

  it('puts nothing in the place of a record it cannot read, which may still be removed', () => {
    const bus = edited()
    const id = filmId('cut', 'episode-1', 'cut-1')
    // No type is asked here, so this gets in as it would with a damaged file.
    save(bus, put(id, { name: '预告片' }))
    const { id: _, ...cut } = { ...emptyCut('cut-1'), created: 0 }
    const both = { put: [...put(story, draft).put, ...put(id, cut).put], remove: [] }
    expect(save(bus, both)).toMatchObject({ ok: false, message: '无法读取剪辑「预告片」' })
    expect([bus.document.nodes[story], bus.document.nodes[id]?.params]).toEqual([undefined, { name: '预告片' }])
    expect(save(bus, { put: [], remove: [id] }).ok).toBe(true)
  })

  it.each<[string, FilmEdit]>([
    ['编辑剧本', put(story, { ...draft, script: '夜里。', shots: [shot] })],
    ['编辑分镜', put(story, { ...draft, shots: [shot] })],
    ['编辑剪辑', { put: [], remove: [filmId('cut', 'episode-1', 'cut-1')] }],
    ['编辑设定', put(filmId('entity', 'lin'), { name: '林晚' })],
    ['编辑镜头', put(filmId('shot', 'episode-1', 'wave'), { references: [], card: 'p' })],
  ])('names its undo step %s after what it changed', (name, edit) => {
    const bus = edited()
    save(bus, { put: [...put(story, draft).put, ...put(filmId('cut', 'episode-1', 'cut-1'), { name: '粗剪' }).put], remove: [] })
    expect(save(bus, edit).ok).toBe(true)
    expect(bus.undoLabel).toBe(name)
  })

  it.each(['p', 'story', 'story/episode-1/scene', 'cut/episode-1', 'image/p'])('takes no record of another kind (%s)', (id) => {
    const bus = edited()
    expect(save(bus, put(id, draft))).toMatchObject({ ok: false, code: 'invalid_args' })
    expect(save(bus, { put: [], remove: [id] })).toMatchObject({ ok: false, code: 'invalid_args' })
  })
})
