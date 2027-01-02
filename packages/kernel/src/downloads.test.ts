import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DownloadInfo, ModelKind } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HttpError } from './download'
import { Downloads, requestSchema, within, type QueueEvents } from './downloads'
import { compile, type MirrorSettings } from './net/mirrors'
import { Net, type Progress, type Served } from './net/service'

const CHUNK = 8
const content = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz')
const sha256 = createHash('sha256').update(content).digest('hex')
let dir: string
let server: Server
let base: string
/** While set, every chunk after the first waits until `release`. */
let hold = false
/** While set, every chunk after the first sends its first half, then waits for `release` to send the rest. */
let halfway = false
/** The bytes of the file the server sent, over every request. */
let sent = 0
let held: (() => void)[] = []
/** While set, the mirror serves other bytes than the origin, as a mirror with a stale or broken copy does. */
let corrupt = false
/** Each request: its URL as the server got it, its range and its Authorization header. */
let seen: { url: string; range: string; auth?: string }[] = []
/** Every queue a test opened, closed before its folder is deleted: a queue still saving would write into a gone folder. */
let queues: Downloads[] = []

const release = () => {
  hold = false
  for (const respond of held.splice(0)) respond()
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-downloads-'))
  hold = false
  halfway = false
  sent = 0
  held = []
  corrupt = false
  seen = []
  queues = []
  server = createServer((request, response) => {
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(request.headers.range ?? '')!.map(Number) as [number, number, number]
    seen.push({
      url: request.url ?? '',
      range: `${start}-${end}`,
      ...(request.headers.authorization ? { auth: request.headers.authorization } : {}),
    })
    const respond = () => {
      response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${content.length}` })
      const bytes = content.subarray(start, end + 1)
      sent += bytes.length
      response.end(corrupt && request.url?.startsWith('/mirror/') ? Buffer.from(bytes).reverse() : bytes)
    }
    if (halfway && start > 0) {
      const half = Math.ceil((end + 1 - start) / 2)
      response.writeHead(206, { 'content-range': `bytes ${start}-${end}/${content.length}` })
      response.write(content.subarray(start, start + half))
      sent += half
      held.push(() => {
        sent += end + 1 - start - half
        response.end(content.subarray(start + half, end + 1))
      })
    } else if (hold && start > 0) held.push(respond)
    else respond()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => {
  release()
  await Promise.all(queues.map((queue) => queue.close()))
  server.closeAllConnections()
  server.close()
  await rm(dir, { recursive: true, force: true })
})

/** Rules by which the test server's `/mirror/<path>` is a mirror, named 镜像, of `<path>`. */
const mirrorRules = () =>
  compile([
    {
      plugin: 'test',
      file: {
        schemaVersion: 1,
        upstreams: [{ id: 'site', name: 'Site', match: [`${base}/{path*}`] }],
        mirrors: [
          {
            id: 'm',
            name: '镜像',
            upstream: 'site',
            rewrite: [{ from: `${base}/{path*}`, to: `${base}/mirror/{path*}`, example: { from: '', to: '' } }],
            exact: true,
            partial: false,
            index: true,
          },
        ],
      },
    },
  ])

/**
 * A queue kept in `dir`, through the mirrors `settings` choose (none by default), that keeps the folder `kept` however
 * empty, and a way to wait until its list says something; `served` collects who served each finished download,
 * `deleted` each done file a cancel deleted. `hashed` stands for the model library's hashes.
 */
async function open(
  settings: MirrorSettings = { mirrors: 'off', picks: {} },
  kept?: string,
  hashed?: QueueEvents['hashed'],
  now?: () => number,
) {
  const waits: { test(list: DownloadInfo[]): boolean; resolve(): void }[] = []
  const served: (Served | undefined)[] = []
  const deleted: string[] = []
  const asked: [id: string, queued: boolean][] = []
  const rules = mirrorRules()
  const net = new Net({
    rules: async () => rules,
    settings: () => ({ proxy: '', bandwidth: 0, parallel: 2, ...settings }),
    error: () => {},
  })
  const queue = new Downloads(
    join(dir, 'downloads.json'),
    {
      changed: (list) => {
        for (const w of waits.filter((w) => w.test(list))) {
          waits.splice(waits.indexOf(w), 1)
          w.resolve()
        }
      },
      finished: async (_, by) => {
        served.push(by)
      },
      deleted: (file) => deleted.push(file),
      asked: (id, queued) => asked.push([id, queued]),
      kept: (folder) => folder === kept,
      ...(hashed ? { hashed } : {}),
      error: (what, error) => {
        throw new Error(what, { cause: error })
      },
    },
    net,
    { chunk: CHUNK, ...(now ? { now } : {}) },
  )
  queues.push(queue)
  await queue.load()
  const until = (test: (list: DownloadInfo[]) => boolean) =>
    test(queue.list()) ? Promise.resolve() : new Promise<void>((resolve) => waits.push({ test, resolve }))
  return { queue, until, served, deleted, asked }
}

const viaMirror: MirrorSettings = { mirrors: 'auto', picks: { site: 'm' } }

const request = (
  name: string,
  rest: Partial<{ sha256: string; priority: number; headers: Record<string, Record<string, string>>; account: string }> = {},
) => ({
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

  it('a starter retry cannot withdraw another window’s cancellation, even when the file was already failed', async () => {
    const starter = 'engine/plan'
    const file = { ...request('stopped'), id: 'd', owner: 'engine', starter, state: 'failed', bytes: 8, order: 1, priority: 0 }
    await writeFile(join(dir, 'downloads.json'), JSON.stringify([file]))
    const { queue } = await open()
    queue.limit(0)
    await queue.cancelSoon(file.id)
    expect(() => queue.resume(file.id, starter)).toThrow('已取消')
    expect(() => queue.add(file.owner, request('stopped'))).toThrow('已取消')
    expect(queue.groups(dir)).toMatchObject([{ id: file.id, cancelPending: true, bytes: 8 }])
    queue.undoCancelSoon(file.id)
    expect(() => queue.resume(file.id, 'engine/other')).toThrow('状态已变化')
    queue.resume(file.id, starter)
    expect(queue.groups(dir)).toMatchObject([{ id: file.id, state: 'queued', bytes: 8 }])
    expect(() => queue.resume(file.id, starter)).toThrow('状态已变化')
  })

  it.each(['paused', 'cancelled'] as const)('a failed starter retry does not resume a group with a %s file', async (state) => {
    const group = { id: 'g', name: 'Model' }
    const starter = 'engine/plan'
    const saved = ['failed', state].map((phase, order) => ({
      ...request(phase),
      id: phase,
      owner: 'engine',
      group,
      starter,
      state: phase,
      bytes: 2,
      order,
      priority: 0,
    }))
    await writeFile(join(dir, 'downloads.json'), JSON.stringify(saved))
    const { queue } = await open()
    queue.limit(0)
    expect(() => queue.resume('failed', starter)).toThrow('已暂停或取消')
    expect(queue.list().map((d) => d.state)).toEqual(['failed', state])
  })

  it('keeps a running download’s partial file when its cancellation is undone before it settles', async () => {
    hold = true
    const { queue, until } = await open()
    const id = queue.add('test', request('undo.safetensors'))
    await until((list) => list[0]!.bytes >= CHUNK)
    await queue.cancelSoon(id)
    await until((list) => list[0]!.state === 'paused')
    await expect(stat(join(dir, 'undo.safetensors.part'))).resolves.toBeDefined()
    queue.undoCancelSoon(id)
    release()
    await queue.finished(id)
    expect(await readFile(join(dir, 'undo.safetensors'))).toEqual(content)
  })

  it.each([
    ['before its cancellation becomes final', false],
    ['after its cancellation becomes final', true],
  ])('waits for a grace-cancelled transfer to settle before a later shared request resumes it %s', async (_, final) => {
    let starts = 0
    let settleFirst!: () => void
    const download = (_: unknown, signal: AbortSignal) =>
      new Promise<Served>((_, reject) => {
        starts += 1
        if (starts === 1) signal.addEventListener('abort', () => (settleFirst = () => reject(new Error('stopped'))))
        else signal.addEventListener('abort', () => reject(new Error('stopped')))
      })
    const queue = new Downloads(
      join(dir, 'downloads.json'),
      {
        changed() {},
        finished: async () => {},
        error: (what, error) => {
          throw new Error(what, { cause: error })
        },
      },
      { download },
    )
    queues.push(queue)
    await queue.load()
    const first = queue.add('one', { ...request('late.safetensors'), group: { id: 'first', name: 'First' } })
    await vi.waitFor(() => expect(starts).toBe(1))
    await queue.cancelSoon(first)
    expect(queue.add('two', { ...request('late.safetensors'), group: { id: 'second', name: 'Second' } })).toBe(first)
    expect(starts).toBe(1)
    if (final) await queue.cancel(first)
    settleFirst()
    await vi.waitFor(() => expect(starts).toBe(2))
  })

  it('cancels a queued download when its cancellation grace expires', async () => {
    vi.useFakeTimers()
    try {
      const { queue, until } = await open()
      queue.limit(0)
      const id = queue.add('test', request('expires.safetensors'))
      await writeFile(join(dir, 'expires.safetensors.part'), 'partial')
      await queue.cancelSoon(id)
      expect(queue.list()[0]!.state).toBe('paused')
      const published: (true | undefined)[] = []
      const final = until(([file]) => {
        if (file?.state !== 'cancelled') return false
        published.push(queue.groups(dir)[0]?.cancelPending)
        return true
      })
      await vi.advanceTimersByTimeAsync(7_999)
      expect(queue.groups(dir)[0]?.cancelPending).toBe(true)
      await vi.advanceTimersByTimeAsync(1)
      await final
      expect(published).toEqual([undefined])
      await expect(queue.finished(id)).rejects.toThrow()
      expect(queue.list()[0]!.state).toBe('cancelled')
      await expect(stat(join(dir, 'expires.safetensors.part'))).rejects.toThrow()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels an expired grace after restarting without resuming its partial download', async () => {
    let now = 1_000_000
    hold = true
    const first = await open(undefined, undefined, undefined, () => now)
    const id = first.queue.add('test', request('restart.safetensors'))
    await first.until((list) => list[0]!.bytes >= CHUNK)
    await first.queue.cancelSoon(id)
    await first.queue.close()
    now += 8_000
    const second = await open(undefined, undefined, undefined, () => now)
    await expect(second.queue.finished(id)).rejects.toThrow()
    expect(second.queue.list()[0]!.state).toBe('cancelled')
    await expect(stat(join(dir, 'restart.safetensors.part'))).rejects.toThrow()
    expect(seen.filter((request) => request.range === '8-15')).toHaveLength(1)
  })

  it('lets a shared file continue for the other download when the first grace expires', async () => {
    const first = { id: 'first', name: 'First' }
    const second = { id: 'second', name: 'Second' }
    let queue!: Downloads
    let id!: string
    vi.useFakeTimers()
    try {
      ;({ queue } = await open())
      queue.limit(0)
      id = queue.add('one', { ...request('shared.safetensors'), group: first })
      expect(queue.add('two', { ...request('shared.safetensors'), group: second })).toBe(id)
      await queue.cancelSoon(id)
      await vi.advanceTimersByTimeAsync(8_000)
      await vi.advanceTimersByTimeAsync(0)
      expect(queue.groups(dir)).toMatchObject([{ name: 'Second', state: 'queued' }])
    } finally {
      vi.useRealTimers()
    }
    queue.limit(1)
    await queue.finished(id)
  })

  it('keeps the bytes of the chunks under way when paused, so the resumed download fetches none of them again', async () => {
    halfway = true
    const { queue, until } = await open()
    const id = queue.add('test', request('model.safetensors', { sha256 }))
    // The first chunk whole, then the first half of each of the three after it.
    await until((list) => list[0]!.bytes === CHUNK + 3 * (CHUNK / 2))
    queue.pause(id)
    await until((list) => list[0]!.state === 'paused')
    halfway = false
    queue.resume(id)
    await queue.finished(id)
    expect(sent).toBe(content.length)
    expect(await readFile(join(dir, 'model.safetensors'))).toEqual(content)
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
    await expect(queue.finished(id)).rejects.toThrow('校验失败')
    expect(queue.list()[0]).toMatchObject({ state: 'failed', problem: expect.stringContaining('校验失败') })
  })

  it('retries only the discarded file of a starter after verification, keeping the completed sibling and its bytes', async () => {
    const { queue } = await open(viaMirror)
    const group = { id: 'g', name: 'Model' }
    const starter = 'engine/plan'
    const good = queue.add('test', { ...request('good', { sha256 }), group })
    await queue.finished(good)
    corrupt = true
    const bad = queue.add('test', { ...request('bad', { sha256 }), group })
    queue.forStarter([good, bad], starter)
    await expect(queue.finished(bad)).rejects.toThrow('校验失败')
    expect(queue.groups(dir)).toMatchObject([
      { state: 'failed', bytes: content.length, size: 2 * content.length, parts: [{ bytes: content.length }, { bytes: 0 }] },
    ])
    seen = []
    queue.resume(good, starter)
    await queue.finished(bad)
    expect(new Set(seen.map((s) => s.url))).toEqual(new Set(['/bad']))
    expect(await readFile(join(dir, 'good'))).toEqual(content)
    expect(await readFile(join(dir, 'bad'))).toEqual(content)
  })

  it('starts the download of the highest priority next, and equal ones in the order asked', async () => {
    hold = true
    const { queue, until } = await open()
    queue.limit(1)
    const ids = [queue.add('test', request('a')), queue.add('test', request('b')), queue.add('test', request('c', { priority: 5 }))]
    await until((list) => list[0]!.bytes >= CHUNK)
    release()
    for (const id of ids) await queue.finished(id)
    expect([...new Set(seen.map((s) => s.url))]).toEqual(['/a', '/c', '/b'])
  })

  it('sends a request’s headers with every request but never shows them', async () => {
    const { queue } = await open()
    const id = queue.add('test', request('private', { headers: { [base]: { authorization: 'Bearer secret' } } }))
    await queue.finished(id)
    expect(seen.every((s) => s.auth === 'Bearer secret')).toBe(true)
    expect(JSON.stringify(queue.list())).not.toContain('secret')
  })

  it.each<[string, string, boolean]>([
    ['done', sha256, false],
    ['cancelled', sha256, false],
    ['failed', 'f'.repeat(64), true],
  ])('drops a download’s headers once it is done or cancelled and keeps them when it failed (%s)', async (state, checksum, kept) => {
    hold = state === 'cancelled'
    const { queue, until } = await open()
    const id = queue.add('test', request('private', { sha256: checksum, headers: { [base]: { cookie: 'session=secret' } } }))
    if (state === 'cancelled') {
      await until((list) => list[0]!.bytes >= CHUNK)
      await queue.cancel(id)
    }
    await queue.finished(id).catch(() => undefined)
    expect(queue.list()[0]!.state).toBe(state)
    await queue.close()
    expect((await readFile(join(dir, 'downloads.json'), 'utf8')).includes('session=secret')).toBe(kept)
  })

  it('forgets the headers of one owner’s downloads that carry one person’s login, so that one starts again without them', async () => {
    hold = true
    const { queue, until } = await open()
    queue.limit(3)
    const signed = (account: string) => ({ headers: { [base]: { authorization: 'Bearer secret' } }, account })
    const mine = queue.add('site:a', request('mine', signed('ann')))
    const another = queue.add('site:a', request('another', signed('bob')))
    const theirs = queue.add('site:b', request('theirs', signed('ann')))
    await until((list) => list.every((d) => d.bytes >= CHUNK))
    await queue.forget('site:a', 'ann')
    release()
    await Promise.all([queue.finished(mine), queue.finished(another), queue.finished(theirs)])
    expect(seen.some((s) => s.url === '/mine' && !s.auth)).toBe(true)
    expect(seen.filter((s) => s.url !== '/mine').every((s) => s.auth === 'Bearer secret')).toBe(true)
  })

  it.each<[string, Buffer, string, boolean, number]>([
    ['takes a file of the hash the library holds as done, without reading it', Buffer.from(content).reverse(), sha256, false, 0],
    [
      'reads a file changed since the library hashed it, fetching it again when its bytes are others',
      Buffer.from(content).reverse(),
      sha256,
      true,
      content.length,
    ],
    ['fetches a file of another hash the library holds again, without reading it', content, 'f'.repeat(64), false, content.length],
  ])('%s', async (_, bytes, held, changed, fetched) => {
    // Bytes of the same size as those asked for: only reading them tells them from those asked for.
    const file = join(dir, 'part.safetensors')
    await writeFile(file, bytes)
    const at = await stat(file)
    if (changed) await utimes(file, at.atime, new Date(at.mtimeMs + 60_000))
    const { queue } = await open(undefined, undefined, (path, { size, modified }) =>
      path === file && size === at.size && modified === at.mtimeMs ? held : undefined,
    )
    await queue.finished(queue.add('test', request('part.safetensors', { sha256 })))
    expect(sent).toBe(fetched)
  })

  it('cancels all of a model folder’s files when one is, deleting those it downloaded and leaving one it found', async () => {
    const { queue, until } = await open()
    const folder = join(dir, 'pipe')
    const member = (name: string) => ({ ...request(`pipe/${name}`), folder })
    await queue.finished(queue.add('test', member('index.json')))
    await writeFile(join(folder, 'found.safetensors'), content)
    await queue.finished(queue.add('test', member('found.safetensors')))
    hold = true
    const running = queue.add('test', member('weights.safetensors'))
    await until((list) => list.some((d) => d.id === running && d.bytes >= CHUNK))
    await queue.cancel(running)
    await until((list) => list.every((d) => d.state !== 'running'))
    expect(queue.list().map((d) => d.state)).toEqual(['cancelled', 'done', 'cancelled'])
    expect(queue.pending(folder)).toBe(true)
    expect((await readdir(folder)).sort()).toEqual(['found.safetensors'])
  })

  it('keeps a model folder’s files in the list while one of them failed, so the folder does not count as whole', async () => {
    const { queue } = await open()
    const folder = join(dir, 'pipe')
    const member = (name: string, checksum = sha256) => ({ ...request(`pipe/${name}`, { sha256: checksum }), folder })
    await queue.finished(queue.add('test', member('index.json')))
    await queue.finished(queue.add('test', member('bad.safetensors', 'f'.repeat(64)))).catch(() => undefined)
    queue.clear()
    expect(queue.list().map((d) => d.state)).toEqual(['done', 'failed'])
    expect(queue.pending(folder)).toBe(true)
  })

  it('tells who asks for a file from who asks for one under way, and names the files a cancel takes along', async () => {
    const { queue, asked } = await open()
    queue.limit(0)
    const member = (name: string) => ({ ...request(`pipe/${name}`), folder: join(dir, 'pipe') })
    const [a, b] = [queue.add('test', member('a')), queue.add('test', member('b'))]
    queue.add('test', member('a'))
    expect(asked).toEqual([
      [a, true],
      [b, true],
      [a, false],
    ])
    expect(queue.filesOf(a)).toEqual([a, b])
  })

  it('makes a file under way one of the files of a model folder asked for after it', async () => {
    hold = true
    const { queue, until } = await open()
    const folder = join(dir, 'pipe')
    const alone = queue.add('test', request('pipe/weights.safetensors'))
    await until((list) => list[0]!.bytes >= CHUNK)
    expect(queue.add('test', { ...request('pipe/weights.safetensors'), folder })).toBe(alone)
    expect(queue.pending(folder)).toBe(true)
    release()
    await queue.finished(alone)
    expect(queue.pending(folder)).toBe(false)
  })

  it('counts the files still to come into a folder as one model each, a model folder’s files as one', async () => {
    const { queue } = await open()
    queue.limit(0)
    const folder = join(dir, 'models/pipe')
    queue.add('test', { ...request('models/pipe/index.json'), folder })
    queue.add('test', { ...request('models/pipe/unet.safetensors'), folder, model: { kind: 'model' } })
    queue.add('test', request('models/film.safetensors'))
    queue.add('test', request('elsewhere.safetensors'))
    expect(queue.incoming(join(dir, 'models'))).toEqual([
      { path: folder, name: 'models/pipe/index.json', kind: 'model', bytes: 0, size: 2 * content.length },
      { path: join(dir, 'models/film.safetensors'), name: 'models/film.safetensors', bytes: 0, size: content.length },
    ])
  })

  it('has saved a download cancelled while the queue closes by the time close resolves', async () => {
    const first = await open()
    first.queue.limit(0)
    const id = first.queue.add('test', request('vae.safetensors'))
    first.queue.pause(id)
    await first.queue.close()
    const { queue } = await open()
    const cancelled = queue.cancel(id)
    await queue.close()
    expect(JSON.parse(await readFile(join(dir, 'downloads.json'), 'utf8'))).toMatchObject([{ id, state: 'cancelled' }])
    await cancelled
  })

  it('keeps only canonical URLs, so a download resumed after a restart takes the mirrors of then', async () => {
    hold = true
    const first = await open(viaMirror)
    const id = first.queue.add('test', request('model.safetensors', { sha256 }))
    await vi.waitFor(async () =>
      expect(JSON.parse(await readFile(join(dir, 'model.safetensors.part.json'), 'utf8'))).toMatchObject({ done: [0] }),
    )
    await first.queue.close()
    expect(seen[0]?.url).toBe('/mirror/model.safetensors')
    expect(await readFile(join(dir, 'downloads.json'), 'utf8')).not.toContain('/mirror/')
    seen = []
    release()
    const second = await open()
    await second.queue.finished(id)
    expect(await readFile(join(dir, 'model.safetensors'))).toEqual(content)
    expect(new Set(seen.map((s) => s.url))).toEqual(new Set(['/model.safetensors']))
  })

  it('tells who served a finished download', async () => {
    const { queue, served } = await open(viaMirror)
    await queue.finished(queue.add('test', request('vae.safetensors')))
    expect(served).toEqual([{ url: `${base}/mirror/vae.safetensors`, mirror: { id: 'm', name: '镜像' } }])
  })

  it('names the mirror a running download comes from', async () => {
    hold = true
    const { queue, until } = await open(viaMirror)
    const id = queue.add('test', request('lora.safetensors'))
    await until((list) => list[0]!.bytes >= CHUNK)
    expect(queue.list()[0]).toMatchObject({ state: 'running', via: '镜像' })
    release()
    await queue.finished(id)
  })
})

describe('Downloads as pages see them', () => {
  /** `group` is the id of the group, which every one names M. */
  type Asked = { owner?: string; name: string; group?: string; folder?: string }
  const M = { id: 'm', name: 'M' }

  it.each<[string, Asked[], [string, string[]][]]>([
    [
      'a plugin’s files of one group are one download',
      [
        { name: 'a', group: '1' },
        { name: 'b', group: '1' },
      ],
      [['M', ['a', 'b']]],
    ],
    [
      'two groups of one name, such as two sets of parts of one model, are two downloads',
      [
        { name: 'a', group: '1' },
        { name: 'b', group: '2' },
      ],
      [
        ['M', ['a']],
        ['M', ['b']],
      ],
    ],
    [
      'files of no group are one download each',
      [{ name: 'a' }, { name: 'b' }],
      [
        ['a', ['a']],
        ['b', ['b']],
      ],
    ],
    [
      'two plugins’ groups of one id are two downloads',
      [
        { name: 'a', group: '1' },
        { owner: 'other', name: 'b', group: '1' },
      ],
      [
        ['M', ['a']],
        ['M', ['b']],
      ],
    ],
    [
      'a model folder’s files are one download, apart from another folder’s of the same name',
      [
        { name: 'a', group: '1', folder: 'one' },
        { name: 'b', group: '1', folder: 'one' },
        { name: 'c', group: '1', folder: 'two' },
      ],
      [
        ['M', ['a', 'b']],
        ['M', ['c']],
      ],
    ],
  ])('%s', async (_, asked, downloads) => {
    const { queue } = await open()
    queue.limit(0)
    for (const { owner = 'test', name, group, folder } of asked)
      queue.add(owner, {
        ...request(name),
        ...(group ? { group: { id: group, name: 'M' } } : {}),
        ...(folder ? { folder: join(dir, folder) } : {}),
      })
    expect(queue.groups(dir).map((g) => [g.name, g.parts.map((p) => p.name)])).toEqual(downloads)
  })

  it.each<[string, [string, ModelKind?][], string, ModelKind?]>([
    [
      'its model, wherever that was asked',
      [
        ['vae', 'vae'],
        ['model', 'model'],
        ['encoder', 'text-encoder'],
      ],
      'model',
      'model',
    ],
    ['else the part asked last, as what a model needs is asked before it', [['vae', 'vae'], ['weights']], 'weights'],
  ])('says what a download in parts is and where it went by the part it is named after: %s', async (_, asked, path, kind) => {
    const { queue } = await open()
    queue.limit(0)
    for (const [name, k] of asked) queue.add('test', { ...request(name), group: M, ...(k ? { model: { kind: k } } : {}) })
    const [group] = queue.groups(dir)
    expect([group!.path, group!.kind]).toEqual([join(dir, path), kind])
  })

  it('says which model site page a download in parts was asked for from', async () => {
    const { queue } = await open()
    queue.limit(0)
    const page = 'https://huggingface.co/stabilityai/sdxl-turbo'
    queue.add('test', { ...request('vae'), group: M, model: { kind: 'vae' } })
    queue.add('test', { ...request('model'), group: M, model: { kind: 'model', page } })
    expect(queue.groups(dir).map((g) => g.page)).toEqual([page])
  })

  it('says which starter plan a download was queued for, after a restart too, and of no other download', async () => {
    const first = await open()
    first.queue.limit(0)
    const parts = [first.queue.add('test', { ...request('vae'), group: M }), first.queue.add('test', { ...request('model'), group: M })]
    first.queue.add('test', request('other'))
    first.queue.forStarter(parts, 'diffusers/sdxl-turbo')
    await first.queue.close()
    const second = await open()
    second.queue.limit(0)
    expect(second.queue.groups(dir).map((g) => [g.name, g.starter])).toEqual([
      ['M', 'diffusers/sdxl-turbo'],
      ['other', undefined],
    ])
  })

  it.each<[string, (queue: Downloads, ids: [string, string]) => Promise<void>, DownloadInfo['state'][]]>([
    ['pausing one file pauses the other', async (queue, [, b]) => queue.pause(b), ['paused', 'paused']],
    [
      'resuming one file queues the other again',
      async (queue, [a, b]) => {
        queue.pause(a)
        await vi.waitFor(() => expect(queue.list().map((d) => d.state)).toEqual(['paused', 'paused']))
        queue.resume(b)
      },
      ['running', 'queued'],
    ],
    ['cancelling one file cancels the other', (queue, [a]) => queue.cancel(a), ['cancelled', 'cancelled']],
  ])('acts on every file of a download in parts: %s', async (_, act, states) => {
    hold = true
    const { queue, until } = await open()
    queue.limit(1)
    const ids: [string, string] = [queue.add('test', { ...request('a'), group: M }), queue.add('test', { ...request('b'), group: M })]
    await until((list) => list[0]!.bytes >= CHUNK)
    await act(queue, ids)
    await vi.waitFor(() => expect(queue.list().map((d) => d.state)).toEqual(states))
  })

  it('deletes the finished files of a cancelled download in parts, and the folders it made for them', async () => {
    const { queue, until, deleted } = await open()
    const index = queue.add('test', { ...request('repo/model_index.json'), group: M })
    await queue.finished(index)
    await queue.finished(queue.add('test', { ...request('repo/vae/config.json'), group: M }))
    hold = true
    const weights = queue.add('test', { ...request('repo/unet/weights.safetensors'), group: M })
    await until((list) => list.some((d) => d.id === weights && d.bytes >= CHUNK))
    await queue.cancel(index)
    await vi.waitFor(() => expect(queue.list().map((d) => d.state)).toEqual(['cancelled', 'cancelled', 'cancelled']))
    expect(await readdir(dir)).not.toContain('repo')
    expect(deleted.sort()).toEqual([join(dir, 'repo/model_index.json'), join(dir, 'repo/vae/config.json')])
  })

  it('keeps the folder downloads go to when cancelling the first download into it, which made it', async () => {
    const root = join(dir, 'models')
    const { queue, until } = await open(undefined, root)
    hold = true
    const id = queue.add('test', { ...request('models/repo/model.safetensors'), group: M })
    await until((list) => list.some((d) => d.id === id && d.bytes >= CHUNK))
    await queue.cancel(id)
    await vi.waitFor(() => expect(queue.list().map((d) => d.state)).toEqual(['cancelled']))
    expect(await readdir(root)).toEqual([])
  })

  it('leaves a folder a cancelled download did not make, with what else is in it', async () => {
    const { queue, until } = await open()
    await mkdir(join(dir, 'shared'))
    await writeFile(join(dir, 'shared/mine.safetensors'), content)
    const a = queue.add('test', { ...request('shared/a'), group: M })
    await queue.finished(a)
    hold = true
    const b = queue.add('test', { ...request('shared/new/b'), group: M })
    await until((list) => list.some((d) => d.id === b && d.bytes >= CHUNK))
    await queue.cancel(a)
    await vi.waitFor(() => expect(queue.list().map((d) => d.state)).toEqual(['cancelled', 'cancelled']))
    expect(await readdir(join(dir, 'shared'))).toEqual(['mine.safetensors'])
  })

  it.each<[string, 'asked' | 'asked, then done' | 'done, then asked']>([
    ['asked for while it downloads', 'asked'],
    ['asked for while it downloads, and done since', 'asked, then done'],
    ['done while the first still downloads, and asked for after that', 'done, then asked'],
  ])('a file two downloads share, %s, is kept when the first is cancelled, and the second completes with it', async (_, order) => {
    const { queue, until } = await open()
    const first = { id: 'sft', name: 'SFT' }
    const second = { id: 'base', name: 'Base' }
    hold = true
    const shared = queue.add('test', { ...request('encoder'), group: first })
    const ask = () => expect(queue.add('test', { ...request('encoder'), group: second })).toBe(shared)
    if (order !== 'done, then asked') ask()
    if (order !== 'asked') {
      release()
      await queue.finished(shared)
      hold = true
    }
    const own = queue.add('test', { ...request('sft'), group: first })
    await until((list) => list.some((d) => d.id === own && d.bytes >= CHUNK))
    if (order === 'done, then asked') ask()
    const other = queue.add('test', { ...request('base'), group: second })
    await queue.cancel(own)
    release()
    await until((list) => list.some((d) => d.id === own && d.state === 'cancelled'))
    await Promise.all([queue.finished(shared), queue.finished(other)])
    expect(await readFile(join(dir, 'encoder'))).toEqual(content)
    expect(queue.groups(dir).map((g) => [g.name, g.state, g.parts.map((p) => p.name)])).toEqual([
      ['Base', 'done', ['encoder', 'base']],
      ['SFT', 'cancelled', ['sft']],
    ])
  })

  it('restores unique shared requests and withdraws only the plugin and group that asked, even with no primary file', async () => {
    const first = await open()
    first.queue.limit(0)
    const ask = (file: string, group: string, plugin = 'moss') =>
      first.queue.add(plugin, { ...request(file), group: { id: group, name: group } })
    const a = ask('encoder', 'base')
    const b = ask('vae', 'base')
    const joined = first.until((list) => list[0]?.shared?.[0]?.group === 'sft')
    expect(ask('encoder', 'sft')).toBe(a)
    await joined
    expect(ask('encoder', 'sft')).toBe(a)
    expect(ask('vae', 'sft')).toBe(b)
    expect(ask('encoder', 'another')).toBe(a)
    expect(ask('encoder', 'sft', 'foreign')).toBe(a)
    first.queue.pause(a)
    const saved = first.queue.list()
    expect(saved.map((d) => d.shared?.map((r) => r.group))).toEqual([['sft', 'another'], ['sft']])
    const [sft, another] = saved[0]!.shared!
    expect(new Set(saved.flatMap((d) => [d.id, ...d.shared!.map((r) => r.id)])).size).toBe(5)
    expect(() => first.queue.add('foreign', request('unrelated'), sft!.id)).toThrow('下载标识重复')
    expect(() => first.queue.add('foreign', request('unrelated'), a)).toThrow('下载标识重复')
    await first.queue.close()

    const { queue } = await open()
    queue.limit(0)
    expect(queue.list()).toEqual(saved)
    await queue.cancel(sft!.id, { owner: 'foreign', group: 'sft' })
    await queue.cancel(sft!.id, { owner: 'moss', group: 'another' })
    await queue.cancel(a, { owner: 'moss', group: 'sft' })
    expect(queue.list()).toEqual(saved)
    queue.resume(a)
    await queue.cancel(sft!.id, { owner: 'moss', group: 'sft' })
    expect(queue.list().map((d) => [d.state, d.shared])).toEqual([
      ['queued', [another]],
      ['queued', undefined],
    ])
    await queue.cancel(a, { owner: 'moss', group: 'base' })
    expect(queue.list()).toMatchObject([
      { id: a, group: 'another', state: 'queued' },
      { id: b, state: 'cancelled' },
    ])
    // A request in flight before the handoff must not cancel the new owner. The promoted request's own id still works.
    await queue.cancel(a, { owner: 'moss', group: 'base' })
    expect(queue.list()[0]?.group).toBe('another')
    await queue.cancel(another!.id, { owner: 'moss', group: 'another' })
    expect(queue.list()[0]).toMatchObject({ id: a, owner: 'foreign', group: 'sft', state: 'queued' })
    await queue.cancel(a, { owner: 'moss' })
    expect(queue.list()[0]?.state).toBe('queued')
  })

  it('keeps a completed weight while only its shared encoder is active, then withdraws both with the same request', async () => {
    const base = { id: 'base', name: 'Base' }
    const sft = { id: 'sft', name: 'SFT' }
    const { queue } = await open()
    const weight = queue.add('moss', { ...request('weights'), group: sft })
    await queue.finished(weight)
    queue.limit(0)
    const encoder = queue.add('moss', { ...request('encoder'), group: base })
    queue.add('moss', { ...request('encoder'), group: sft })
    queue.clear()
    expect(queue.list().map((d) => d.id)).toEqual([weight, encoder])
    const claim = queue.list()[1]!.shared![0]!
    await queue.cancel(claim.id, { owner: 'moss', group: sft.id })
    expect(queue.list().map((d) => [d.state, d.shared])).toEqual([
      ['cancelled', undefined],
      ['queued', undefined],
    ])
    await expect(stat(join(dir, 'weights'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('upgrades shared groups saved without cancellation ids and retains them when a secondary retries a failed transfer', async () => {
    const base = { id: 'base', name: 'Base' }
    const sft = { id: 'sft', name: 'SFT' }
    const file = request('encoder', { sha256 })
    await writeFile(
      join(dir, 'downloads.json'),
      JSON.stringify([
        {
          ...file,
          id: 'old',
          owner: 'moss',
          group: base,
          also: [{ owner: 'moss', group: sft }],
          bytes: 0,
          order: 1,
          priority: 0,
          state: 'failed',
          problem: '校验失败',
        },
      ]),
    )
    const { queue } = await open()
    const [claim] = queue.list()[0]!.shared!
    expect(claim).toMatchObject({ group: sft.id, id: expect.any(String) })
    queue.limit(0)
    const id = queue.add('moss', { ...file, group: sft })
    expect(queue.list()).toMatchObject([{ id, state: 'queued', group: base.id, shared: [claim] }])
    await queue.cancel(claim!.id, { owner: 'moss', group: sft.id })
    expect(queue.list()[0]?.shared).toBeUndefined()
    queue.limit(1)
    await queue.finished(id)
    expect(await readFile(file.file)).toEqual(content)
  })

  it('clears a download in parts only once none of its files is still to finish', async () => {
    const { queue } = await open()
    await queue.finished(queue.add('test', { ...request('a'), group: M }))
    queue.limit(0)
    queue.add('test', { ...request('b'), group: M })
    queue.clear()
    expect(queue.list().map((d) => d.name)).toEqual(['a', 'b'])
  })

  it('shows each file of a download in parts with its own progress, and the whole’s', async () => {
    hold = true
    const { queue, until } = await open()
    queue.limit(1)
    queue.add('test', { ...request('a'), group: M })
    queue.add('test', { ...request('b'), group: M })
    await until((list) => list[0]!.bytes >= CHUNK)
    expect(queue.groups(dir)).toMatchObject([
      {
        name: 'M',
        state: 'running',
        bytes: CHUNK,
        size: 2 * content.length,
        parts: [
          { name: 'a', state: 'running', bytes: CHUNK, size: content.length },
          { name: 'b', state: 'queued', bytes: 0, size: content.length },
        ],
      },
    ])
  })

  it('numbers the queued downloads in the order they start, the one asked first ahead of the rest', async () => {
    const { queue } = await open()
    queue.limit(0)
    queue.add('test', request('a'))
    queue.add('test', request('b'))
    queue.first(queue.add('test', request('c')))
    expect(queue.groups(dir).map((g) => [g.name, g.position])).toEqual([
      ['a', 2],
      ['b', 3],
      ['c', 1],
    ])
  })

  it.each<[string, (queue: Downloads, id: string) => string]>([
    ['resumed', (queue, id) => (queue.resume(id), id)],
    ['asked for anew', (queue) => queue.add('test', request('model.safetensors', { sha256 }))],
  ])('tries a download whose bytes failed their checksum again from another source when it is %s', async (_, again) => {
    corrupt = true
    const { queue } = await open(viaMirror)
    const id = queue.add('test', request('model.safetensors', { sha256 }))
    await expect(queue.finished(id)).rejects.toThrow('校验失败')
    expect(queue.groups(dir)[0]).toMatchObject({ state: 'failed', source: '镜像', problem: expect.stringContaining('校验失败') })
    seen = []
    await queue.finished(again(queue, id))
    expect(await readFile(join(dir, 'model.safetensors'))).toEqual(content)
    expect(seen.every((s) => !s.url.startsWith('/mirror/'))).toBe(true)
  })

  it('names no source for a download started again until its new attempt hears from one, though a file of it was done', async () => {
    let failed = false
    const download = (wanted: { target: string }, signal: AbortSignal, progress: (p: Progress) => void) => {
      if (wanted.target.endsWith('a')) {
        progress({ bytes: content.length, total: content.length, source: { id: 'm', name: '镜像' } })
        return Promise.resolve({ url: `${base}/mirror/a`, mirror: { id: 'm', name: '镜像' } })
      }
      if (!failed) {
        failed = true
        progress({ bytes: CHUNK, total: content.length, source: { id: 'site', name: 'Site' } })
        return Promise.reject(new HttpError(404, { url: base }))
      }
      // Until stopped, which the queue may do before it gets here.
      return new Promise<never>((_, reject) => {
        if (signal.aborted) reject(new Error('stopped'))
        signal.addEventListener('abort', () => reject(new Error('stopped')))
      })
    }
    const events = { changed() {}, finished: async () => {}, error() {} }
    const queue = new Downloads(join(dir, 'downloads.json'), events, { download })
    queues.push(queue)
    await queue.load()
    const group = { id: '1', name: 'M' }
    const a = queue.add('test', { ...request('a'), group })
    const b = queue.add('test', { ...request('b'), group })
    await queue.finished(a)
    await expect(queue.finished(b)).rejects.toThrow()
    expect(queue.groups(dir)[0]).toMatchObject({ state: 'failed', source: 'Site', bytes: content.length + CHUNK })
    queue.resume(b)
    expect(queue.groups(dir)[0]).toMatchObject({ state: 'running' })
    expect(queue.groups(dir)[0]?.source).toBeUndefined()
  })

  const errno = (message: string, code: string) => Object.assign(new Error(message), { code })

  it.each<[string, Error, string, string?]>([
    [
      'an HTTP status a source answered',
      new HttpError(404, { url: 'https://a.test/f' }),
      '下载源上没有这个文件：换源重试',
      'HTTP 404 from a.test',
    ],
    [
      'a refusal, which a login may mend',
      new HttpError(403, { url: 'https://a.test/f' }),
      '下载源拒绝访问：先在网站上登录或填写访问令牌',
      'HTTP 403 from a.test',
    ],
    [
      'a full disk',
      errno("ENOSPC: no space left on device, open '/home/ann/models/f'", 'ENOSPC'),
      '磁盘空间不足，腾出空间后重试',
      "ENOSPC: no space left on device, open 'f'",
    ],
    [
      'a connection that broke off',
      new TypeError('fetch failed', { cause: errno('read ECONNRESET', 'ECONNRESET') }),
      '无法连接下载源：检查网络或代理后重试',
      'fetch failed: read ECONNRESET',
    ],
    ['the downloader’s own sentence', new Error('下载地址跳转次数太多'), '下载地址跳转次数太多'],
    ['anything else', new Error('boom'), '下载失败，请重试', 'boom'],
  ])(
    'says why a download failed in a sentence, with what it came in, and tells the log the error itself: %s',
    async (_, error, problem, detail) => {
      const download = () => Promise.reject(error)
      const failed = vi.fn()
      const events = { changed() {}, finished: async () => {}, error() {}, failed }
      const queue = new Downloads(join(dir, 'downloads.json'), events, { download })
      queues.push(queue)
      await queue.load()
      await expect(queue.finished(queue.add('test', request('a')))).rejects.toThrow(problem)
      expect(queue.groups(dir)[0]).toMatchObject({ state: 'failed', problem })
      expect(queue.list()[0]?.detail).toBe(detail)
      expect(failed).toHaveBeenCalledWith(expect.any(String), error)
    },
  )

  it('fails a download whose folder cannot take it now, saying why, before fetching anything', async () => {
    const download = vi.fn()
    const events = { changed() {}, finished: async () => {}, error() {}, blocked: async () => '下载位置不存在' }
    const queue = new Downloads(join(dir, 'downloads.json'), events, { download })
    queues.push(queue)
    await queue.load()
    await expect(queue.finished(queue.add('test', request('a')))).rejects.toThrow('下载位置不存在')
    expect(download).not.toHaveBeenCalled()
  })

  it('keeps a minute of a download’s speeds, one a second', async () => {
    let now = 1_000_000
    const told: ((p: Progress) => void)[] = []
    // A transfer that reports only what the test tells it, and stops when the queue stops it.
    const download = (_: unknown, signal: AbortSignal, progress: (p: Progress) => void) => {
      told.push(progress)
      return new Promise<Served>((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))))
    }
    const events = { changed() {}, finished: async () => {}, error() {} }
    const queue = new Downloads(join(dir, 'downloads.json'), events, { download }, { now: () => now })
    queues.push(queue)
    await queue.load()
    queue.add('test', request('a'))
    await vi.waitFor(() => expect(told).toHaveLength(1))
    for (const speed of [100, 300]) {
      told[0]!({ bytes: 1, bytesPerSecond: speed })
      now += 1000
    }
    // 59 s after the 300, so the 100 a second before it is past the minute.
    now += 58_000
    told[0]!({ bytes: 2, bytesPerSecond: 500 })
    const speeds = queue.groups(dir)[0]!.speeds!
    expect(speeds).toHaveLength(60)
    expect([speeds[0], speeds.at(-1)]).toEqual([300, 500])
    expect(speeds.filter((s) => s > 0)).toEqual([300, 500])
  })
})

describe('Downloads’ time left', () => {
  it('is said only once a download has come in for a few whole seconds, at its pace over them', async () => {
    let now = 1_000_000
    let tell!: (p: Progress) => void
    const download = (_: unknown, signal: AbortSignal, progress: (p: Progress) => void) => {
      tell = progress
      return new Promise<Served>((_, reject) => signal.addEventListener('abort', () => reject(new Error('stopped'))))
    }
    const events = { changed() {}, finished: async () => {}, error() {} }
    const queue = new Downloads(join(dir, 'downloads.json'), events, { download }, { now: () => now })
    queues.push(queue)
    await queue.load()
    queue.add('test', request('a'))
    await vi.waitFor(() => expect(tell).toBeDefined())
    const left: (number | undefined)[] = []
    // A second connecting, with no speed yet, then 2 bytes a second.
    for (let second = 0; second < 7; second++) {
      tell({ bytes: 2 * (second + 1), total: content.length, ...(second > 0 ? { bytesPerSecond: 2 } : {}) })
      left.push(queue.groups(dir)[0]!.etaSeconds)
      now += 1000
    }
    expect(left).toEqual([...Array<undefined>(6), (content.length - 14) / 2])
  })
})

describe('requestSchema', () => {
  const urls = ['https://huggingface.co/m/model.safetensors', 'https://www.modelscope.cn/models/m/model.safetensors']
  const asked = (headers: unknown) => ({ urls, file: 'model.safetensors', into: 'models', name: 'model', headers })

  it.each<[string, unknown, boolean]>([
    ['takes headers for the first URL’s origin', { 'https://huggingface.co': { authorization: 'Bearer x' } }, true],
    ['takes headers for the second URL’s origin', { 'https://www.modelscope.cn': { cookie: 'a=b' } }, true],
    ['refuses headers for a host no URL names', { 'https://evil.example': { authorization: 'Bearer x' } }, false],
    ['refuses headers keyed by a URL rather than its origin', { 'https://huggingface.co/m': { authorization: 'Bearer x' } }, false],
    ['refuses headers not keyed by origin', { authorization: 'Bearer x' }, false],
  ])('%s', (_, headers, ok) => {
    expect(requestSchema.safeParse(asked(headers)).success).toBe(ok)
  })
})

describe('within', () => {
  const root = join(tmpdir(), 'models')

  it('puts a relative path inside its folder', () => {
    expect(within(root, 'site/a.safetensors')).toBe(join(root, 'site', 'a.safetensors'))
  })

  it.each([
    ['a climb out', '../x.safetensors'],
    ['an absolute path', join(tmpdir(), 'elsewhere.safetensors')],
    ['the folder itself', '.'],
    ['a sibling whose name starts with the folder’s', '../models-other/x.safetensors'],
  ])('refuses %s', (_, file) => {
    expect(() => within(root, file)).toThrow('a download cannot go outside its folder')
  })
})
