/** A project's film on a server, whose kernel works it with the FFmpeg of the server's worker. No FFmpeg runs here. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { getPriority, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Components } from '../components'
import { serve, type Server } from '../http'
import { createKernel, type Kernel } from '../kernel'
import { loadSharp } from '../loadSharp'
import { ProcessSupervisor } from '../processes'
import { ROLES, type Principal } from '../shared/auth'
import { emptyEpisode, filmEdit, readFilm } from '../shared/film'
import type { FilmJob } from '../shared/filmExport'
import { emptyCut, type Cut } from '../shared/timeline'
import { WorkerClients } from '../workerClients'
import { fakeFfmpeg } from './fakeFfmpeg'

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
let worker: Kernel
let server: Server
let kernel: Kernel
let cut: Cut
let commands: string[]
/** Each test's FFmpeg is another version, so that none knows the encoder that worked for the one before. */
let version = 0

const output = async () => ({
  documentId: (await kernel.session()).documentId,
  episodeId: 'one',
  cut,
  format: 'webm' as const,
  captions: 'none' as const,
})

/** Exports the film, and answers how that ended. */
async function exported(): Promise<FilmJob> {
  const ended = new Promise<FilmJob>((resolve) => {
    const off = kernel.on('filmJob', (job) => {
      if (job.state === 'running') return
      off()
      resolve(job)
    })
  })
  await kernel.dispatch('exportFilm', [await output()], { principal: ALICE })
  return ended
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-server-film-'))
  worker = await createKernel({ dataDir: join(dir, 'worker'), worker: true, noHalt: true, version: '1.0', token: 'worker-token' })
  server = await serve(worker, { host: '127.0.0.1', port: 0 })
  const clients = new WorkerClients(join(dir, 'worker'))
  const { client, token } = await clients.add('kernel', 'project')
  await clients.setAccounts(client.id, ['alice'])
  kernel = await createKernel({
    dataDir: join(dir, 'project'),
    projectsDir: join(dir, 'projects'),
    version: '1.0',
    principalHeader: true,
    clientOf: { url: `http://127.0.0.1:${server.port}`, token },
  })
  const sharp = await loadSharp()
  const picture = sharp({ create: { width: 64, height: 36, channels: 3, background: '#396d9b' } })
  const asset = await kernel.importImage(await picture.png().toBuffer())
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
  const { nodes } = (await kernel.session()).document
  const { film } = readFilm(nodes)
  const args = filmEdit(film, { ...film, episodes: [{ ...emptyEpisode('one', '第 1 集'), cuts: [cut], activeCut: cut.id }] }, nodes, 1)
  expect(await kernel.execute({ command: 'film.save', args })).toMatchObject({ ok: true })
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
  await server.close()
  await worker.close()
  await rm(dir, { recursive: true, force: true })
})

it('exports with the FFmpeg of the server’s worker', async () => {
  expect(await exported()).toMatchObject({ state: 'done' })
  expect([...new Set(commands.map((command) => dirname(command)))]).toEqual([BIN])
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

it('says in the page’s words why a film cannot be checked, and logs no folder of the server’s', async () => {
  vi.mocked(ProcessSupervisor.prototype.run).mockRejectedValue(new Error(`spawn ${join(BIN, 'ffmpeg')} EACCES`))
  await expect(kernel.dispatch('checkFilm', [await output()], { principal: ALICE })).rejects.toMatchObject({
    code: 'unavailable',
    message: '请检查媒体文件和 FFmpeg',
  })
  const { entries } = await kernel.logs()
  expect(entries.map((entry) => entry.message)).toContain("a film's work failed: spawn ffmpeg EACCES")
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
    expect(await logged('echo "at $(nice)" >&2')).toContain(`FFmpeg: at ${Math.max(10, getPriority())}`)
  })
})
