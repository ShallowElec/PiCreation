import type { Page } from '@playwright/test'

interface Frame {
  ms: number
  x: number
  y: number
  z: number
}

interface Trace {
  frames: Frame[]
  width: number
  height: number
  incomplete: boolean
  replayClock?: { stepMs: number; nativeGapsMs: number[] }
}

/** How the canvas moved on screen, independent of where the agent meant to take it. */
export function measureCamera(trace: Trace) {
  const { frames, width, height, incomplete } = trace
  const from = frames[0]!
  const to = frames.at(-1)!
  // RMS displacement of two world points initially at the left and right edges, halfway down the window.
  // This counts a jump in zoom even if the pan alone looks smooth.
  const distance = (a: Frame, b: Frame) => {
    const zoom = (b.z - a.z) / from.z
    return Math.hypot(b.x - a.x + (width / 2 - from.x) * zoom, b.y - a.y + (height / 2 - from.y) * zoom, (width / 2) * zoom)
  }
  const durationMs = to.ms - from.ms
  const distancePx = distance(from, to)
  let pathPx = 0
  let maxGapMs = 0
  let maxStepPx = 0
  let continuous = true
  for (let i = 1; i < frames.length; i++) {
    const a = frames[i - 1]!
    const b = frames[i]!
    const gap = b.ms - a.ms
    const step = distance(a, b)
    pathPx += step
    maxGapMs = Math.max(maxGapMs, gap)
    maxStepPx = Math.max(maxStepPx, step)
    // A sudden cut smaller than half the trip can still dwarf a normal frame, even at peak easing speed.
    if (gap <= 0 || step * durationMs > 4 * gap * distancePx) continuous = false
  }
  const maxStepFraction = pathPx ? maxStepPx / pathPx : 0
  const smooth =
    !incomplete &&
    continuous &&
    frames.length >= 7 &&
    durationMs >= 100 &&
    distancePx >= 16 &&
    maxGapMs <= 80 &&
    maxStepFraction <= 0.4 &&
    pathPx <= distancePx * 1.05

  // The first and last intervals can include time at rest. Compare the interior with constant speed
  // over its actual timestamps, not frame numbers.
  let maxDeviation = 0
  let nonlinear = false
  if (smooth) {
    const a = frames[1]!
    const b = frames.at(-2)!
    const span = distance(a, b)
    const speeds: number[] = []
    for (let i = 2; i < frames.length - 1; i++) {
      const frame = frames[i]!
      const prev = frames[i - 1]!
      speeds.push(distance(prev, frame) / (frame.ms - prev.ms))
      const expected = (span * (frame.ms - a.ms)) / (b.ms - a.ms)
      maxDeviation = Math.max(maxDeviation, Math.abs(distance(a, frame) - expected) / distancePx)
    }
    // Even one late paint can bend the whole trace. Speed must still vary after dropping the slowest and fastest intervals.
    speeds.sort((x, y) => x - y)
    nonlinear = maxDeviation >= 0.04 && speeds.at(-2)! > 1.5 * speeds[1]!
  }
  return { ...trace, smooth, nonlinear, durationMs, distancePx, pathPx, maxGapMs, maxStepFraction, maxDeviation }
}

/** Start while the canvas is still. Stop after landing, or on failure to collect the partial trace. */
export async function watchCamera(page: Page, mode: 'live' | 'replay') {
  async function record(world: HTMLElement, stepMs: number | null) {
    const start = await new Promise<number>((resolve) => requestAnimationFrame(resolve))
    const width = innerWidth
    const height = innerHeight
    let transform = world.style.transform
    const read = (ms: number) => {
      const { e: x, f: y, a: z } = new DOMMatrixReadOnly(transform)
      return { ms, x, y, z }
    }
    const frames = [read(0)]
    // Replay tests the curve and continuity, not the host's frame rate. Advance the renderer and observer together
    // once per real paint, keeping the native gaps as evidence. Live uses the browser's clocks unchanged.
    const replayClock = stepMs === null ? undefined : { stepMs, nativeGapsMs: [] as number[] }
    let restore: (() => void) | undefined
    if (replayClock) {
      const request = window.requestAnimationFrame
      const now = Object.getOwnPropertyDescriptor(performance, 'now')
      let paint = start
      let tick = start
      Object.defineProperty(performance, 'now', { configurable: true, value: () => tick })
      window.requestAnimationFrame = (draw) =>
        request.call(window, (stamp) => {
          if (!restore) return draw(stamp)
          if (stamp !== paint) {
            replayClock.nativeGapsMs.push(stamp - paint)
            paint = stamp
            tick += replayClock.stepMs
          }
          draw(tick)
        })
      restore = () => {
        window.requestAnimationFrame = request
        if (now) Object.defineProperty(performance, 'now', now)
        else Reflect.deleteProperty(performance, 'now')
        restore = undefined
      }
    }
    let previous = start
    let incomplete = false
    let id = requestAnimationFrame(sample)
    function sample(now: number) {
      // Registered before the agent starts: the transform here was drawn by the preceding frame's callbacks.
      const ms = previous - start
      previous = now
      const next = world.style.transform
      if (!world.isConnected || (next !== transform && frames.length >= 512)) {
        incomplete = true
        return
      }
      if (next !== transform) {
        transform = next
        frames.push(read(ms))
      } else if (frames.length === 1) frames[0]!.ms = ms
      id = requestAnimationFrame(sample)
    }
    return () => {
      restore?.()
      cancelAnimationFrame(id)
      return { frames, width, height, replayClock, incomplete: incomplete || !world.isConnected || world.style.transform !== transform }
    }
  }
  const capture = await page.locator('.world').evaluateHandle(record, mode === 'replay' ? 16 : null)
  return async () => {
    try {
      return measureCamera(await capture.evaluate((finish) => finish()))
    } finally {
      await capture.dispose()
    }
  }
}
