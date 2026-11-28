import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DownloadInfo } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Downloads, requestSchema, within } from './downloads'
import { compile, type MirrorSettings } from './net/mirrors'
import { Net, type Served } from './net/service'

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
/** Every queue a test opened, closed before its folder is deleted: a queue still saving would write into a gone folder. */
let queues: Downloads[] = []

const release = () => {
  hold = false
  for (const respond of held.splice(0)) respond()
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-downloads-'))
  hold = false
  held = []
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
 * A queue kept in `dir`, through the mirrors `settings` choose (none by default), and a way to wait until its list says
 * something; `served` collects who served each finished download.
 */
async function open(settings: MirrorSettings = { mirrors: 'off', picks: {} }) {
  const waits: { test(list: DownloadInfo[]): boolean; resolve(): void }[] = []
  const served: (Served | undefined)[] = []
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
      error: (message) => {
        throw new Error(message)
      },
    },
    net,
    { chunk: CHUNK },
  )
  queues.push(queue)
  await queue.load()
  const until = (test: (list: DownloadInfo[]) => boolean) =>
    test(queue.list()) ? Promise.resolve() : new Promise<void>((resolve) => waits.push({ test, resolve }))
  return { queue, until, served }
}

const viaMirror: MirrorSettings = { mirrors: 'auto', picks: { site: 'm' } }

const request = (
  name: string,
  rest: Partial<{ sha256: string; priority: number; headers: Record<string, Record<string, string>> }> = {},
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

  it('forgets one owner’s headers, so its download under way starts again without them', async () => {
    hold = true
    const { queue, until } = await open()
    const signed = { headers: { [base]: { authorization: 'Bearer secret' } } }
    const mine = queue.add('site:a', request('mine', signed))
    const theirs = queue.add('site:b', request('theirs', signed))
    await until((list) => list.every((d) => d.bytes >= CHUNK))
    await queue.forget('site:a')
    release()
    await Promise.all([queue.finished(mine), queue.finished(theirs)])
    expect(seen.some((s) => s.url === '/mine' && !s.auth)).toBe(true)
    expect(seen.filter((s) => s.url === '/theirs').every((s) => s.auth === 'Bearer secret')).toBe(true)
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
