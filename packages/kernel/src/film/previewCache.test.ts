import { execFileSync, spawnSync } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { ASSETS } from '../project'
import { neutralGrade } from '../shared/finish'
import { emptyCut, type Cut, type FilmClip } from '../shared/timeline'
import type { CacheAction } from '../shared/workprint'
import { localProcesses } from '../testing'
import { fakeFfmpeg } from './fakeFfmpeg'
import { previewCache, previewPath } from './previewCache'
import { probe, type FilmRuntime } from './render'

const asset = (letter: string) => `${letter.repeat(64)}.mp4`
const clip = (id: string): FilmClip => ({
  id,
  name: id,
  inFrame: 0,
  frames: 12,
  speed: 1,
  fit: 'cover',
  transition: 'cut',
  transitionFrames: 0,
  volume: 1,
  source: { asset: asset(id), kind: 'video', name: id, duration: 1 },
})
const unavailable = async (): Promise<FilmRuntime> => {
  throw new Error('offline')
}

async function setup(ids = ['a']) {
  const root = await mkdtemp(join(tmpdir(), 'picreation-cache-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'project')
  const cacheRoot = join(root, 'cache')
  const assets = join(project, ASSETS)
  const dir = join(root, 'work')
  const resolve = (id: string) => join(assets, id)
  await mkdir(assets, { recursive: true })
  await mkdir(dir)
  for (const id of ids) await writeFile(resolve(asset(id)), id)
  const cut: Cut = { ...emptyCut('edit'), width: 96, height: 64, fps: 12, clips: ids.map(clip) }
  const { runtime } = fakeFfmpeg(cut, ['libx264', 'aac'])
  const run = (action: CacheAction, overrides: Partial<Parameters<typeof previewCache>[0]> = {}) =>
    previewCache({
      project,
      cacheRoot,
      base: '/kernel/',
      cut,
      action,
      resolve,
      dir,
      signal: new AbortController().signal,
      progress: () => {},
      room: async () => {},
      runtime: async () => runtime,
      ...overrides,
    })
  const path = (url: string) => previewPath(cacheRoot, project, basename(url))
  return { root, project, cacheRoot, cut, resolve, run, path, runtime }
}

it('opens passively and reuses whole-source proxies across trims, but not changed or missing originals', async () => {
  const { run, cut, cacheRoot, path, resolve } = await setup()
  const offline = { runtime: unavailable }
  expect(await run({ type: 'status' }, offline)).toEqual({ bytes: 0, limit: 2 * 1024 ** 3, proxies: [], renders: [] })
  await expect(lstat(cacheRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(run({ type: 'proxy', assets: [asset('b')] }, offline)).rejects.toThrow('当前剪辑')
  const made = await run({ type: 'proxy' })
  const { url } = made.proxies[0]!
  expect(url).toMatch(/^\/kernel\/film-cache\//)
  expect(await path(url)).not.toBeNull()
  cut.clips[0]!.frames = 7
  expect(await run({ type: 'proxy' }, offline)).toEqual(made)
  await expect(run({ type: 'proxy', rebuild: true }, offline)).rejects.toThrow('offline')
  expect(await run({ type: 'status' }, offline)).toEqual(made)
  const rebuilt = await run({ type: 'proxy', rebuild: true })
  expect(rebuilt.proxies[0]!.url).not.toBe(url)
  expect(await path(url)).toBeNull()
  await writeFile(resolve(asset('a')), 'changed')
  expect((await run({ type: 'status' }, offline)).proxies).toEqual([])
  await run({ type: 'proxy' })
  await rm(resolve(asset('a')))
  expect((await run({ type: 'status' }, offline)).proxies).toEqual([])
})

it('keeps every earlier URL when a rebuild of several proxies is cancelled between sources', async () => {
  const { run } = await setup(['a', 'b'])
  const before = await run({ type: 'proxy' })
  const stop = new AbortController()
  await expect(
    run(
      { type: 'proxy', rebuild: true },
      {
        signal: stop.signal,
        progress(value) {
          if (value >= 0.5) stop.abort(new Error('cancelled'))
        },
      },
    ),
  ).rejects.toThrow('cancelled')
  const after = await run({ type: 'status' }, { runtime: unavailable })
  expect(after.proxies.map((p) => p.url).sort()).toEqual(before.proxies.map((p) => p.url).sort())
  expect(after.bytes).toBe(before.bytes)
})

it('keys renders by the selected composition, including a fade into a clip outside it, and reuses it after undo', async () => {
  const { cut, run } = await setup(['a', 'b'])
  const action = { type: 'render', range: { start: 3, end: 12 } } as const
  const made = await run(action)
  expect(made.renders[0]!.range).toEqual(action.range)
  const status = (overrides: Partial<Cut>) => run({ type: 'status' }, { cut: { ...cut, ...overrides }, runtime: unavailable })
  const a = cut.clips[0]!
  const b = cut.clips[1]!
  expect(await status({ clips: [a, { ...b, volume: 0.5 }], locked: ['picture'] })).toEqual(made)
  expect((await status({ clips: [a, { ...b, transition: 'fade', transitionFrames: 4 }] })).renders).toEqual([])
  expect((await status({ clips: [{ ...a, effects: [{ type: 'flipX' }] }, b] })).renders).toEqual([])
  expect((await status({ muted: ['dialogue'] })).renders).toEqual([])
  expect((await status({ captions: [{ id: 'title', text: 'T', start: 8, frames: 3, lane: 1 }] })).renders).toEqual([])
  expect((await status({ adjustments: [{ id: 'layer', name: 'L', start: 8, frames: 2, effects: [{ type: 'flipY' }] }] })).renders).toEqual(
    [],
  )
  expect(await run(action, { runtime: unavailable })).toEqual(made)
  await expect(run({ type: 'render', range: { start: 3, end: 25 } })).rejects.toThrow('范围')
})

it('evicts the least recently played movies, preserves good copies when a batch exceeds quota and clears only this cache', async () => {
  const { run, runtime, path, resolve } = await setup(['a', 'b', 'c'])
  const size = 28 * 1024 ** 2
  const limit = 64 * 1024 ** 2
  // Sparse movies exercise real on-disk accounting without encoding tens of MiB in a unit test.
  const padded: FilmRuntime = {
    ...runtime,
    process: {
      async run(spec) {
        const result = await runtime.process.run(spec)
        const file = spec.args.at(-1)!
        if (spec.cwd && file.startsWith('proxy-')) await truncate(join(spec.cwd, file), size)
        return result
      },
    },
  }
  const make = () => run({ type: 'proxy' }, { runtime: async () => padded })
  const all = await make()
  const files = await Promise.all(
    ['a', 'b', 'c'].map(async (letter) => (await path(all.proxies.find((p) => p.asset === asset(letter))!.url))!),
  )
  for (const [i, file] of files.entries()) await utimes(file, 1, i + 1)
  await path(files[0]!)
  const kept = await run({ type: 'limit', bytes: limit })
  expect(kept.proxies.map((p) => p.asset).sort()).toEqual([asset('a'), asset('c')])
  expect(kept.bytes).toBe(2 * size)
  const rebuilt = await run({ type: 'proxy', assets: [asset('a')], rebuild: true }, { runtime: async () => padded })
  expect(rebuilt.bytes).toBe(2 * size)
  await expect(make()).rejects.toThrow('上限')
  expect((await run({ type: 'status' })).proxies.map((p) => p.url).sort()).toEqual(rebuilt.proxies.map((p) => p.url).sort())
  const other = join(dirname(files[0]!), 'notes')
  await writeFile(other, 'unrelated')
  expect(await run({ type: 'clear' })).toEqual({ bytes: 0, limit, proxies: [], renders: [] })
  expect(await readFile(other, 'utf8')).toBe('unrelated')
  expect(await readFile(resolve(asset('a')), 'utf8')).toBe('a')
})

it.skipIf(process.platform === 'win32')(
  'never opens links, incomplete movies, arbitrary host paths or another project’s workprints',
  async () => {
    const { run, cacheRoot, root, project, path, resolve } = await setup()
    await expect(run({ type: 'proxy' }, { resolve: () => join(root, 'elsewhere') })).rejects.toThrow('素材缺失')
    const made = await run({ type: 'proxy' })
    const url = made.proxies[0]!.url
    const file = (await path(url))!
    expect(await previewPath(cacheRoot, join(root, 'other'), basename(file))).toBeNull()
    expect(await previewPath(cacheRoot, project, `../${basename(file)}`)).toBeNull()
    await truncate(file, 1)
    expect(await path(url)).toBeNull()
    expect((await run({ type: 'status' })).proxies).toEqual([])
    await rm(file)
    const original = resolve(asset('a'))
    const external = join(root, 'external')
    await rename(original, external)
    await symlink(external, original)
    await expect(run({ type: 'proxy' })).rejects.toThrow('素材缺失')
    await rm(original)
    await rename(external, original)
    await symlink(original, file)
    expect(await path(url)).toBeNull()
    await run({ type: 'clear' })
    expect(await readFile(original, 'utf8')).toBe('a')
    const moved = join(root, 'moved')
    await rename(dirname(file), moved)
    await symlink(moved, dirname(file), 'dir')
    await expect(run({ type: 'proxy' })).rejects.toThrow('缓存目录')
    expect(await path(url)).toBeNull()
  },
)

const encoders = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout ?? ''
const real =
  ['libvpx-vp9', 'libopus', 'mpeg4', 'aac'].every((encoder) => encoders.includes(encoder)) && !spawnSync('ffprobe', ['-version']).error
it.skipIf(!real)(
  'keeps full proxy audio and timing but renders only the graded selection with its audible mix using local FFmpeg',
  async () => {
    const { run, cut, resolve, path } = await setup()
    const original = resolve(asset('a'))
    const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args])
    ffmpeg(
      '-f',
      'lavfi',
      '-i',
      "color=c=white:s=1152x64:r=12:d=1,drawbox=x=0:y=0:w=iw/2:h=ih:t=fill:color=blue:enable='gte(t,0.5)'",
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1',
      '-c:v',
      'mpeg4',
      '-c:a',
      'aac',
      original,
    )
    const processes = localProcesses(() => {})
    onTestFinished(() => processes.close())
    const runtime: FilmRuntime = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', encoders: ['libvpx-vp9', 'libopus'], process: processes }
    const local = { runtime: async () => runtime }
    cut.clips[0]!.grade = { ...neutralGrade, saturation: 0 }
    cut.clips[0]!.effects = [{ type: 'flipX' }]
    cut.muted = ['dialogue']
    cut.sounds = [
      { id: 'music', track: 'music', start: 6, frames: 6, source: cut.clips[0]!.source!, inFrame: 0, volume: 1, fadeIn: 0, fadeOut: 0 },
    ]
    const proxies = await run({ type: 'proxy' }, local)
    const proxy = (await path(proxies.proxies[0]!.url))!
    expect(await probe(runtime, proxy, undefined, true)).toMatchObject({ width: 960, frames: 12, audio: true })
    const rendered = await run({ type: 'render', range: { start: 6, end: 12 } }, local)
    const file = (await path(rendered.renders[0]!.url))!
    expect(await probe(runtime, file, undefined, true)).toMatchObject({ frames: 6, audio: true, width: 96, height: 64 })
    const rgb = ffmpeg('-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-')
    // The second half has blue on the left, white on the right. The final stack flips the graded frame.
    expect(rgb[(32 * 96 + 24) * 3]).toBeGreaterThan(230)
    const right = (32 * 96 + 72) * 3
    const pixel = [...rgb.subarray(right, right + 3)]
    expect(Math.max(...pixel)).toBeLessThan(100)
    expect(Math.max(...pixel) - Math.min(...pixel)).toBeLessThan(8)
    const samples = ffmpeg('-i', file, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', '-')
    expect(samples.some((_, n) => n % 2 === 0 && Math.abs(samples.readInt16LE(n)) > 500)).toBe(true)
    expect(await readdir(dirname(original))).toEqual([asset('a')])
  },
)
