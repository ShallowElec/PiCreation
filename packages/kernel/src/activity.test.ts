import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Activity } from './activity'

const sent: RequestInit[] = []
const origin = 'https://counts.example'
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'activity-'))
  sent.length = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== origin + '/v1/count') throw new Error('unexpected destination')
    sent.push(init)
    return new Response(null, { status: 204 })
  })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const open = () => Activity.open(dir, '1.2.3', { origin, launch: true })
const bodies = () => sent.map((r) => JSON.parse(String(r.body)))

it.each([undefined, 'http://counts.example', 'https://user:pass@counts.example', origin + '?token=private', origin + '/other'])(
  'disables counters without a bare HTTPS collector origin %#',
  async (address) => {
    expect(await Activity.open(dir, '1.2.3', address ? { origin: address, launch: true } : undefined)).toBeUndefined()
  },
)

it('does not count a launch retroactively or send the user’s decision', async () => {
  const a = (await open())!
  expect(a.choices).toEqual({ origin, usage: null, funnel: null })
  expect(a.generation({})).toBeUndefined()
  await a.choose({ usage: true, funnel: false })
  expect(sent).toHaveLength(0)
  const next = (await open())!
  await next.flush()
  expect(bodies()).toEqual([{ usage: 'launch', version: '1.2.3' }])
  await next.choose({ usage: false })
  expect((await open())!.choices).toEqual({ origin, usage: false, funnel: false })
  expect(sent).toHaveLength(1)
})

it('sends only fixed anonymous counts and accepts only an export of the matching result once', async () => {
  const a = (await open())!
  const project = { name: 'private project' }
  await a.choose({ usage: true, funnel: true })
  const run = a.generation(project)!
  run('ok', ['private asset'])
  a.exporting({})?.(['private asset'])
  a.exporting(project)?.(['another asset'])
  a.exporting(project)?.(['private asset'])
  a.exporting(project)?.(['private asset'])
  await a.flush()
  expect(bodies()).toEqual([
    { step: 1 },
    { usage: 'generate_ok', version: '1.2.3', step: 2 },
    { usage: 'export_ok', version: '1.2.3' },
    { usage: 'export_ok', version: '1.2.3' },
    { usage: 'export_ok', version: '1.2.3', step: 3 },
    { usage: 'export_ok', version: '1.2.3' },
  ])
  for (const request of sent) {
    expect(request).toMatchObject({ method: 'POST', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer' })
    expect(request.headers).toEqual({ 'Content-Type': 'application/json' })
  }
})

it('discards pending steps and ignores late results even after consent is renewed', async () => {
  const a = (await open())!
  await a.choose({ funnel: true })
  const finish = a.generation({})!
  await a.flush()
  await a.choose({ funnel: false })
  await a.choose({ funnel: true })
  finish('ok', ['private'])
  await a.flush()
  expect(bodies()).toEqual([{ step: 1 }])
})

it('closes an unfinished funnel at UTC midnight without affecting a separately approved usage count', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.UTC(2026, 11, 23, 23, 59))
  const a = (await open())!
  await a.choose({ usage: true, funnel: true })
  const finish = a.generation({})!
  await a.flush()
  vi.setSystemTime(Date.UTC(2026, 11, 24))
  finish('ok', ['private'])
  await a.flush()
  expect(bodies()).toEqual([{ step: 1 }, { usage: 'generate_ok', version: '1.2.3' }])
})

it('does not reuse consent for another host or count a kernel restart as a launch', async () => {
  const a = (await open())!
  await a.choose({ usage: true, funnel: true })
  const other = (await Activity.open(dir, '1.2.3', { origin: 'https://other.example', launch: true }))!
  await other.flush()
  expect(other.generation({})).toBeUndefined()
  const resumed = (await Activity.open(dir, '1.2.3', { origin, launch: false }))!
  await resumed.flush()
  expect(resumed.choices.usage).toBe(true)
  expect(sent).toHaveLength(0)
})

it('aborts a pending request and discards queued counts when sharing is withdrawn', async () => {
  const a = (await open())!
  await a.choose({ usage: true, funnel: true })
  const pending = Promise.withResolvers<AbortSignal>()
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
    sent.push(init)
    const signal = init.signal!
    pending.resolve(signal)
    return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  })
  const project = {}
  a.generation(project)!('ok', ['private'])
  a.exporting(project)!(['private'])
  const signal = await pending.promise
  await a.choose({ usage: false, funnel: false })
  expect(signal.aborted).toBe(true)
  await a.flush()
  expect(bodies()).toEqual([{ step: 1 }])
})

it('never retries an unconfirmed step or sends follow-up steps for it', async () => {
  const a = (await open())!
  await a.choose({ funnel: true })
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push(init)
    return new Response(null, { status: 503 })
  })
  const project = {}
  a.generation(project)!('ok', ['private'])
  a.exporting(project)!(['private'])
  await a.flush()
  expect(bodies()).toEqual([{ step: 1 }])
})

it('sends only step numbers when usage counting is off', async () => {
  const a = (await open())!
  await a.choose({ usage: false, funnel: true })
  const project = {}
  a.generation(project)!('ok', ['private'])
  a.exporting(project)!(['private'])
  await a.flush()
  expect(bodies()).toEqual([{ step: 1 }, { step: 2 }, { step: 3 }])
})

it('keeps failure and cancellation categories separate without sending a funnel step', async () => {
  const a = (await open())!
  await a.choose({ usage: true, funnel: false })
  const project = {}
  a.generation(project)!('failed')
  a.generation(project)!('cancelled')
  a.exporting(project)!()
  await a.flush()
  expect(bodies()).toEqual([
    { usage: 'generate_failed', version: '1.2.3' },
    { usage: 'generate_cancelled', version: '1.2.3' },
    { usage: 'export_failed', version: '1.2.3' },
  ])
})
