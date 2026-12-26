import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { GenerateRequest } from '@picreation/plugin-api'
import { expect, it } from 'vitest'
import { clean } from './clean.ts'

const spec = { kind: 'clean' as const, grow: 0, scale: 0.1, window: 10 }
const plan: GenerateRequest = {
  planning: true,
  kind: 'video',
  model: clean.model,
  media: ['footage', 'mask'],
  creation: { studio: spec },
  width: 1920,
  height: 1080,
  duration: 2,
  fps: 25,
  prompt: '',
  negative: '',
  tier: '',
  vae: '',
  loras: [],
  sampler: '',
  scheduler: '',
  steps: 1,
  cfg: 0,
  shift: 0,
  seed: null,
  dir: '',
}

it('allows both ends of the working range but rejects a missing mask and non-executable plans', () => {
  const check = (values: Partial<typeof spec>) => clean.validate!({ ...plan, creation: { studio: { ...spec, ...values } } })
  expect(check({})).toBeUndefined()
  expect(check({ grow: 64, scale: 1, window: 80 })).toBeUndefined()
  expect(clean.validate!({ ...plan, media: ['footage'] })).toContain('蒙版')
  for (const invalid of [
    { grow: 0.5 },
    { grow: -1 },
    { grow: 65 },
    { scale: 0.09 },
    { scale: 1.01 },
    { scale: NaN },
    { window: 10.5 },
    { window: 9 },
    { window: 81 },
  ])
    expect(check(invalid)).toBeTruthy()
})

// Supply the managed interpreter and, for the real inference case, PICREATION_CLEAN_MODELS with the four approved files.
const python = process.env['PICREATION_CLEAN_PYTHON']
const script = fileURLToPath(new URL('../python/clean/test/test_clean.py', import.meta.url))
it.skipIf(!python)('renders overlapping windows with aligned masks and checks source timing and capacity', { timeout: 180_000 }, () => {
  const run = spawnSync(python!, ['-IB', script, JSON.stringify(clean.files)], { encoding: 'utf8', timeout: 175_000 })
  expect(run.error).toBeUndefined()
  expect(run.status, run.stderr).toBe(0)
})
