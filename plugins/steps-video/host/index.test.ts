import type { EditStepRunner, PluginContext, StepCall } from '@picreation/plugin-api'
import { describe, expect, it } from 'vitest'
import { activate } from './index.ts'

/** The one runner the plugin registers. */
function runner(): EditStepRunner {
  let registered: EditStepRunner | undefined
  activate({ editSteps: { register: (_: string, r: EditStepRunner) => (registered = r) } } as unknown as PluginContext)
  if (!registered) throw new Error('nothing registered')
  return registered
}

const call = (range: { start: number; end: number } | null, duration = 10): StepCall => ({
  settings: { range },
  input: { path: '/project/assets/in.mp4', kind: 'video', width: 1280, height: 720, duration, fps: 25 },
  description: '',
  assets: {},
})

describe('剪切', () => {
  it.each([
    ['the chosen range', { start: 2, end: 5.5 }, 3.5],
    ['all of the video when nothing is chosen', null, 10],
    ['only up to the video’s end when the range runs past it', { start: 8, end: 12 }, 2],
  ])('plan makes a video as long as %s, without an engine', async (_, range, duration) => {
    expect(await runner().plan(call(range))).toEqual({ output: { width: 1280, height: 720, duration }, calls: [] })
  })

  it.each([
    ['a range shorter than 0.1 s', { start: 2, end: 2.05 }],
    ['a range that starts past the video’s end', { start: 11, end: 12 }],
  ])('plan blocks %s', async (_, range) => {
    expect((await runner().plan(call(range))).blocker).toBe('剪切范围太短')
  })
})
