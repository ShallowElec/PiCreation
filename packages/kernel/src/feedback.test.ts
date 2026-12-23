import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Feedback } from './feedback'
import type { FeedbackCommand } from './shared/calls/feedback'
import { ROLES, type Principal } from './shared/auth'

const key = 'pk_demo'
const id = '019b0eee-4c51-7134-b004-82d41f60c394'
const received: { path: string; body: string; key?: string; nonce?: string }[] = []
const codes: number[] = []
let dir: string
let close: () => void
let service: Feedback
const web = (action: FeedbackCommand, account = 'ann') =>
  service.handle(action, {
    principal: { id: 'same-device', name: 'user', account, kind: 'person', scopes: [...ROLES.member], createdAt: 0, expiresAt: null },
  })
const consent = (enabled: boolean): FeedbackCommand => ({ action: 'consent', enabled })
const draft = { action: 'preview', message: '画布没有显示', type: 'bug', logs: false, incident: false, system: false } as const
beforeEach(async () => {
  received.length = codes.length = 0
  dir = await mkdtemp(join(tmpdir(), 'feedback-'))
  const server = createServer((req, res) => {
    const parts: Buffer[] = []
    req.on('data', (chunk: Buffer) => parts.push(chunk))
    req.on('end', () => {
      const path = req.url!
      received.push({
        path,
        body: Buffer.concat(parts).toString(),
        key: String(req.headers['x-project-key']),
        nonce: req.headers['x-pow-nonce'] as string | undefined,
      })
      const status = path.endsWith('/status')
      res.writeHead(codes.shift() ?? (status ? 200 : 202), { 'content-type': 'application/json', 'retry-after': '0' })
      res.end(
        JSON.stringify(
          status ? { id, status: 'in_progress', reply: '<b>已收到</b>', internal: 'secret' } : { id, accepted: true, deduplicated: false },
        ),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const at = server.address()
  if (!at || typeof at === 'string') throw new Error('no port')
  const localFetch = globalThis.fetch
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const endpoint = new URL(url)
    expect(endpoint.origin).toBe('https://shitfind.com')
    return localFetch('http://127.0.0.1:' + at.port + endpoint.pathname, init)
  })
  close = () => {
    server.closeAllConnections()
    server.close()
  }
  vi.stubEnv('SHITFIND_PROJECT_KEY', key)
  service = await Feedback.open(dir, '1.2.3')
})
afterEach(async () => {
  service.close()
  close()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await rm(dir, { recursive: true, force: true })
})

it('requires consent per surface, expires old observations on withdrawal and folds new identical failures', async () => {
  expect(await web({ action: 'info' })).toMatchObject({ enabled: null })
  const { lease } = await web(consent(true))
  const event = { action: 'failure', kind: 'upload_failed', lease: lease!, duration: 314 } as const
  await web(event, 'bob')
  await service.desktop(event)
  expect(received).toHaveLength(0)
  await web(event)
  await expect.poll(() => received.length).toBe(1)
  await web(event)
  await web(event)
  await expect.poll(() => received.length, { timeout: 3500 }).toBe(2)
  const [first, folded] = received.map((r) => JSON.parse(r.body))
  expect(first).toMatchObject({
    error: { kind: 'upload_failed', repeat_count: 1 },
    context: { platform: 'web', extra: { diagnostics: { retry_count: 2, duration_ms: 314 } } },
  })
  expect(folded.error).toMatchObject({ fingerprint: first.error.fingerprint, repeat_count: 2 })
  expect(folded.event_id).not.toBe(first.event_id)
  expect(received[0]!.key).toBe(key)
  expect(received[0]!.nonce).toBeUndefined()
  expect(received[0]!.body).not.toMatch(/ann|same-device|tracking_hash|logs_tail|incident|system/)
  await web(consent(false))
  await web(event)
  await web(consent(true))
  await web(event)
  expect(received).toHaveLength(2)
})

it('submits only reviewed bytes and keeps private status credentials with the account across a restart', async () => {
  const { preview } = await web(draft)
  expect(received).toHaveLength(0)
  const send = { action: 'send', draft: preview!.draft } as const
  await expect(web(send, 'bob')).rejects.toThrow()
  codes.push(503, 202)
  const view = await web(send)
  expect(received.map((r) => r.body)).toEqual([preview!.json, preview!.json])
  expect(JSON.parse(preview!.json)).not.toHaveProperty('logs_tail')
  expect(view.receipts[0]).toMatchObject({ id, status: 'open' })
  service.close()
  service = await Feedback.open(dir, '1.2.3')
  await expect(web({ action: 'refresh', id }, 'bob')).rejects.toThrow()
  expect(received).toHaveLength(2)
  const updated = await web({ action: 'refresh', id })
  const lookup = received.at(-1)!
  expect(lookup.path).toBe('/v1/feedback/status')
  const { token } = JSON.parse(lookup.body) as { token: string }
  expect(JSON.parse(preview!.json).tracking_hash).toBe(createHash('sha256').update(token).digest('hex'))
  expect(JSON.stringify([view, updated, preview])).not.toContain(token)
  expect(updated.receipts[0]).toMatchObject({ status: 'in_progress', reply: '<b>已收到</b>' })
  expect(JSON.stringify(updated)).not.toContain('secret')
})

it.each([
  '  ',
  '字'.repeat(2731),
  'Bearer test-secret',
  '/home/xy/private.png',
  'C:\\Users\\Me\\file',
  'https://example.org/a?token=private',
  'Cookie: test-secret',
  '写入/home/alice/private.png失败',
  'alice@example.net',
  'access_token=secret',
  'pc_1234567890abcdef_privateToken',
  'hf_privateToken',
  '文件：/workspace/models/private',
  'file:///Users/private.jpg',
  '提示词：private content',
  'data:image/png;base64,secret',
  'to\u200bken=private',
])('rejects unsafe or invalid free text before creating a draft %#', async (message) => {
  await expect(web({ ...draft, message })).rejects.toThrow()
  expect(received).toHaveLength(0)
})

it('does not send obsolete previews or retry an invalid request automatically', async () => {
  const old = (await web(draft)).preview!
  const edited = (await web({ ...draft, message: '修改描述' })).preview!
  await expect(web({ action: 'send', draft: old.draft })).rejects.toThrow()
  codes.push(409)
  await expect(web({ action: 'send', draft: edited.draft })).rejects.toThrow('冲突')
  expect(received).toHaveLength(1)
})

it('keeps a crash local until reviewed and clears its marker after explicit discard', async () => {
  await service.desktop({ action: 'consent', enabled: false, crash: true, kernel: false })
  await writeFile(join(dir, 'last_crash.json'), JSON.stringify({ kind: 'renderer_gone', extra: 'secret' }))
  const report = await service.desktop({ action: 'previewCrash' })
  expect(report.preview?.json).not.toContain('secret')
  expect(JSON.parse(report.preview!.json)).toMatchObject({ type: 'crash', error: { is_crash_recovery: true } })
  expect(received).toHaveLength(0)
  await service.desktop({ action: 'discardCrash' })
  await expect(readFile(join(dir, 'last_crash.json'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('does not let a paired extension change the kernel or desktop settings', async () => {
  const principal: Principal = { kind: 'device', id: 'ext', name: 'Chrome', scopes: ['sites'], createdAt: 1, expiresAt: null }
  await expect(service.handle({ action: 'consent', enabled: true, kernel: true }, { principal })).rejects.toThrow()
  expect((await service.desktop({ action: 'info' })).kernel).toBeNull()
})

it('never starts a collector when the deployment has no project key', async () => {
  service.close()
  vi.stubEnv('SHITFIND_PROJECT_KEY', undefined)
  service = await Feedback.open(dir, '1.2.3')
  expect(await service.desktop({ action: 'info' })).toEqual({ configured: false, enabled: null, receipts: [] })
  await expect(service.desktop({ action: 'consent', enabled: true, kernel: true })).rejects.toThrow('尚未配置')
  expect(service.kernel()).toBeUndefined()
  expect(received).toHaveLength(0)
})

it('loads the local project without granting consent or exposing its key to the client', async () => {
  service.close()
  vi.stubEnv('SHITFIND_PROJECT_KEY', undefined)
  await writeFile(
    join(dir, 'shitfind.env'),
    'SHITFIND_ENDPOINT=https://shitfind.com/v1/feedback\nSHITFIND_PROJECT_KEY=pk_file\nSHITFIND_POW_DIFFICULTY=0\n',
  )
  service = await Feedback.open(dir, '1.2.3')
  const info = await service.desktop({ action: 'info' })
  expect(info).toMatchObject({ configured: true, enabled: null, kernel: null, crash: null })
  expect(JSON.stringify(info)).not.toContain('pk_file')
  expect(received).toHaveLength(0)
  const { preview } = await web(draft)
  await web({ action: 'send', draft: preview!.draft })
  expect(received[0]!.key).toBe('pk_file')
})

it.each(['SHITFIND_ENDPOINT=https://wrong.example', 'SHITFIND_POW_DIFFICULTY=12'])(
  'refuses invalid project settings in %s',
  async (setting) => {
    service.close()
    vi.stubEnv('SHITFIND_PROJECT_KEY', undefined)
    await writeFile(join(dir, 'shitfind.env'), 'SHITFIND_PROJECT_KEY=pk_file\n' + setting)
    service = await Feedback.open(dir, '1.2.3')
    expect((await web({ action: 'info' })).configured).toBe(false)
  },
)

it('does not associate a late export failure with a replacement grant', async () => {
  const choose = (kernel: boolean) => service.desktop({ action: 'consent', enabled: false, kernel })
  const file = Promise.withResolvers<void>()
  await choose(true)
  const work = service.exportOperation(() => file.promise)()
  await choose(false)
  await choose(true)
  file.reject(new Error('private-path'))
  await expect(work).rejects.toThrow('private-path')
  expect(service.kernel()!.evidence(true, true)).toEqual({})
})

it('only activates a diagnostic grant after the choice has been stored', async () => {
  await mkdir(join(dir, 'feedback.bin'))
  await expect(service.desktop({ action: 'consent', enabled: true, kernel: true })).rejects.toThrow('无法保存')
  expect((await service.desktop({ action: 'info' })).lease).toBeUndefined()
  expect(service.kernel()).toBeUndefined()
})

it('adds selected summaries and coarse hardware only to a manual preview and forgets them on withdrawal', async () => {
  const { lease } = await service.desktop(consent(true))
  await service.desktop({ action: 'failure', kind: 'render_failed', lease: lease! })
  await expect.poll(() => received.length).toBe(1)
  expect(received[0]!.body).not.toMatch(/logs_tail|incident|system/)
  const evidence = { ...draft, logs: true, incident: true, system: true }
  const preview = (await service.desktop(evidence)).preview!
  expect(JSON.parse(preview.json)).toMatchObject({
    logs_tail: '界面未能显示',
    context: { extra: { system: { ram_band: expect.any(String) }, incident: { actions: [{ name: 'render_failed', result: 'failed' }] } } },
  })
  await service.desktop(consent(false))
  await expect(service.desktop({ action: 'send', draft: preview.draft })).rejects.toThrow('失效')
  const after = (await service.desktop({ ...evidence, system: false })).preview!
  expect(after.json).not.toMatch(/logs_tail|incident|system/)
  expect(received).toHaveLength(1)
})

it('binds an extension failure to its pairing and sends no account or site information', async () => {
  const principal: Principal = { kind: 'device', id: 'pc_ext_example', name: 'private', scopes: ['sites'], createdAt: 1, expiresAt: null }
  const { lease } = await service.handle(consent(true), { principal })
  const event = { action: 'failure', kind: 'extension_failed', lease: lease! } as const
  await service.handle(event, { principal: { ...principal, id: 'other' } })
  await service.handle(event, { principal })
  await expect.poll(() => received.length).toBe(1)
  expect(received[0]!.body).not.toMatch(/private|pc_ext|other/)
  expect(JSON.parse(received[0]!.body)).toMatchObject({ context: { platform: 'extension' }, error: { kind: 'extension_failed' } })
  await service.handle(consent(false), { principal })
  await service.handle(event, { principal })
  expect(received).toHaveLength(1)
})

it('keeps the reviewed bytes for a manual retry and honours the configured proof difficulty', async () => {
  service.close()
  vi.stubEnv('SHITFIND_POW_DIFFICULTY', '14')
  service = await Feedback.open(dir, '1.2.3')
  const { preview } = await web(draft)
  const send = { action: 'send', draft: preview!.draft } as const
  codes.push(400)
  await expect(web(send)).rejects.toThrow('格式无效')
  await web(send)
  expect(received.map((r) => r.body)).toEqual([preview!.json, preview!.json])
  for (const { body, nonce } of received) {
    expect(nonce).toMatch(/^\d+:\d+$/)
    const proof = createHash('sha256')
      .update(key + ':' + nonce + ':')
      .update(body)
      .digest()
    expect(Math.clz32(proof.readUInt32BE())).toBeGreaterThanOrEqual(14)
  }
})

it('aborts a throttled request and drops repeated failures on revocation', async () => {
  const sent = Promise.withResolvers<AbortSignal>()
  const post = globalThis.fetch
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const response = await post(url, init)
    sent.resolve(init.signal!)
    return response
  })
  codes.push(429)
  await service.desktop({ action: 'consent', enabled: false, kernel: true })
  const reporter = service.kernel()!
  reporter.record('save_failed')
  reporter.record('save_failed')
  const signal = await sent.promise
  await service.desktop({ action: 'consent', enabled: false, kernel: false })
  expect(signal.aborted).toBe(true)
  reporter.record('save_failed')
  expect(received).toHaveLength(1)
})

it('reuses an uncertain automatic delivery before sending the next independent failure', async () => {
  const { lease } = await web(consent(true))
  codes.push(408)
  await web({ action: 'failure', kind: 'render_failed', lease: lease! })
  await expect.poll(() => received.length).toBe(1)
  await web({ action: 'failure', kind: 'upload_failed', lease: lease! })
  await expect.poll(() => received.length).toBe(3)
  expect(received[1]!.body).toBe(received[0]!.body)
  expect(JSON.parse(received[2]!.body)).toMatchObject({ error: { kind: 'upload_failed' } })
})
