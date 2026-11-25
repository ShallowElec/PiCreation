import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DownloadInfo } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Downloads } from './downloads'

const CHUNK = 8
const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
const sha256 = createHash('sha256').update(content).digest('hex')
let dir: string
let server: Server
let base: string
/** While set, every chunk after the first waits until `release`. */
let hold = false
let held: (() => void)[] = []
/** Each request: its URL as the server got it, its range and its Authorization header. */
let seen: { url: string; range: string; auth?: string }[] = []

const release = () => {
  hold = false
  for (const respond of held.splice(0)) respond()
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-downloads-'))
  hold = false
  held = []
  seen = []
  server = createServer((request, response) => {
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? '')!.map(Number) as [number, number, number]
    seen.push({
      url: request.url ?? '',
      range: `${start}-${end}`,
      ...(request.headers.authorization ? { auth: request.headers.authorization } : {}),
    })
    const respond = () => {
      response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${content.length}` })
      response.end(content.subarray(start, end + 1))
    }
    if (hold && start > 0) held.push(respond)
    else respond()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  release()
  server.closeAllConnections()
  server.close()
  await rm(dir, { recursive: true, force: true })
})

/** A queue kept in `dir`, and a way to wait until its list says something. */
async function open() {
  const waits: { test(list: DownloadInfo[]): boolean; resolve(): void }[] = []
  const queue = new Downloads(
    join(dir, 'downloads.json'),
    {
      changed: (list) => {
        for (const w of waits.filter((w) => w.test(list))) {
          waits.splice(waits.indexOf(w), 1)
          w.resolve()
        }
      },
      finished: async () => {},
      error: (message) => {
        throw new Error(message)
      },
    },
    { chunk: CHUNK },
  )
  await queue.load()
  const until = (test: (list: DownloadInfo[]) => boolean) =>
    test(queue.list()) ? Promise.resolve() : new Promise<void>((resolve) => waits.push({ test, resolve }))
  return { queue, until }
}

const request = (name: string, rest: Partial<{ sha256: string; priority: number; headers: Record<string, string> }> = {}) => ({
  urls: [`${base}/${name}`],
  file: join(dir, name),
  name,
  size: content.length,
  ...rest,
})

describe('Downloads', () => {
  it('carries on after a restart from the chunks it already had', async () => {
    hold = true
    const first = await open()
    const id = first.queue.add('test', request('model.safetensors', { sha256 }))
    await vi.waitFor(async () =>
      expect(JSON.parse(await readFile(join(dir, 'model.safetensors.part.json'), 'utf8'))).toMatchObject({ done: [0] }),
    )
    await first.queue.close()
    release()
    const second = await open()
    await second.queue.finished(id)
    expect(await readFile(join(dir, 'model.safetensors'))).toEqual(content)
    expect(seen.filter((s) => s.range === '0-7')).toHaveLength(1)
  })

  it('keeps what a paused download has and finishes it when resumed', async () => {
    hold = true
    const { queue, until } = await open()
    const id = queue.add('test', request('vae.safetensors'))
    await until((list) => list[0]!.bytes >= CHUNK)
    queue.pause(id)
    await until((list) => list[0]!.state === 'paused')
    release()
    queue.resume(id)
    await queue.finished(id)
    expect(await readFile(join(dir, 'vae.safetensors'))).toEqual(content)
  })

  it('deletes what a cancelled download had, and says so to whoever waits for it', async () => {
    hold = true
    const { queue, until } = await open()
    const id = queue.add('test', request('lora.safetensors'))
    await until((list) => list[0]!.bytes >= CHUNK)
    const waiting = queue.finished(id)
    await queue.cancel(id)
    await expect(waiting).rejects.toThrow()
    expect(queue.list()[0]!.state).toBe('cancelled')
    await expect(stat(join(dir, 'lora.safetensors.part'))).rejects.toThrow()
  })

  it('fails a download whose checksum is wrong, saying why', async () => {
    const { queue } = await open()
    const id = queue.add('test', request('bad.safetensors', { sha256: 'f'.repeat(64) }))
    await expect(queue.finished(id)).rejects.toThrow('SHA-256')
    expect(queue.list()[0]).toMatchObject({ state: 'failed', problem: expect.stringContaining('SHA-256') })
  })

  it('starts the download of the highest priority next, and equal ones in the order asked', async () => {
    hold = true
    const { queue, until } = await open()
    queue.limit(1, 0)
    const ids = [queue.add('test', request('a')), queue.add('test', request('b')), queue.add('test', request('c', { priority: 5 }))]
    await until((list) => list[0]!.bytes >= CHUNK)
    release()
    for (const id of ids) await queue.finished(id)
    expect([...new Set(seen.map((s) => s.url))]).toEqual(['/a', '/c', '/b'])
  })

  it('sends a request’s headers with every request but never shows them', async () => {
    const { queue } = await open()
    const id = queue.add('test', request('private', { headers: { authorization: 'Bearer secret' } }))
    await queue.finished(id)
    expect(seen.every((s) => s.auth === 'Bearer secret')).toBe(true)
    expect(JSON.stringify(queue.list())).not.toContain('secret')
  })

  it.each([
    ['forgets', 'is done', sha256, false],
    ['keeps', 'failed, to be resumed,', '0'.repeat(64), true],
  ])('%s a request’s headers once the download %s', async (_, _ended, checksum, kept) => {
    const { queue } = await open()
    const id = queue.add('test', request('private', { sha256: checksum, headers: { cookie: 'session=secret' } }))
    await queue.finished(id).catch(() => undefined)
    await queue.close()
    expect((await readFile(join(dir, 'downloads.json'), 'utf8')).includes('secret')).toBe(kept)
  })
})
