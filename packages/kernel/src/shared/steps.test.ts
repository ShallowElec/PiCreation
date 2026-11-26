import { describe, expect, it } from 'vitest'
import { chain, editOf, newEdit, shown, staleSteps, stepBlocker, type Output, type Step } from './steps'

const asset = (n: number) => `${String(n).padStart(64, '0')}.png`
const base = { asset: asset(0), width: 64, height: 48 }

const step = (id: string, on = true, brightness = 0): Step => ({ id, on, ...newEdit('adjust'), brightness }) as Step
/** An output of `s` made from `input`, as a run would store it. */
const output = (s: Step, input: string, n: number): Output => ({ asset: asset(n), width: 64, height: 48, made: { input, edit: editOf(s) } })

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

describe('stepBlocker', () => {
  const upscale = (factor: number, strength = 0.3): Step => ({ id: 'u', on: true, kind: 'upscale', factor, strength, seed: null })
  const outpaint: Step = { id: 'o', on: true, kind: 'outpaint', pad: { left: 1000, top: 0, right: 0, bottom: 0 }, prompt: '', seed: null }
  const inpaint: Step = { id: 'i', on: true, kind: 'inpaint', mask: `${'a'.repeat(64)}.png`, prompt: '', strength: 1, seed: null }

  it.each([
    ['an upscale past what the engine draws at once, which is drawn in tiles', upscale(2), { width: 1024, height: 1056 }],
    ['an upscale to 8192 a side', upscale(4), { width: 2048, height: 2048 }],
    ['an extension past 4096 a side', outpaint, { width: 3100, height: 500 }],
  ])('lets %s run', (_, s, input) => {
    expect(stepBlocker(s, input)).toBeNull()
  })

  it.each([
    ['an upscale past 16384 a side', upscale(3), { width: 5500, height: 200 }, '16500×600'],
    ['an upscale past 64 MP', upscale(2), { width: 4100, height: 4100 }, '8200×8200'],
    ['an extension past 16384 a side, widened to the grid of 16', outpaint, { width: 15390, height: 500 }, '16400×512'],
  ])('refuses %s, naming the size it would make', (_, s, input, size) => {
    expect(stepBlocker(s, input)).toContain(size)
  })

  it.each([
    ['a redraw', inpaint, '重绘内容'],
    ['an extension', { ...outpaint, pad: { left: 64, top: 0, right: 0, bottom: 0 } } as Step, '扩展内容'],
  ])('asks for a description for %s of a picture that has none', (_, s, field) => {
    expect(stepBlocker(s, { width: 512, height: 512 }, '')).toContain(field)
    expect(stepBlocker(s, { width: 512, height: 512 }, '海边的灯塔')).toBeNull()
  })
})
