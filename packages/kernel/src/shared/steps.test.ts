import { describe, expect, it } from 'vitest'
import type { RunState } from './api'
import {
  asksNoMore,
  callOf,
  chain,
  failedStep,
  isChanged,
  newestOnly,
  outputSchema,
  resultsOf,
  runsOf,
  shown,
  sizeBlocker,
  stepsOf,
  stepsToRun,
  withoutFiles,
  withResults,
  type Output,
  type Step,
  type StepResult,
  type StepsRun,
} from './steps'

const asset = (n: number) => `${String(n).padStart(64, '0')}.png`

const step = (id: string, on = true, brightness = 0): Step => ({ id, on, kind: 'acme.tone:tone', version: 1, settings: { brightness } })

/** Picture `made` that a run of a step at `brightness` made from picture `input`, stored at `at`. */
const result = (input: number, made: number, brightness = 0, at = made): StepResult => ({
  asset: asset(made),
  width: 64,
  height: 48,
  made: { input: asset(input), step: callOf(step('', true, brightness)), at },
})
/** What a step has after these runs of one result each, oldest first. */
const ran = (...runs: Parameters<typeof result>[]): Output => {
  const [first, ...rest] = runs.map((run) => result(...run))
  return rest.reduce((output, r) => withResults(output, [r]), withResults(undefined, [first!]))
}

describe('a picture with steps a and b', () => {
  // Step a made 1 of the picture 0, and later, brighter, 3; b made 2 of 1, and 4 of 3. A step to run whose settings
  // changed since what it shows is marked *.
  const outputs = { a: ran([0, 1], [0, 3, 5]), b: ran([1, 2], [3, 4]) }
  const n = step('n')
  const draft: Step = { ...step('d', false, 9), draft: 'owner' }
  it.each<[string, number, Step[], number, string]>([
    ['as they last ran', 0, [step('a', true, 5), step('b')], 4, ''],
    ['once a’s settings change, the result it had', 0, [step('a', true, 9), step('b')], 4, 'a* b'],
    ['once b’s settings change, the result it had', 0, [step('a', true, 5), step('b', true, 9)], 4, 'b*'],
    ['once a is set back, what was made from that', 0, [step('a'), step('b')], 2, ''],
    ['of another picture they never ran on, that picture', 9, [step('a', true, 5), step('b')], 9, 'a b'],
    ['with a step between them that never ran, passing it over', 0, [step('a', true, 5), n, step('b')], 4, 'n b'],
    ['with a off, that of b only where b ran on the picture itself', 0, [step('a', false, 5), step('b')], 0, 'b'],
    ['with b off, that of a', 0, [step('a', true, 5), step('b', false)], 3, ''],
    ['with a draft between them, as without it', 0, [step('a', true, 5), draft, step('b')], 4, ''],
    ['the other way round, the last that ran on what is before it', 0, [step('b'), step('a')], 1, 'b a'],
  ])('shows, %s', (_, base, steps, shows, runs) => {
    const links = chain(asset(base), stepsOf({ steps }), outputs)
    expect(shown({ asset: asset(base), width: 64, height: 48 }, links)?.asset).toBe(asset(shows))
    expect(stepsToRun(links).map((l) => l.step.id + (isChanged(l) ? '*' : ''))).toEqual(runs.split(' ').filter(Boolean))
  })

  it.each<[string, StepsRun, string]>([
    ['up to a step, those out of date before it and it', { until: 'n' }, 'n'],
    ['up to a current step, those out of date before it', { until: 'a' }, ''],
    ['a current step again, it alone', { until: 'a', again: true }, 'a'],
    ['a step again after one out of date, both', { until: 'b', again: true }, 'n b'],
    ['a step that is not there, none', { until: 'gone', again: true }, ''],
  ])('runs, asked for %s', (_, how, runs) => {
    const links = chain(asset(0), [step('a', true, 5), n, step('b')], outputs)
    expect(stepsToRun(links, how).map((l) => l.step.id)).toEqual(runs.split(' ').filter(Boolean))
  })

  it('goes by the result chosen over a newer one of the same settings, and by the newest of them once others are chosen', () => {
    const [older, newer] = [result(0, 1), result(0, 2)]
    const output = withResults(withResults(undefined, [older]), [newer])
    const used = (o: Output) => chain(asset(0), [step('a')], { a: o })[0]?.used?.asset
    expect(used(output)).toBe(newer.asset)
    expect(used({ ...output, ...older })).toBe(older.asset)
    expect(used(withResults(output, [result(0, 3, 5)]))).toBe(newer.asset)
  })
})

describe('the results of a step', () => {
  it('stand newest first, one that comes back from the same call in the place of the one before', () => {
    const output = withResults(ran([0, 1], [0, 2], [0, 1, 5]), [result(0, 1, 0, 9), result(0, 6, 0, 9)])
    expect(resultsOf(output).map((r) => [r.asset, r.made.step.settings['brightness'], r.made.at])).toEqual([
      [asset(1), 0, 9],
      [asset(6), 0, 9],
      [asset(1), 5, 1],
      [asset(2), 0, 2],
    ])
  })

  it('come down to the newest run on each picture for a step that works at once, but for those that cost something', () => {
    const paid = result(0, 1)
    paid.made.cost = { amount: 0.2, currency: 'CNY' }
    const output = withResults(withResults(withResults(withResults(undefined, [paid]), [result(9, 2)]), [result(0, 3)]), [
      result(0, 4, 5, 7),
      result(0, 5, 5, 7),
    ])
    const { output: kept, left } = newestOnly(output)
    expect([kept.asset, resultsOf(kept).map((r) => r.asset), left.map((r) => r.asset)]).toEqual([
      asset(4),
      [4, 5, 2, 1].map(asset),
      [asset(3)],
    ])
  })

  it('keeps a turn’s choice when a deterministic preview makes the same file again', () => {
    const old = result(0, 1)
    old.made.kept = true
    const repeated = withResults(withResults(undefined, [old]), [result(0, 1, 0, 8)])
    const { output } = newestOnly(withResults(repeated, [result(0, 2, 1, 9)]))
    expect(resultsOf(output).map((r) => [r.asset, r.made.at])).toEqual([
      [asset(2), 9],
      [asset(1), 8],
    ])
  })

  it('from before runs were kept are all of its one run, each with its own seed', () => {
    const { made, ...one } = result(0, 1)
    const variants = [
      { ...one, seed: 7 },
      { ...one, asset: asset(2), seed: 8 },
    ]
    const output = outputSchema.parse({ ...one, made: { ...made, seed: 7 }, variants })
    expect(resultsOf(output).map((r) => r.made)).toEqual([
      { ...made, seed: 7 },
      { ...made, seed: 8 },
    ])
    expect(runsOf(output)).toHaveLength(1)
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
    // A step run again fails with a result of its own still current.
    expect(failedStep(chain(asset(0), [step('s')], { s: ran([0, 1]) }), run())?.step).toBe('s')
    expect(failedStep(chain(asset(picture), [step('s', true, brightness)], {}), run())?.step).toBe(failed)
  })
})

it.each([
  [1.02, true],
  [1.03, false],
] as const)('allows the same 2% leeway on an input picture quoted at 1 and now priced at %s', (inputPrice, allowed) => {
  const price = { tier: '', per: 'run' as const, currency: 'CNY', amount: 2, inputPrice: 1 }
  expect(asksNoMore([price], [{ ...price, inputPrice }])).toBe(allowed)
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
