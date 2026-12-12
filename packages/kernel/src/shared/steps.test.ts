import { describe, expect, it } from 'vitest'
import type { RunState } from './api'
import { callOf, chain, failedStep, shown, sizeBlocker, staleSteps, withoutFiles, type Output, type Step } from './steps'

const asset = (n: number) => `${String(n).padStart(64, '0')}.png`
const base = { asset: asset(0), width: 64, height: 48 }

const step = (id: string, on = true, brightness = 0): Step => ({ id, on, kind: 'acme.tone:tone', version: 1, settings: { brightness } })
/** An output of `s` made from `input`, as a run would store it. */
const output = (s: Step, input: string, n: number): Output => ({ asset: asset(n), width: 64, height: 48, made: { input, step: callOf(s) } })

describe('chain', () => {
  it('makes a step and every step after it out of date when the step before it made a new output', () => {
    const [a, b, c] = [step('a'), step('b'), step('c')]
    const outputs = { a: output(a, asset(0), 1), b: output(b, asset(9), 2), c: output(c, asset(2), 3) }
    const links = chain(base.asset, [a, b, c], outputs)
    expect(links.map((l) => l.fresh)).toEqual([true, false, false])
    expect(staleSteps(links).map((l) => l.step.id)).toEqual(['b', 'c'])
  })

  it('makes a step out of date when its settings changed since its output', () => {
    const a = step('a')
    const links = chain(base.asset, [step('a', true, 0.5)], { a: output(a, asset(0), 1) })
    expect(links[0]?.fresh).toBe(false)
  })

  it('passes the input of a step that is off on to the next step', () => {
    const [a, b] = [step('a', false), step('b')]
    const links = chain(base.asset, [a, b], { b: output(b, asset(0), 2) })
    expect(links.map((l) => [l.input, l.fresh])).toEqual([
      [asset(0), false],
      [asset(0), true],
    ])
    expect(staleSteps(links)).toEqual([])
  })
})

describe('shown', () => {
  // Step a's output is asset 1 and b's asset 2; each was made from the input given.
  it.each([
    ['the last output when every step is current', asset(0), asset(1), asset(2)],
    ['the output before the first step that is out of date', asset(0), asset(8), asset(1)],
    ['the picture itself when the first step is out of date', asset(7), asset(1), asset(0)],
  ])('shows %s', (_, aInput, bInput, expected) => {
    const [a, b] = [step('a'), step('b')]
    const outputs = { a: output(a, aInput, 1), b: output(b, bInput, 2) }
    expect(shown(base, chain(base.asset, [a, b], outputs))?.asset).toBe(expected)
  })
})

describe('failedStep', () => {
  it.each([
    ['stays on the step while it reads the same picture with the same settings', 0, 0, 's'],
    ['goes once the step’s settings differ from those it failed with', 0, 10, undefined],
    ['goes once the step reads another picture', 9, 0, undefined],
  ])('a step’s failure %s, as each new list of runs brings it again', (_, picture, brightness, failed) => {
    // As the kernel sends it: the step, the picture it read and its call as it ran, in a new object every time.
    const run = (): RunState => ({
      node: 'p',
      state: 'failed',
      kind: 'steps',
      message: '插件出错',
      step: { id: 's', input: asset(0), call: callOf(step('s')) },
    })
    expect(failedStep(chain(asset(0), [step('s')], {}), run())?.step).toBe('s')
    expect(failedStep(chain(asset(picture), [step('s', true, brightness)], {}), run())?.step).toBe(failed)
  })
})

describe('sizeBlocker', () => {
  it.each([
    ['past 16384 a side', { width: 16500, height: 600 }, '16500×600'],
    ['past 64 MP', { width: 8200, height: 8200 }, '8200×8200'],
  ])('refuses a picture %s, naming its size', (_, size, named) => {
    expect(sizeBlocker(size)).toContain(named)
  })

  it('lets a picture of 8192 a side be made', () => {
    expect(sizeBlocker({ width: 8192, height: 8192 })).toBeNull()
  })
})

describe('withoutFiles', () => {
  it('sets the settings that name a file to null and keeps the others', () => {
    const painted: Step = {
      id: 'i',
      on: true,
      kind: 'acme.paint:paint',
      version: 1,
      settings: { mask: `${'a'.repeat(64)}.png`, prompt: '海' },
    }
    expect(withoutFiles(painted, ['mask']).settings).toEqual({ mask: null, prompt: '海' })
  })
})
