import { expect, it, vi } from 'vitest'
import { MonitorAudio } from './monitorAudio'

const media = () => ({ volume: 0 }) as HTMLMediaElement

it('uses a Web Audio gain node for the full render gain range and releases it', async () => {
  const source = { connect: vi.fn(), disconnect: vi.fn() }
  const gain = { connect: vi.fn(), disconnect: vi.fn(), gain: { value: 0 } }
  const context = {
    state: 'suspended',
    destination: {},
    createMediaElementSource: vi.fn(() => source),
    createGain: vi.fn(() => gain),
    resume: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as AudioContext
  const preview = new MonitorAudio(() => context)
  const element = media()

  expect(preview.set(element, 3.2)).toBe(true)
  expect(element.volume).toBe(1)
  expect(gain.gain.value).toBe(3.2)
  preview.set(element, 1.5, true, { gain: 5, denoise: false, enhance: false })
  expect(gain.gain.value).toBe(7.5)
  preview.set(element, 0, true, { gain: 5, denoise: false, enhance: false })
  expect(gain.gain.value).toBe(0)
  preview.resume()
  await Promise.resolve()
  expect(context.resume).toHaveBeenCalledOnce()
  preview.release(element)
  expect(source.disconnect).toHaveBeenCalledOnce()
  expect(gain.disconnect).toHaveBeenCalledOnce()
})

it('falls back to the browser volume range when Web Audio is unavailable', () => {
  const preview = new MonitorAudio(() => null)
  const element = media()
  expect(preview.set(element, 3)).toBe(false)
  expect(element.volume).toBe(1)
  expect(preview.set(element, 0.25)).toBe(false)
  expect(element.volume).toBe(0.25)
  preview.set(element, 0.25, true, { gain: 2, denoise: true, enhance: true })
  expect(element.volume).toBe(0.5)
})

it('waits for playback before creating an audio context', () => {
  const context = {
    state: 'running',
    destination: {},
    createMediaElementSource: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() })),
    createGain: vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 0 } })),
    resume: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  } as unknown as AudioContext
  const create = vi.fn(() => context)
  const preview = new MonitorAudio(create)
  const element = media()

  expect(preview.set(element, 3, false)).toBe(false)
  expect(create).not.toHaveBeenCalled()
  expect(preview.set(element, 3, true)).toBe(true)
  expect(create).toHaveBeenCalledOnce()
})
