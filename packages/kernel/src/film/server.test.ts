/** A project's film on a server, whose kernel works it with the FFmpeg of the server's worker. No FFmpeg runs here. */
import { existsSync } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { getPriority, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Components } from '../components'
import { runCompute } from '../computeTarget'
import { computeScope } from '../tools/compute'
import { serve, type Server } from '../http'
import type { ShellMessage } from '../cli'
import { GatewayLink, type GatewayAnswer } from '../gatewayLink'
import { createKernel, type Kernel, type WorkerKernel } from '../kernel'
import { loadSharp } from '../loadSharp'
import { ProcessSupervisor } from '../processes'
import { ROLES, type Principal } from '../shared/auth'
import { emptyEpisode, filmEdit, readFilm } from '../shared/film'
import { filmUnderWay, type FilmJob } from '../shared/filmExport'
import { storedCut } from '../shared/followCut'
import { emptyCut, type Cut } from '../shared/timeline'
import { WorkerClients } from '../workerClients'
import { fakeFfmpeg } from './fakeFfmpeg'

/** Tells the free bytes of the server's disk, whose floor is one. */
let free: () => number | Promise<number> = () => 100
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>()
  return { ...fs, statfs: (async (path: string) => ({ ...(await fs.statfs(path)), bavail: await free(), bsize: 1 })) as typeof fs.statfs }
})

const ENCODERS = ['libvpx-vp9', 'libopus']
/** The folder the worker's FFmpeg is in. */
const BIN = join(tmpdir(), 'picreation-worker', 'components', 'ffmpeg', 'bin')
const ALICE: Principal = {
  id: 'alice',
  name: '甲',
  kind: 'person',
  scopes: [...ROLES.member],
  account: 'alice',
  createdAt: 0,
  expiresAt: null,
}

let dir: string
let worker: WorkerKernel
let server: Server
/** What a project's kernel asks the worker as. */
let clientOf: { url: string; token: string }
let kernel: Kernel
/** Another project's kernel, with the same film. */
let other: Kernel
let cut: Cut
let commands: string[]
/** Each test's FFmpeg is another version, so that none knows the encoder that worked for the one before. */
let version = 0
/** What the gateway waits for before it gives a kernel its turn to export. */
let turn: Promise<unknown> = Promise.resolve()
/** What the gateway hears of the kernels' films, in order. */
let told: string[] = []

/** Opens the project `name`, its film saved, in a kernel of its own. */
async function open(name: string): Promise<Kernel> {
  const listeners: ((message: ShellMessage) => void)[] = []
  const gateway = new GatewayLink(
    (report) => {
      if (report.type !== 'ask') return
      const { id, ask } = report
      const say = (value: GatewayAnswer) => listeners.forEach((listener) => listener({ type: 'answer', id, value }))
      if (ask.op !== 'filmTurn') return queueMicrotask(() => say(ask.op === 'person' ? {} : ask.op === 'list' ? [] : null))
      told.push('its turn?')
      void turn.then(() => say(null))
    },
    (listener) => listeners.push(listener),
  )
  const opened = await createKernel({
    dataDir: join(dir, name),
    projectsDir: join(dir, `${name}s`),
    version: '1.0',
    principalHeader: true,
    diskFloor: 1,
    clientOf,
    gateway,
    busyChanged: ({ films }) => told.push(films ? 'a film job' : 'none'),
  })
  const sharp = await loadSharp()
  const picture = sharp({ create: { width: 64, height: 36, channels: 3, background: '#396d9b' } })
  const asset = await opened.importImage(await picture.png().toBuffer())
  cut = {
    ...emptyCut('cut', '验片'),
    width: 64,
    height: 36,
    clips: [
      {
        id: 'clip',
        name: '海面',
        source: { asset, kind: 'image', name: '海面', width: 64, height: 36 },
        inFrame: 0,
        frames: 12,
        speed: 1,
        fit: 'cover',
        transition: 'cut',
        transitionFrames: 0,
        volume: 1,
      },
    ],
  }
  const { nodes } = (await opened.session()).document
  const { film } = readFilm(nodes)
  const args = filmEdit(
    film,
    { ...film, episodes: [{ ...emptyEpisode('one', '第 1 集'), cuts: [storedCut(cut)], activeCut: cut.id }] },
    nodes,
    1,
  )
  expect(await opened.execute({ command: 'film.save', args })).toMatchObject({ ok: true })
  // Before a test turns the clock on, by which a connection is given up.
  await vi.waitFor(async () => expect((await opened.session()).serverState).toMatchObject({ online: true }))
  return opened
}

const output = async (of = kernel) => ({
  documentId: (await of.session()).documentId,
  episodeId: 'one',
  cut,
  format: 'webm' as const,
  captions: 'none' as const,
})

/** Starts to export the film; answers its job, and how that ends. */
async function exporting(of = kernel): Promise<{ job: FilmJob; ended: Promise<FilmJob> }> {
  const ended = new Promise<FilmJob>((resolve) => {
    const off = of.on('filmJob', (job) => {
      if (filmUnderWay(job)) return
      off()
      resolve(job)
    })
  })
  const job = (await of.dispatch('exportFilm', [{ ...(await output(of)), mark: false }], { principal: ALICE })) as FilmJob
  return { job, ended }
}

/** Exports the film, and answers how that ended. */
const exported = async () => (await exporting()).ended

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-server-film-'))
  worker = await createKernel({ dataDir: join(dir, 'worker'), worker: true, noHalt: true, version: '1.0', token: 'worker-token' })
  server = await serve(worker, { host: '127.0.0.1', port: 0 })
  const clients = new WorkerClients(join(dir, 'worker'))
  const { client, token } = await clients.add('kernel', 'project')
  await clients.setAccounts(client.id, ['alice'])
  clientOf = { url: `http://127.0.0.1:${server.port}`, token }
  kernel = await open('project')
  other = await open('other')
})

beforeEach(async () => {
  const { found } = Components.prototype
  const asked = new Set<Components>()
  version++
  // The worker's components, asked here first. A project's kernel has none of its own, and is refused as ever.
  vi.spyOn(Components.prototype, 'found').mockImplementation(async function (this: Components, ...args) {
    asked.add(this)
    return asked.size === 1 ? { path: join(BIN, 'ffmpeg'), version: `9.0.${version}`, encoders: ENCODERS } : found.apply(this, args)
  })
  await worker.dispatch('filmTools', [], {})
  turn = Promise.resolve()
  told = []
  free = () => 100
  commands = []
  const { runtime } = fakeFfmpeg(cut, ENCODERS)
  vi.spyOn(ProcessSupervisor.prototype, 'run').mockImplementation(async (_owner, _handle, { name, command, args, cwd }, onLine) => {
    commands.push(command)
    return runtime.process.run({ name, command, args, ...(cwd ? { cwd } : {}), onLine })
  })
})

afterEach(() => vi.restoreAllMocks())

afterAll(async () => {
  await kernel.close()
  await other.close()
  await server.close()
  await worker.close()
  await rm(dir, { recursive: true, force: true })
})

it('exports with the FFmpeg of the server’s worker', async () => {
  expect(await exported()).toMatchObject({ state: 'done' })
  expect([...new Set(commands.map((command) => dirname(command)))]).toEqual([BIN])
})

it('names a disk below its floor among the check’s problems, and exports nothing', async () => {
  free = () => 0
  const request = await output()
  const errors = [{ code: 'room', message: '服务器磁盘空间不足，请所有者腾出空间' }]
  expect(await kernel.dispatch('checkFilm', [request], { principal: ALICE })).toMatchObject({ errors })
  await expect(kernel.dispatch('exportFilm', [{ ...request, mark: false }], { principal: ALICE })).rejects.toThrow(
    '服务器磁盘空间不足，请所有者腾出空间',
  )
})

it('does not put a film together that would leave the disk below its floor', async () => {
  // The part it is made of has eight bytes.
  free = () => 8
  expect(await exported()).toMatchObject({ state: 'failed', error: '服务器磁盘空间不足，请所有者腾出空间' })
  const made = vi.mocked(ProcessSupervisor.prototype.run).mock.calls.map(([, , { args }]) => args.at(-1))
  expect(made.filter((file) => file !== '-')).toEqual(['part-0.mp4'])
})

it.each([
  ['cannot be reached', { code: 'disconnected', message: '连不上服务器' }],
  ['could not fetch its FFmpeg', { code: 'uninstalled', message: '没有可用的 FFmpeg' }],
])('says among the check’s problems that the server’s worker %s', async (_, problem) => {
  const { fetch } = globalThis
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) =>
    problem.code === 'disconnected' ? Promise.reject(new TypeError('fetch failed')) : fetch(input, init),
  )
  vi.mocked(Components.prototype.found).mockRejectedValue(new Error('下载失败'))
  expect(await kernel.dispatch('checkFilm', [await output()], { principal: ALICE })).toMatchObject({ errors: [problem] })
})

describe('an export on a server, where another project may be exporting', () => {
  it('waits for its turn before it runs anything', async () => {
    const { promise, resolve } = Promise.withResolvers<void>()
    turn = promise.then(() => commands.push('its turn'))
    const { job, ended } = await exporting()
    expect(job.state).toBe('queued')
    resolve()
    expect(await ended).toMatchObject({ state: 'done' })
    expect(commands[0]).toBe('its turn')
  })

  it.each([
    ['done', () => Promise.resolve()],
    ['cancelled', () => new Promise(() => undefined)],
  ])('tells the gateway of its job before it asks for its turn, and once it is %s', async (state, comes) => {
    turn = comes()
    const { job, ended } = await exporting()
    if (state === 'cancelled') await kernel.dispatch('cancelFilm', [job.id], { principal: ALICE })
    expect(await ended).toMatchObject({ state })
    expect(told).toEqual(['a film job', 'its turn?', 'none'])
  })

  describe('whose FFmpeg takes its time', () => {
    /** Has FFmpeg do `first` as it is to make the film's picture, before it does so in its folder. */
    function takesTime(first: (onLine: (line: string) => void, folder: string) => Promise<unknown>) {
      const run = vi.mocked(ProcessSupervisor.prototype.run).getMockImplementation()!
      vi.mocked(ProcessSupervisor.prototype.run).mockImplementation(async (owner, handle, spec, onLine) => {
        if (spec.args.at(-1)?.startsWith('part-')) await first((line) => onLine('stdout', line), spec.cwd!)
        return run(owner, handle, spec, onLine)
      })
    }
    /** Has FFmpeg stay at the film's picture until it is told to stop, if it `hears` that. Tells its folder once it is there. */
    function stays(hears = true): { there: Promise<string>; stopped: Promise<void> } {
      const there = Promise.withResolvers<string>()
      const stopped = Promise.withResolvers<void>()
      vi.spyOn(ProcessSupervisor.prototype, 'stop').mockImplementation(async () => stopped.resolve())
      takesTime(async (_, folder) => {
        there.resolve(folder)
        await (hears ? stopped.promise : new Promise(() => undefined))
        await new Promise(setImmediate)
      })
      return { there: there.promise, stopped: stopped.promise }
    }
    /** What stops an export, how, and how that ends. */
    const STOPS: [string, (job: FilmJob) => Promise<unknown>, Partial<FilmJob>][] = [
      ['gets no further', () => vi.advanceTimersByTimeAsync(605_000), { state: 'failed', error: '长时间没有进展，已停止，请重试' }],
      [
        'leaves the disk below its floor',
        async () => {
          free = () => 0
          await vi.advanceTimersByTimeAsync(5_000)
        },
        { state: 'failed', error: '服务器磁盘空间不足，请所有者腾出空间' },
      ],
      ['is cancelled', async ({ id }) => void kernel.dispatch('cancelFilm', [id], { principal: ALICE }), { state: 'cancelled' }],
    ]
    beforeEach(() => void vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] }))
    afterEach(() => void vi.useRealTimers())

    it.each([
      ['goes on while it gets further', [1, 2, 3], { state: 'done' }],
      ['is given up on when it does not', [1, 1, 1], { state: 'failed', error: '长时间没有进展，已停止，请重试' }],
    ])('%s', async (_, frames, end) => {
      takesTime(async (says) => {
        for (const frame of frames) {
          await vi.advanceTimersByTimeAsync(9 * 60_000)
          says(`frame=${frame}`)
        }
      })
      expect(await exported()).toMatchObject(end)
    })

    it.each(STOPS)('that %s ends once FFmpeg has stopped and its files are gone', async (_, stop, end) => {
      const { there } = stays()
      const { job, ended } = await exporting()
      const folder = await there
      await stop(job)
      expect(await ended).toMatchObject(end)
      expect(existsSync(folder)).toBe(false)
    })

    it.each(STOPS)('that %s ends after 15 seconds when FFmpeg does not stop', async (_, stop, end) => {
      const { there, stopped } = stays(false)
      const { job, ended } = await exporting()
      await there
      await stop(job)
      await stopped
      await vi.advanceTimersByTimeAsync(14_999)
      expect(told).not.toContain('none')
      await vi.advanceTimersByTimeAsync(1)
      expect(await ended).toMatchObject(end)
    })

    it('leaves the disk its room again before the next project’s gets its turn', async () => {
      const { there } = stays()
      const first = await exporting()
      const folder = await there
      turn = first.ended
      const next = await exporting(other)
      free = () => (existsSync(folder) ? 0 : 100)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(await first.ended).toMatchObject({ state: 'failed', error: '服务器磁盘空间不足，请所有者腾出空间' })
      expect(await next.ended).toMatchObject({ state: 'done' })
    })

    it('is refused by a full disk that is slow to say so', async () => {
      const slow = Promise.withResolvers<number>()
      const looks = [100, slow.promise]
      free = () => looks.shift() ?? slow.promise
      const { ended } = await exporting()
      await vi.waitFor(() => expect(looks).toEqual([]))
      await vi.advanceTimersByTimeAsync(5_000)
      slow.resolve(0)
      expect(await ended).toMatchObject({ state: 'failed', error: '服务器磁盘空间不足，请所有者腾出空间' })
    })

    it('is heard of no more once it was given up on', async () => {
      const hung = Promise.withResolvers<void>()
      const over = Promise.withResolvers<void>()
      takesTime(async (says) => {
        await vi.advanceTimersByTimeAsync(11 * 60_000)
        await hung.promise
        says('frame=6')
        over.resolve()
      })
      expect(await exported()).toMatchObject({ state: 'failed' })
      turn = new Promise(() => undefined)
      const { job } = await exporting()
      hung.resolve()
      await over.promise
      expect((await kernel.session()).filmJob).toEqual(job)
      await kernel.dispatch('cancelFilm', [job.id], { principal: ALICE })
    })
  })
})

it('goes on asking a worker that still downloads its FFmpeg', async () => {
  const answer = worker.dispatch.bind(worker)
  const answers: unknown[] = []
  vi.spyOn(worker, 'dispatch').mockImplementation(async (name, args, ctx) => {
    if (name !== 'filmTools') return answer(name, args, ctx)
    answers.push(answers.length ? await answer(name, args, ctx) : null)
    return answers.at(-1)
  })
  expect(await exported()).toMatchObject({ state: 'done' })
  expect(answers).toEqual([null, expect.objectContaining({ encoders: ENCODERS })])
})

it.each([
  ['has none', null, null],
  ['has one', { path: join(BIN, 'ffmpeg'), encoders: ENCODERS }, false],
])('looks for a sound with no download while the worker %s', async (_, present, known) => {
  const downloads = vi.mocked(Components.prototype.found).mockClear()
  vi.spyOn(Components.prototype, 'present').mockResolvedValue(present)
  vi.mocked(ProcessSupervisor.prototype.run).mockImplementation(async (_owner, _handle, _spec, onLine) => {
    onLine('stdout', JSON.stringify({ format: { duration: '5' }, streams: [{ codec_type: 'video' }] }))
    return { code: 0, tail: [] }
  })
  const { asset } = cut.clips[0]!.source!
  expect(await kernel.dispatch('filmHasSound', [asset], { principal: ALICE })).toBe(known)
  expect(downloads).not.toHaveBeenCalled()
})

it('never asks the worker to fetch a missing FFmpeg of unknown size under a download limit', async () => {
  const downloads = vi.mocked(Components.prototype.found).mockClear()
  vi.spyOn(Components.prototype, 'present').mockResolvedValue(null)
  const args = [await output()]
  const check = runCompute.run(computeScope({ downloadLimit: 1e9 }), () => kernel.dispatch('checkFilm', args, { principal: ALICE }))
  await expect(check).rejects.toThrow('无法确认完整下载大小')
  expect(downloads).not.toHaveBeenCalled()
})

it('has the worker say after a minute that it still downloads, before the request for its FFmpeg gives up', async () => {
  vi.mocked(Components.prototype.found).mockReturnValue(new Promise(() => undefined))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const asked = worker.dispatch('filmTools', [], {})
    await vi.advanceTimersByTimeAsync(60_000)
    await expect(asked).resolves.toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it.each([
  ['checkFilm', {}],
  ['exportFilm', { mark: false }],
])('names no folder when %s cannot read the server’s disk', async (call, also) => {
  free = () => {
    throw new Error(`ENOENT: no such file or directory, statfs '${dir}'`)
  }
  await expect(kernel.dispatch(call, [{ ...(await output()), ...also }], { principal: ALICE })).rejects.toThrow('请检查媒体文件和 FFmpeg')
})

it('says in the page’s words why a film cannot be checked, and logs no folder of the server’s', async () => {
  vi.mocked(ProcessSupervisor.prototype.run).mockRejectedValue(new Error(`spawn ${join(BIN, 'ffmpeg')} EACCES`))
  await expect(kernel.dispatch('checkFilm', [await output()], { principal: ALICE })).rejects.toMatchObject({
    code: 'unavailable',
    message: '请检查媒体文件和 FFmpeg',
  })
  const { entries } = await kernel.logs()
  expect(entries.map((entry) => entry.message)).toContain("a film's work failed: spawn ffmpeg EACCES")
})

it('blames no clip when its FFmpeg went during the export, as when it is updated, and logs why', async () => {
  const run = vi.mocked(ProcessSupervisor.prototype.run)
  const before = run.getMockImplementation()!
  run.mockImplementation(async (...args) => {
    if (args[2].args.at(-1) === 'part-0.mp4') throw new Error(`spawn ${join(BIN, 'ffmpeg')} ENOENT`)
    return before(...args)
  })
  expect(await exported()).toMatchObject({ state: 'failed', error: 'FFmpeg 无法启动，请重试', detail: 'spawn ffmpeg ENOENT' })
  const { entries } = await kernel.logs()
  expect(entries.map((entry) => entry.message)).toContain("a film's work failed: spawn ffmpeg ENOENT")
})

describe('the programs it runs', () => {
  /** What the log says of a check whose FFmpeg is the shell script `script`. */
  async function logged(script: string): Promise<string[]> {
    const ffmpeg = join(dir, 'ffmpeg')
    await writeFile(ffmpeg, `#!/bin/sh\n${script}\nexit 1\n`, { mode: 0o755 })
    vi.mocked(ProcessSupervisor.prototype.run).mockRestore()
    vi.mocked(Components.prototype.found).mockResolvedValue({ path: ffmpeg, version: `9.0.${version}`, encoders: ENCODERS })
    await kernel.dispatch('checkFilm', [await output()], { principal: ALICE })
    const { entries } = await kernel.logs()
    return entries.filter((entry) => entry.source === 'picreation.film').map((entry) => entry.message)
  }

  it('are logged without the folders they name', async () => {
    expect(await logged('echo "$0: no such option" >&2')).toContain('FFmpeg: ffmpeg: no such option')
  })

  it('give way to the server’s other work', async () => {
    // These tests may give way themselves.
    const least = Math.max(10, getPriority())
    // The kernel lowers it right after the start, which the script's first line can come before.
    const script = `i=0; while [ "$(nice)" -lt ${least} ] && [ $i -lt 1000 ]; do i=$((i + 1)); done; echo "at $(nice)" >&2`
    expect(await logged(script)).toContain(`FFmpeg: at ${least}`)
  })
})
