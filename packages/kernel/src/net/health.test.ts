import { describe, expect, it } from 'vitest'
import type { Source } from '../download'
import { Health } from './health'

const MiB = 2 ** 20
const SIZE = 64 * MiB
const SAMPLE = 2 * MiB
const NONE = new Map<Source, number>()
const origin: Source = { url: 'https://huggingface.co/m/resolve/main/model.safetensors', via: 'huggingface.co' }
const mirror: Source = { url: 'https://hf-mirror.com/m/resolve/main/model.safetensors', via: 'hf-mirror' }
const other: Source = { url: 'https://other.example/m/resolve/main/model.safetensors', via: 'other' }
const loose: Source = { url: 'https://www.modelscope.cn/models/m/resolve/master/model.safetensors', via: 'modelscope', loose: true }

interface Answer {
  status?: number
  /** The whole file's size the answer states. */
  total?: number
  headers?: Record<string, string>
  error?: Error
}

/**
 * A fake network and clock. Each host answers a probe with `answers[host]`, by default the sample of a SIZE file; a
 * held host sends its body only when the test releases it, so the test sets the clock each probe ends at.
 */
function fake(answers: Record<string, Answer> = {}) {
  const clock = { now: 0 }
  const calls: { host: string; headers: Headers }[] = []
  const held = new Map<string, Promise<void>>()
  const releases = new Map<string, () => void>()
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const host = new URL(input).host
    calls.push({ host, headers: new Headers(init?.headers) })
    const answer = answers[host] ?? {}
    if (answer.error) throw answer.error
    const status = answer.status ?? 206
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await held.get(host)
          controller.enqueue(new Uint8Array(SAMPLE))
          controller.close()
        },
      },
      { highWaterMark: 0 },
    )
    const range = { 'content-range': `bytes 0-${SAMPLE - 1}/${answer.total ?? SIZE}` }
    return new Response(status === 206 ? body : null, { status, headers: { ...(status === 206 ? range : {}), ...answer.headers } })
  }) as typeof globalThis.fetch
  const hold = (host: string) => held.set(host, new Promise((resolve) => releases.set(host, resolve)))
  const release = (host: string) => releases.get(host)!()
  return { clock, calls, fetch, hold, release, health: new Health({ now: () => clock.now, fetch }) }
}

const signal = new AbortController().signal
/** Lets every pending promise chain run; the fake network does no real I/O. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
/** A finished request that moved `MiB` mebibytes per second. */
const sampleAt = (source: Source, mibPerSecond: number) => ({ source, ok: true, bytes: MiB, ms: 1000 / mibPerSecond })

describe('Health', () => {
  it('sends the busy requests of a big file to a mirror that probes clearly faster than the origin', async () => {
    const net = fake()
    net.hold(origin.via)
    net.hold('hf-mirror.com')
    const routing = net.health.route([origin, mirror], { size: SIZE }, signal)
    await settle()
    net.clock.now = 100
    net.release('hf-mirror.com')
    await settle()
    net.clock.now = 400
    net.release(origin.via)
    const route = await routing

    expect(route.pick(new Map([[mirror, 3]]), new Set())).toBe(mirror)
    expect(net.health.speed(mirror.via).bytesPerSecond).toBe(SAMPLE * 10)
  })

  it.each([
    ['within 2× of the best, the less busy source', 10, 6, 1, 0, origin],
    ['more than 2× slower, the faster source though busier', 10, 4, 1, 0, mirror],
    ['equally busy, the faster source', 10, 6, 0, 0, mirror],
    ['measured before unmeasured, though busier', 10, undefined, 2, 0, mirror],
  ])('picks %s', async (_, mirrorSpeed, originSpeed, mirrorLoad, originLoad, expected) => {
    const { health } = fake()
    const route = await health.route([origin, mirror], {}, signal)
    route.report(sampleAt(mirror, mirrorSpeed))
    if (originSpeed !== undefined) route.report(sampleAt(origin, originSpeed))

    expect(
      route.pick(
        new Map([
          [mirror, mirrorLoad],
          [origin, originLoad],
        ]),
        new Set(),
      ),
    ).toBe(expected)
  })

  it('keeps the order of preference while nothing is measured', async () => {
    const { health } = fake()
    const route = await health.route([origin, mirror], {}, signal)

    expect(route.pick(new Map([[origin, 3]]), new Set())).toBe(origin)
  })

  it.each([
    ['states another size for the file', { total: SIZE + 1 }],
    ['is refused with 401', { status: 401 }],
    ['finds the file gone with 410', { status: 410 }],
  ])('leaves out of the route, without cooling it down, a source whose probe %s', async (_, answer) => {
    const { health } = fake({ 'hf-mirror.com': answer })
    const route = await health.route([origin, mirror], { size: SIZE }, signal)

    expect(health.speed(mirror.via).down).toBeUndefined()
    expect(route.pick(NONE, new Set())).toBe(origin)
    expect(route.pick(NONE, new Set([origin]))).toBeNull()
  })

  it('sends a source its own headers when it probes it', async () => {
    const net = fake()
    await net.health.route([{ ...origin, headers: { authorization: 'Bearer token' } }, mirror], { size: SIZE }, signal)

    expect(net.calls.map((c) => [c.host, c.headers.get('authorization'), c.headers.get('range')])).toEqual([
      ['huggingface.co', 'Bearer token', `bytes=0-${SAMPLE - 1}`],
      ['hf-mirror.com', null, `bytes=0-${SAMPLE - 1}`],
    ])
  })

  it.each([
    [undefined, '连接中断', true],
    [500, '服务器出错（HTTP 500）', true],
    [503, '服务器出错（HTTP 503）', true],
    [200, '连接中断', true],
    [401, undefined, false],
    [403, undefined, false],
    [404, undefined, false],
    [410, undefined, false],
    [416, undefined, false],
  ])('cools a source down after a request that failed with status %s: %s', async (status, reason, cools) => {
    const { health, clock } = fake()
    clock.now = 1000
    const route = await health.route([origin, mirror], {}, signal)
    route.report({ source: origin, ok: false, bytes: 0, ms: 10, ...(status ? { status } : {}) })

    expect(health.speed(origin.via).down).toEqual(cools ? { until: 31_000, reason } : undefined)
    expect(route.pick(NONE, new Set())).toBe(cools ? mirror : origin)
  })

  it.each([
    ['a timeout', { error: new DOMException('The operation timed out', 'TimeoutError') }, '超时'],
    ['a refused connection', { error: new TypeError('fetch failed') }, '连接中断'],
    ['a server error', { status: 502 }, '服务器出错（HTTP 502）'],
  ])('cools a source down when its probe meets %s', async (_, answer, reason) => {
    const { health } = fake({ 'hf-mirror.com': answer })
    const route = await health.route([origin, mirror], { size: SIZE }, signal)

    expect(health.speed(mirror.via).down).toEqual({ until: 30_000, reason })
    expect(route.pick(new Map([[origin, 3]]), new Set())).toBe(origin)
  })

  it('doubles the cooldown with each failure in a row up to ten minutes, and a success resets it', async () => {
    const { health, clock } = fake()
    const route = await health.route([origin], {}, signal)
    const waits: number[] = []
    for (let i = 0; i < 7; i++) {
      route.report({ source: origin, ok: false, bytes: 0, ms: 10, status: 503 })
      waits.push(health.speed(origin.via).down!.until - clock.now)
      clock.now = health.speed(origin.via).down!.until
    }
    route.report({ source: origin, ok: true, bytes: 10, ms: 10 })
    route.report({ source: origin, ok: false, bytes: 0, ms: 10, status: 503 })

    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000])
    expect(health.speed(origin.via).down!.until - clock.now).toBe(30_000)
  })

  it('counts requests that fail together while a source already cools down as one failure', async () => {
    const { health } = fake()
    const route = await health.route([origin], {}, signal)
    for (let i = 0; i < 3; i++) route.report({ source: origin, ok: false, bytes: 0, ms: 10, status: 503 })

    expect(health.speed(origin.via).down!.until).toBe(30_000)
  })

  it.each([
    [
      'a download request',
      async ({ health }: ReturnType<typeof fake>) => {
        const route = await health.route([origin, mirror], {}, signal)
        route.report({ source: mirror, ok: false, bytes: 0, ms: 10, status: 429, retryAfterMs: 120_000 })
      },
    ],
    [
      'a probe',
      async ({ health }: ReturnType<typeof fake>) => {
        await health.route([origin, mirror], { size: SIZE }, signal)
      },
    ],
  ])('waits as long as Retry-After asks when %s is turned away with 429', async (_, act) => {
    const net = fake({ 'hf-mirror.com': { status: 429, headers: { 'retry-after': '120' } } })
    await act(net)

    expect(net.health.speed(mirror.via).down).toEqual({ until: 120_000, reason: '请求太多' })
  })

  it('reuses measurements for 30 minutes and probes again after', async () => {
    const net = fake()
    await net.health.route([origin, mirror], { size: SIZE }, signal)
    net.clock.now = 30 * 60_000 - 1
    await net.health.route([origin, mirror], { size: SIZE }, signal)
    const within = net.calls.length
    net.clock.now = 60 * 60_000
    await net.health.route([origin, mirror], { size: SIZE }, signal)

    expect([within, net.calls.length]).toEqual([2, 4])
  })

  it('measures a source without the probe file once in 30 minutes, and learns nothing from it', async () => {
    const net = fake({ 'hf-mirror.com': { status: 404 } })
    const learned = [await net.health.measure(mirror.via, mirror.url), await net.health.measure(mirror.via, mirror.url)]
    net.clock.now = 30 * 60_000
    learned.push(await net.health.measure(mirror.via, mirror.url))

    expect([learned, net.calls.length]).toEqual([[false, false, false], 2])
  })

  it.each([
    ['a file under 32 MiB', { size: 32 * MiB - 1 }, [origin, mirror]],
    ['a file of unknown size', {}, [origin, mirror]],
    ['a single source', { size: SIZE }, [origin]],
    ['a single exact source beside loose ones', { size: SIZE }, [origin, loose]],
  ])('does not probe for %s', async (_, file, sources) => {
    const net = fake()
    await net.health.route(sources, file, signal)

    expect(net.calls).toEqual([])
  })

  it('picks a loose source only after every exact source failed', async () => {
    const { health } = fake()
    const route = await health.route([origin, mirror, loose], {}, signal)
    route.report({ source: origin, ok: false, bytes: 0, ms: 10, status: 503 })
    route.report({ source: mirror, ok: false, bytes: 0, ms: 10, status: 503 })

    expect(route.pick(NONE, new Set())).not.toBe(loose)
    expect(route.pick(NONE, new Set([origin]))).toBe(mirror)
    expect(route.pick(NONE, new Set([origin, mirror]))).toBe(loose)
    expect(route.pick(NONE, new Set([origin, mirror, loose]))).toBeNull()
  })

  it('picks the source back first when every source cools down', async () => {
    const { health, clock } = fake()
    const route = await health.route([origin, mirror, other], {}, signal)
    route.report({ source: origin, ok: false, bytes: 0, ms: 10, status: 503 })
    clock.now = 5000
    route.report({ source: mirror, ok: false, bytes: 0, ms: 10, status: 503 })
    route.report({ source: other, ok: false, bytes: 0, ms: 10, status: 429, retryAfterMs: 1000 })

    expect(route.pick(NONE, new Set())).toBe(other)
    expect(route.pick(NONE, new Set([other]))).toBe(origin)
  })
})
