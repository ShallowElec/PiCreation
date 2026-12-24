import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Activity } from '../../packages/kernel/src/activity.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { collector } from './service.mjs'

const now = Date.UTC(2026, 11, 23, 1, 35)
let relay
let address
const pushes = []
let status
beforeEach(async () => {
  status = 200
  pushes.length = 0
  relay = collector(':memory:', ['1.2.3'], () => now)
  relay.server.listen(0, '127.0.0.1')
  await once(relay.server, 'listening')
  address = 'http://127.0.0.1:' + relay.server.address().port + '/v1/count'
})
afterEach(() => relay.close())
const post = async (data, headers) =>
  (await fetch(address, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(data) })).status
const publish = () =>
  relay.publish('test-only', async (url, init) => {
    pushes.push({ url, ...init })
    return new Response(null, { status })
  })

it('sends hourly release totals and daily ordered steps as separate absolute snapshots', async () => {
  await post({ step: 1 })
  await post({ step: 1 })
  await post({ usage: 'generate_ok', version: '1.2.3', step: 2 })
  await post({ usage: 'generate_failed', version: '1.2.3' })
  await post({ step: 3 })
  await publish()
  await publish()
  expect(pushes).toHaveLength(2)
  const usage = pushes.find((p) => p.url.endsWith('/business-summary'))
  const funnel = pushes.find((p) => p.url.endsWith('/activity/counts'))
  expect(usage).toMatchObject({ method: 'PUT', redirect: 'error', headers: { Authorization: 'Bearer test-only' } })
  expect(JSON.parse(usage.body).buckets).toEqual([
    {
      hour_ms: Date.UTC(2026, 11, 23, 1),
      build_type: 'release',
      app_version: '1.2.3',
      flow: 'generate',
      stage: 'complete',
      attempts: 2,
      ok: 1,
      recovered: 0,
      failed: 1,
      cancelled: 0,
    },
  ])
  expect(JSON.parse(funnel.body)).toMatchObject({
    kind: 'funnel',
    revision: 1,
    days: [{ day_ms: Date.UTC(2026, 11, 23), counts: [2, 1, 1] }],
  })
})

it.each([
  [{ step: 1, token: 'private' }],
  [{ usage: 'launch', version: 'unknown' }],
  [{ step: 1 }, { cookie: 'private' }],
  [{ step: 1 }, { authorization: 'Bearer private' }],
  [{ step: 1 }, { 'x-api-key': 'private' }],
  [{ step: 1 }, { 'x-project-key': 'private' }],
  [{ step: 1 }, { 'x-picreation-principal': 'private' }],
  [{ step: 1 }, { origin: 'https://example.com' }],
  [{ step: 3 }],
  [{ step: 0 }],
  [{ kind: 'survey', index: 0 }],
])('rejects unsupported or identifying inputs before counting %#', async (data, headers) => {
  expect(await post(data, headers)).toBeGreaterThanOrEqual(400)
  await publish()
  expect(pushes).toHaveLength(0)
})

it('retries a lost server acknowledgement with identical totals and gives a correction a new snapshot ID', async () => {
  const launch = { usage: 'launch', version: '1.2.3' }
  expect(await post(launch)).toBe(204)
  status = 503
  await expect(publish()).rejects.toThrow('503')
  status = 200
  await publish()
  expect(pushes[1].body).toBe(pushes[0].body)
  await post(launch)
  await publish()
  expect(JSON.parse(pushes[2].body).snapshot_id).not.toBe(JSON.parse(pushes[0].body).snapshot_id)
  expect(JSON.parse(pushes[2].body).buckets[0].attempts).toBe(2)
})

it('receives only three credential-free POSTs for generation and export when both options are enabled', async () => {
  const wire = globalThis.fetch
  const requests = []
  relay.server.prependListener('request', (req) => requests.push({ path: req.url, method: req.method, headers: req.headers }))
  const dir = await mkdtemp(join(tmpdir(), 'counts-'))
  const origin = 'https://counts.example'
  vi.stubGlobal('fetch', (url, init) => {
    if (url !== origin + '/v1/count') throw new Error('unexpected destination')
    return wire(address, init)
  })
  try {
    const client = await Activity.open(dir, '1.2.3', { origin, launch: true })
    await client.choose({ usage: true, funnel: true })
    const project = { name: 'private', token: 'private-token' }
    client.generation(project)('ok', ['private'])
    client.exporting(project)(['private'])
    await client.flush()
    expect(requests).toHaveLength(3)
    for (const req of requests) {
      expect(req).toMatchObject({ path: '/v1/count', method: 'POST' })
      expect(Object.keys(req.headers).filter((k) => /cookie|auth|token|key|referer|origin/.test(k))).toEqual([])
      expect(JSON.stringify(req)).not.toContain('private')
    }
    await publish()
    expect(pushes).toHaveLength(3)
    const funnel = pushes.find((p) => p.url.endsWith('/activity/counts'))
    expect(JSON.parse(funnel.body).days[0].counts).toEqual([1, 1, 1])
    expect(JSON.stringify(pushes)).not.toContain('private')
  } finally {
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  }
})
