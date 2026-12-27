import type { Actor } from '@picreation/core'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { dispatching, unused } from '../fixtures/dispatching'
import { agent } from '../mcp/testing'
import { ROLES } from '../shared/auth'
import { MAX_TEXT } from './dispatcher'
import { registerGeneral } from './general'

const name = 'A "quoted" line\n𠜎'.repeat(2_200)
const list = { id: 'listProjects', args: [] }
const missing = { id: 'unknown', args: [] }

async function project() {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-batch-pages-'))
  const { registry, dispatcher, session, stop } = await dispatching(dir)
  onTestFinished(async () => {
    await session.close()
    await rm(dir, { recursive: true, force: true })
  })
  let requests = 0
  registerGeneral(registry, async ({ id }) => {
    if (id !== list.id) return unused()
    requests++
    return [{ key: 'project-id', name, apiKey: 'private-key', detail: 'Bearer private-text' }]
  })
  const call = (tool: string, args: object, actor: Actor = 'external:a1', principal = agent([...ROLES.owner])) =>
    dispatcher.call(tool, args, { actor, signal: stop.signal, progress: unused }, { audience: 'mcp', tier: 'run', principal, admin: true })
  return { call, session, requests: () => requests }
}

const page = (handle: string, chunk = 0) => ({ reads: [{ id: 'batch', args: { handle }, chunk }] })

it('keeps the failure and every line status in view and pages the complete redacted answers without running the batch again', async () => {
  const { call, requests, session } = await project()
  const note = { id: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: 'Once' } } }
  const key = { id: 'saveCredential', args: ['example.platform', 'key', 'private-input'] }
  const result = await call('do_actions', { lines: [note, list, key, missing, note] })
  expect(result.isError).toBe(true)
  expect(result.text.length).toBeLessThanOrEqual(MAX_TEXT)
  const summary = JSON.parse(result.text)
  expect(summary).toMatchObject({
    failedLine: 4,
    reason: expect.stringContaining('find_action'),
    statuses: ['done', 'done', 'waiting', 'failed', 'skipped'],
    read_app: { reads: [{ id: 'batch', args: { handle: expect.any(String) } }] },
  })
  const first = await call('read_app', summary.read_app)
  expect(await call('read_app', page(summary.handle))).toEqual(first)
  let part = first
  let json = ''
  for (;;) {
    expect(part.text.length).toBeLessThanOrEqual(MAX_TEXT)
    const { chunk, nextChunk } = JSON.parse(part.text).reads[0]
    json += chunk
    if (nextChunk === undefined) break
    expect(nextChunk).toBe(json.length)
    part = await call('read_app', { reads: [{ id: 'batch', args: { handle: summary.handle, chunk: 0 }, chunk: nextChunk }] })
  }
  expect(json).not.toContain('private-')
  expect(JSON.parse(json)).toMatchObject([
    { id: note.id, status: 'done', result: { id: expect.any(String) } },
    { id: list.id, status: 'done', result: [{ name, key: 'project-id', apiKey: true, detail: 'Bearer ••••' }] },
    { id: key.id, status: 'waiting' },
    { id: missing.id, status: 'failed', reason: summary.reason },
    { id: note.id, status: 'skipped', reason: 'Line 4 failed.' },
  ])
  expect(requests()).toBe(1)
  expect(Object.values(session.bus.document.nodes).filter((node) => node.params.name === 'Once')).toHaveLength(1)
})

it('does not hand out saved pages across actors, projects or withdrawn rights, or treat the handle as an action', async () => {
  const { call } = await project()
  const other = await project()
  const result = await call('do_actions', { lines: [list] })
  expect(result.isError).toBeUndefined()
  const { handle } = JSON.parse(result.text)
  const read = page(handle)
  expect((await call('read_app', read, 'external:a2')).isError).toBe(true)
  expect((await other.call('read_app', read)).isError).toBe(true)
  expect((await call('read_app', read, 'external:a1', agent(['view']))).isError).toBe(true)
  expect((await call('read_app', page(handle, 1e8))).isError).toBe(true)
  expect((await call('read_app', read)).isError).toBeUndefined()
  const rejected = await call('do_actions', { lines: [{ id: 'batch', args: { handle } }] })
  expect(JSON.parse(rejected.text)).toMatchObject([{ status: 'failed' }])
})

it('keeps the ordered status ranges even when thousands of skipped lines alone exceed the text limit', async () => {
  const { call } = await project()
  const result = await call('do_actions', { lines: [missing, ...Array.from({ length: 4_000 }, () => list)] })
  expect(result.text.length).toBeLessThanOrEqual(MAX_TEXT)
  expect(JSON.parse(result.text)).toMatchObject({
    failedLine: 1,
    statusRuns: [
      { status: 'failed', throughLine: 1 },
      { status: 'skipped', throughLine: 4_001 },
    ],
  })
})
