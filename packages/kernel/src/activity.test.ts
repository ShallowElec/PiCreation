import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Activity } from './activity'
import { feedbackProject, sendCount } from './feedbackHttp'

const sent: RequestInit[] = []
const options = { usageRevision: 3, funnelRevision: 8, launch: true }
const endpoint = 'https://shitfind.com/v1/feedback/' + feedbackProject.uuid + '/activity/3/8/v1/count'
const wire = globalThis.fetch
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'activity-'))
  sent.length = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url !== endpoint) throw new Error('unexpected destination')
    sent.push(init)
    return new Response(null, { status: 204 })
  })
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const open = () => Activity.open(dir, '1.2.3', options)
const bodies = () => sent.map((r) => JSON.parse(String(r.body)))

it.each([
  undefined,
  { ...options, usageRevision: 0 },
  { ...options, funnelRevision: -1 },
  { ...options, usageRevision: 1.5 },
  { ...options, funnelRevision: Infinity },
])('disables counters without valid hosted project revisions %#', async (config) => {
  expect(await Activity.open(dir, '1.2.3', config)).toBeUndefined()
})

it('leaves prerelease builds out of hosted counts', async () => {
  expect(await Activity.open(dir, '1.2.3-nightly', options)).toBeUndefined()
})

it('does not count a launch retroactively or send the user’s decision', async () => {
  const a = (await open())!
  expect(a.choices).toEqual({ usage: null, funnel: null })
  expect(a.generation({})).toBeUndefined()
  await a.choose({ usage: true, funnel: false })
  expect(sent).toHaveLength(0)
  const next = (await open())!
  await next.flush()
  expect(bodies()).toEqual([{ usage: 'launch' }])
  await next.choose({ usage: false })
  expect((await open())!.choices).toEqual({ usage: false, funnel: false })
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
    { usage: 'generate_ok', step: 2 },
    { usage: 'export_ok' },
    { usage: 'export_ok' },
    { usage: 'export_ok', step: 3 },
    { usage: 'export_ok' },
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
  expect(bodies()).toEqual([{ step: 1 }, { usage: 'generate_ok' }])
})

it('requires a new choice only for the changed revision and never counts a kernel restart as a launch', async () => {
  const a = (await open())!
  await a.choose({ usage: true, funnel: true })
  const changed = (await Activity.open(dir, '1.2.3', { ...options, usageRevision: 4 }))!
  await changed.flush()
  expect(changed.choices).toEqual({ usage: null, funnel: true })
  const resumed = (await Activity.open(dir, '1.2.3', { ...options, launch: false }))!
  await resumed.flush()
  expect(resumed.choices.usage).toBe(true)
  expect(sent).toHaveLength(0)
})

it('never inherits an approval from another recipient or the former relay', async () => {
  for (const binding of [{ origin: 'https://old.example' }, { project: 'other', usageRevision: 3, funnelRevision: 8 }]) {
    await writeFile(join(dir, 'activity.json'), JSON.stringify({ ...binding, usage: true, funnel: true }))
    const a = (await open())!
    await a.flush()
    expect(a.generation({})).toBeUndefined()
    expect(a.choices).toEqual({ usage: null, funnel: null })
  }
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
  expect(bodies()).toEqual([{ usage: 'generate_failed' }, { usage: 'generate_cancelled' }, { usage: 'export_failed' }])
})

it('sends three minimal POSTs directly to the pinned project with no authentication or user data', async () => {
  const received: { path?: string; method?: string; headers: string[]; body: string }[] = []
  const server = createServer((req, res) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk: string) => {
      body += chunk
    })
    req.on('end', () => {
      received.push({ path: req.url, method: req.method, headers: Object.keys(req.headers), body })
      res.writeHead(204).end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no port')
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      if (url !== endpoint) throw new Error('unexpected destination')
      return wire('http://127.0.0.1:' + address.port + new URL(url).pathname, init)
    })
    const client = (await open())!
    await client.choose({ usage: true, funnel: true })
    const project = { name: 'private', token: 'private-token' }
    client.generation(project)!('ok', ['private'])
    client.exporting(project)!(['private'])
    await client.flush()
    expect(received.map((r) => r.body)).toEqual(['{"step":1}', '{"usage":"generate_ok","step":2}', '{"usage":"export_ok","step":3}'])
    for (const req of received) {
      expect(req).toMatchObject({ path: new URL(endpoint).pathname, method: 'POST' })
      expect(req.headers.filter((k) => /cookie|auth|token|key|referer|origin/.test(k))).toEqual([])
    }
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

it('uses the feedback project proof for the exact compact bytes when required', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(30000000 * 60000)
  await sendCount({ ...feedbackProject, difficulty: 14 }, options, '{"step":1}', new AbortController().signal)
  const nonce = new Headers(sent[0]?.headers).get('X-PoW-Nonce')
  expect(nonce).toMatch(/^30000000:\d+$/)
  const proof = createHash('sha256')
    .update(feedbackProject.uuid + ':' + nonce + ':' + String(sent[0]?.body))
    .digest()
  expect(Math.clz32(proof.readUInt32BE())).toBeGreaterThanOrEqual(14)
})
