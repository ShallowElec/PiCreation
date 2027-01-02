import { lookup } from 'node:dns'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { checkSources } from './check.mjs'

vi.mock('node:dns', () => ({ lookup: vi.fn() }))
vi.mock('node:https', () => ({ get: vi.fn() }))

const now = Date.parse('2027-04-01T23:59:59Z')
const page = 'https://docs.example.com/model'
const fact = (topic, checked = '2027-04-01', url = page) => ({ topic, text: '说明', source: 'official', checked, url })
let root
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'picreation-sources-'))
  await mkdir(join(root, '.github'))
  await writeFile(join(root, '.github/CODEOWNERS'), '/plugins/builtin/ @owner\n')
  await mkdir(join(root, 'plugins/builtin'), { recursive: true })
})
afterEach(async () => {
  vi.resetAllMocks()
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

async function sheets(local, byIdentity = [], backends) {
  const modelSheets = [{ id: 'local', of: [{ repo: 'org/model' }], facts: local }]
  if (byIdentity.length) modelSheets.push({ id: 'cloud', of: [{ identity: 'example' }], facts: byIdentity })
  const manifest = {
    schemaVersion: 2,
    id: 'example.builtin',
    name: '内置',
    version: '1.0.0',
    engines: { '@picreation/plugin-api': '^0.7.19' },
    contributes: { modelSheets, backends },
  }
  await writeFile(join(root, 'plugins/builtin/manifest.json'), JSON.stringify(manifest))
}

function answer(statusCode, location) {
  return (_url, _options, receive) => {
    receive(Object.assign(Readable.from([]), { statusCode, headers: { location } }))
    return new EventEmitter()
  }
}

it('offline lists only cloud and sensitive facts older than 90 UTC days, ignoring private development folders', async () => {
  await mkdir(join(root, 'plugins/private'))
  await writeFile(join(root, 'plugins/private/manifest.json'), 'not a bundled manifest')
  await sheets(
    [fact('writing', '2026-12-31'), fact('licence', '2026-12-31'), fact('terms', '2027-01-01')],
    [fact('input', '2026-12-31'), fact('writing', '2027-01-01')],
  )
  const { issues } = await checkSources(root, { now, offline: true })
  expect(issues).toEqual([
    `stale: ${page}`,
    '  stale sensitive: example.builtin/local facts[1] licence (checked 2026-12-31)',
    '  stale cloud: example.builtin/cloud facts[0] input (checked 2026-12-31)',
  ])
  expect(get).not.toHaveBeenCalled()
})

it.each([
  ['example', ['  stale sensitive: example.builtin/cloud facts[1] terms (checked 2026-12-31)']],
  [
    'different',
    [
      '  stale cloud: example.builtin/cloud facts[0] parameters (checked 2026-12-31)',
      '  stale cloud: example.builtin/cloud facts[1] terms (checked 2026-12-31)',
    ],
  ],
])('applies the local review rule only if the plugin variant revision (%s) matches the identity', async (revision, expected) => {
  const variant = { revision, name: '示例', precision: 'BF16', format: 'GGUF', model: 'shared' }
  await sheets(
    [fact('writing')],
    [fact('parameters', '2026-12-31'), fact('terms', '2026-12-31')],
    [{ id: 'engine', name: '引擎', variants: [variant] }],
  )
  const { issues } = await checkSources(root, { now, offline: true })
  expect(issues).toEqual([`stale: ${page}`, ...expected])
})

it('follows a shared source once across fragments and lists all affected facts when the target is gone', async () => {
  await sheets([fact('writing')], [fact('input', '2027-04-01', `${page}#inputs`)])
  get.mockImplementationOnce(answer(302, '/new')).mockImplementationOnce(answer(410))
  const { issues } = await checkSources(root, { now })
  expect(get.mock.calls.map(([url]) => url.href)).toEqual([page, 'https://docs.example.com/new'])
  expect(issues).toEqual([
    `broken (HTTP 410): ${page}`,
    '  example.builtin/local facts[0] writing (checked 2027-04-01)',
    '  example.builtin/cloud facts[0] input (checked 2027-04-01)',
  ])
})

it.each([
  [404, 'broken'],
  [403, 'unverified'],
  [429, 'unverified'],
  [503, 'unverified'],
])('reports HTTP %i as %s', async (status, verdict) => {
  await sheets([fact('writing')])
  get.mockImplementation(answer(status))
  const { issues } = await checkSources(root, { now })
  expect(issues[0]).toBe(`${verdict} (HTTP ${status}): ${page}`)
})

it('never follows a redirect to a private network', async () => {
  await sheets([fact('input')])
  get.mockImplementation(answer(301, 'https://127.0.0.1/private'))
  const { issues } = await checkSources(root, { now })
  expect(issues[0]).toContain('unverified')
  expect(get).toHaveBeenCalledTimes(1)
})

it('does not connect if a public name also resolves to an internal address', async () => {
  await sheets([fact('input')])
  lookup.mockImplementation((_name, _options, done) => done(null, [{ address: '1.1.1.1' }, { address: '10.0.0.1' }]))
  get.mockImplementation((url, options, receive) => {
    const request = new EventEmitter()
    const resolve = options.lookup ?? lookup
    resolve(url.hostname, { all: true }, (error) => {
      if (error) queueMicrotask(() => request.emit('error', error))
      else answer(200)(url, options, receive)
    })
    return request
  })
  const { issues } = await checkSources(root, { now })
  expect(issues[0]).toContain('unverified')
})

it('limits simultaneous requests and still checks the end of the queue', async () => {
  await sheets(Array.from({ length: 9 }, (_, i) => fact('writing', '2027-04-01', `${page}/${i}`)))
  let active = 0
  let peak = 0
  get.mockImplementation((url, options, receive) => {
    peak = Math.max(peak, ++active)
    queueMicrotask(() => {
      active--
      answer(url.pathname.endsWith('/8') ? 404 : 200)(url, options, receive)
    })
    return new EventEmitter()
  })
  const { issues } = await checkSources(root, { now })
  expect(peak).toBeGreaterThan(1)
  expect(peak).toBeLessThanOrEqual(4)
  expect(issues[0]).toBe(`broken (HTTP 404): ${page}/8`)
})

it('reports a timeout without marking the source broken or losing the other checks', async () => {
  await sheets([fact('input'), fact('writing', '2027-04-01', `${page}/guide`)])
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort())
  get.mockImplementationOnce((_url, { signal }) => signal.throwIfAborted()).mockImplementation(answer(200))
  const { issues } = await checkSources(root, { now })
  expect(issues[0]).toBe(`unverified (timeout): ${page}`)
  expect(issues).toHaveLength(2)
  expect(get).toHaveBeenCalledTimes(2)
})
