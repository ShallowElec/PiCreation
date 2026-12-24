import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Feedback } from './feedback'
import { feedbackProject, submitFeedback } from './feedbackHttp'
import type { FeedbackCommand } from './shared/calls/feedback'
import { ROLES, type Principal } from './shared/auth'

const projectPath = () => `/v1/feedback/${feedbackProject.uuid}`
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
        key: req.headers['x-project-key'] as string | undefined,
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
    expect(endpoint.search + endpoint.hash).toBe('')
    expect(init.redirect).toBe('error')
    return localFetch('http://127.0.0.1:' + at.port + endpoint.pathname, init)
  })
  close = () => {
    server.closeAllConnections()
    server.close()
  }
  service = await Feedback.open(dir, '1.2.3')
})
afterEach(async () => {
  service.close()
  close()
  vi.useRealTimers()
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
  expect(received.every((r) => r.path === projectPath() && r.key === undefined)).toBe(true)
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
  expect(received.map((r) => r.path)).toEqual([projectPath(), projectPath(), projectPath() + '/status'])
  expect(received.every((r) => r.key === undefined)).toBe(true)
  expect(lookup.nonce).toBeUndefined()
  const { token } = JSON.parse(lookup.body) as { token: string }
  expect(JSON.parse(preview!.json).tracking_hash).toBe(createHash('sha256').update(token).digest('hex'))
  expect(JSON.stringify([view, updated, preview])).not.toContain(token)
  expect(updated.receipts[0]).toMatchObject({ status: 'in_progress', reply: '<b>已收到</b>' })
  expect(JSON.stringify(updated)).not.toContain('secret')
})

async function sendDraft() {
  const { preview } = await web(draft)
  await web({ action: 'send', draft: preview!.draft })
}

const refresh = () => web({ action: 'refresh', id })

it('retries only the status lookup while a newly accepted report is still being stored', async () => {
  await sendDraft()
  codes.push(404, 200)
  const view = await refresh()
  expect(view.receipts[0]).toMatchObject({ status: 'in_progress', reply: '<b>已收到</b>' })
  expect(received.map((r) => r.path)).toEqual([projectPath(), projectPath() + '/status', projectPath() + '/status'])
  expect(received[2]!.body === received[1]!.body).toBe(true)
})

it.each([
  { code: 404, attempts: 3 },
  { code: 408, attempts: 1 },
])('keeps the last reply after HTTP $code and lets the user refresh again', async ({ code, attempts }) => {
  await sendDraft()
  const known = await refresh()
  received.length = 0
  codes.push(...Array<number>(attempts).fill(code))
  await expect(refresh()).rejects.toThrow('无需重新提交')
  expect(received.map((r) => r.path)).toEqual(Array<string>(attempts).fill(projectPath() + '/status'))
  expect((await web({ action: 'info' })).receipts).toEqual(known.receipts)
  await refresh()
  expect(received).toHaveLength(attempts + 1)
})

it('shares overlapping refreshes of the same private receipt', async () => {
  await sendDraft()
  const [first, second] = await Promise.all([refresh(), refresh()])
  expect(received.map((r) => r.path)).toEqual([projectPath(), projectPath() + '/status'])
  expect(first.receipts).toEqual(second.receipts)
})

it('reports a missing submission address without retrying or claiming a receipt exists', async () => {
  codes.push(404)
  await expect(sendDraft()).rejects.toThrow('反馈地址')
  expect(received.map((r) => r.path)).toEqual([projectPath()])
  expect((await web({ action: 'info' })).receipts).toEqual([])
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

it('makes feedback available without deployment secrets and waits for an explicit grant', async () => {
  const info = await service.desktop({ action: 'info' })
  expect(info).toMatchObject({ configured: true, enabled: null, kernel: null, crash: null })
  expect(info.lease).toBeUndefined()
  expect(service.kernel()).toBeUndefined()
  expect(received).toHaveLength(0)
  expect(feedbackProject.uuid).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  expect(JSON.stringify(info)).not.toContain(feedbackProject.uuid)
})

it('keeps diagnostics disabled when saved choices cannot be read', async () => {
  service.close()
  await writeFile(join(dir, 'feedback.bin'), 'damaged')
  service = await Feedback.open(dir, '1.2.3')
  expect(await service.desktop({ action: 'info' })).toEqual({ configured: false, enabled: null, receipts: [] })
  await expect(service.desktop({ action: 'consent', enabled: true, kernel: true })).rejects.toThrow('无法读取反馈设置')
  expect(service.kernel()).toBeUndefined()
  expect(received).toHaveLength(0)
})

it.each(['file', 'environment'])('ignores legacy project settings from the %s when submitting reviewed bytes', async (source) => {
  service.close()
  const legacy = {
    SHITFIND_ENDPOINT: 'https://wrong.example/v1/feedback',
    SHITFIND_PROJECT_KEY: 'pk_file',
    SHITFIND_POW_DIFFICULTY: '12',
  }
  if (source === 'file')
    await writeFile(
      join(dir, 'shitfind.env'),
      Object.entries(legacy)
        .map((pair) => pair.join('='))
        .join('\n'),
    )
  else for (const [name, value] of Object.entries(legacy)) vi.stubEnv(name, value)
  service = await Feedback.open(dir, '1.2.3')
  const { preview } = await web(draft)
  await web({ action: 'send', draft: preview!.draft })
  expect(received).toMatchObject([{ path: projectPath(), body: preview!.json, key: undefined }])
  expect(received[0]!.body).not.toContain('pk_file')
})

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

it('keeps the reviewed bytes for a manual retry and uses the project proof settings', async () => {
  const { preview } = await web(draft)
  const send = { action: 'send', draft: preview!.draft } as const
  codes.push(400)
  await expect(web(send)).rejects.toThrow('格式无效')
  await web(send)
  expect(received.map((r) => r.body)).toEqual([preview!.json, preview!.json])
  for (const { body, nonce } of received) {
    expect(nonce !== undefined).toBe(feedbackProject.difficulty > 0)
    if (nonce === undefined) continue
    expect(nonce).toMatch(/^\d+:\d+$/)
    const proof = createHash('sha256')
      .update(feedbackProject.uuid + ':' + nonce + ':')
      .update(body)
      .digest()
    expect(Math.clz32(proof.readUInt32BE())).toBeGreaterThanOrEqual(feedbackProject.difficulty)
  }
})

it('matches the Shitfind v16 proof vector for the exact submitted bytes and project UUID', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(30000000 * 60000)
  const project = { uuid: '0198f2bd-4f61-8a71-9202-527200c2d386', difficulty: 14 } as const
  const body = '{"message":"integration check","is_test":true}'
  await submitFeedback(project, body, new AbortController().signal)
  expect(received).toEqual([{ path: '/v1/feedback/' + project.uuid, body, key: undefined, nonce: '30000000:8789' }])
})

it('omits proof and project headers for a zero difficulty project', async () => {
  const body = '{"message":"接入自检","is_test":true}'
  await submitFeedback({ ...feedbackProject, difficulty: 0 }, body, new AbortController().signal)
  expect(received).toEqual([{ path: projectPath(), body, key: undefined, nonce: undefined }])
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

it('keeps anonymous counting separate from diagnostics and private to desktop settings', async () => {
  service.close()
  const origin = 'https://counts.example'
  service = await Feedback.open(dir, '1.2.3', { origin, launch: true })
  expect((await web({ action: 'info' })).activity).toBeUndefined()
  const grant = { action: 'activity', choices: { funnel: true, usage: false } } as const
  await expect(web(grant)).rejects.toMatchObject({ code: 'forbidden' })
  expect((await service.desktop({ action: 'info' })).activity).toEqual({ origin, usage: null, funnel: null })
  expect(await service.desktop(grant)).toMatchObject({ enabled: null, activity: { usage: false, funnel: true } })
  expect(received).toHaveLength(0)
})
