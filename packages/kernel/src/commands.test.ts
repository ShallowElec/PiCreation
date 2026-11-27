import { builtinCommands, CommandBus, type ProjectDocument } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import { appCommands } from './commands'
import { IMAGE, projectCost, readImage, shownResult, type ImageParams } from './shared/image'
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
  return new CommandBus([...builtinCommands, ...appCommands], {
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
