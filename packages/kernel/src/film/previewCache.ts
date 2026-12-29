/** Disposable workprints. Neither their names nor their paths ever become project assets. */
import { createHash, randomBytes } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { lstat, lutimes, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ASSETS, writeAtomic } from '../project'
import { exportMedia } from '../shared/filmExport'
import { MEDIA_ID, mediaKindOf } from '../shared/mediaId'
import { KernelError } from '../shared/rpc'
import { filmLength, playedCut, type Cut, type PlayedCut } from '../shared/timeline'
import { cacheActionSchema, type CacheAction, type CacheStatus } from '../shared/workprint'
import { intersects, picturesOf, type Interval } from './composite'
import { VIDEO_ENCODERS } from './encoders'
import { diskFull, probe, renderCut, type FilmRuntime, type ResolveFilmAsset } from './render'

interface Input {
  project: string
  cacheRoot: string
  base: string
  cut: Cut
  action: CacheAction
  resolve: ResolveFilmAsset
  runtime: () => Promise<FilmRuntime>
  room: (bytes?: number) => Promise<void>
  dir: string
  signal: AbortSignal
  progress: (value: number) => void
}

type Target = { asset: string } | { range: Interval }
interface File {
  id: string
  target: Target
  key: string
  bytes: number
  used: number
  complete: boolean
}

const DEFAULT_LIMIT = 2 * 1024 ** 3
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('base64url')
// The name is the index: a crash cannot leave a manifest ahead of its movie. A rebuild has a new URL even for identical inputs.
const NAME =
  /^(?:p\.([a-f0-9]{64}\.(?:mp4|webm))|r\.(\d{1,16})\.(\d{1,16}))\.([\w-]{43})\.(\d{1,16})\.[a-f0-9]{16}\.(?:mp4|webm)(?:\.part)?$/
const prefix = (target: Target) => ('asset' in target ? `p.${target.asset}` : `r.${target.range.start}.${target.range.end}`)
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
const info = (path: string) =>
  lstat(path).catch((error: unknown) => {
    if (!missing(error)) throw error
    return undefined
  })

async function directory(root: string, project: string, create = false) {
  const dir = join(root, hash(project))
  for (const path of [root, dir]) {
    if (create) await mkdir(path, { recursive: true, mode: 0o700 })
    if (!(await info(path))?.isDirectory()) return
  }
  return dir
}

async function entry(dir: string, id: string): Promise<File | undefined> {
  const match = NAME.exec(id)
  if (!match) return
  const [, asset, start, end, key, bytes] = match
  const stat = await info(join(dir, id))
  if (!stat?.isFile() || stat.nlink !== 1) return
  return {
    id,
    target: asset ? { asset } : { range: { start: Number(start), end: Number(end) } },
    key: key!,
    bytes: stat.size,
    used: stat.mtimeMs,
    complete: !id.endsWith('.part') && stat.size > 0 && stat.size === Number(bytes),
  }
}

/** An actual read, not a status refresh, makes a movie recent, including on volumes mounted without access times. */
export async function previewPath(cacheRoot: string, project: string, id: string): Promise<string | null> {
  const dir = await directory(cacheRoot, project)
  if (!dir || !(await entry(dir, id))?.complete) return null
  const path = join(dir, id)
  const now = new Date()
  try {
    await lutimes(path, now, now)
    return path
  } catch (error) {
    if (missing(error)) return null
    throw error
  }
}

async function quota(dir: string) {
  const path = join(dir, 'limit')
  const stat = await info(path)
  if (!stat) return DEFAULT_LIMIT
  const invalid = () => new KernelError('refused', '缓存上限无法读取，请重新设置')
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32) throw invalid()
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const bytes = Number(await handle.readFile('utf8'))
    if (!cacheActionSchema.safeParse({ type: 'limit', bytes }).success) throw invalid()
    return bytes
  } finally {
    await handle.close()
  }
}

async function source(input: Input, asset: string) {
  const assets = join(input.project, ASSETS)
  if (!MEDIA_ID.test(asset) || !(await info(input.project))?.isDirectory() || !(await info(assets))?.isDirectory()) return
  const path = await input.resolve(asset)
  if (path !== join(assets, asset)) return
  const stat = await info(path)
  if (!stat?.isFile() || stat.nlink !== 1) return
  // The id hashes the original bytes. Also notice a file replaced outside the project, without rereading gigabytes on open.
  return { path, stamp: [asset, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs] }
}

/** Include the outgoing transition, actual clip times, audible layers and their media, but not unrelated edits or revision numbers. */
function fingerprints(input: Input, cut: PlayedCut, videos: Set<string>) {
  const sources = new Map<string, ReturnType<typeof source>>()
  const keys = new Map<string, Promise<string | undefined>>()
  const total = filmLength(cut)
  const signature = async (target: Target) => {
    let recipe: unknown
    let assets: string[]
    if ('asset' in target) {
      if (!videos.has(target.asset)) return
      assets = [target.asset]
      recipe = 'proxy-1'
    } else {
      const { range } = target
      if (range.end > total || range.end <= range.start) return
      const { pictures, sounds, captions } = exportMedia(cut, range)
      assets = [...new Set([...pictures, ...sounds].flatMap(({ source }) => source?.asset ?? []))]
      const { width, height, fps, muted, solo, captionSize, captionHeight, captionStyle } = cut
      recipe = [
        'render-1',
        width,
        height,
        fps,
        muted,
        solo,
        picturesOf(cut, pictures, range),
        sounds,
        cut.adjustments?.filter((layer) => !layer.disabled && intersects(layer, range)),
        !muted.includes('captions') && [captions, captionSize, captionHeight, captionStyle],
      ]
    }
    const stamps = []
    for (const asset of assets) {
      if (!sources.has(asset)) sources.set(asset, source(input, asset))
      const file = await sources.get(asset)
      if (!file) return
      stamps.push(file.stamp)
    }
    return hash([prefix(target), recipe, stamps])
  }
  return (target: Target) => {
    const name = prefix(target)
    if (!keys.has(name)) keys.set(name, signature(target))
    return keys.get(name)!
  }
}

/** Transcode the whole source, not a retimed clip. Keep variable timestamps, delayed microphones and short seek intervals. */
async function proxy(input: Input, runtime: FilmRuntime, asset: string, name: string, progress: (value: number) => void) {
  const file = await source(input, asset)
  const video = file && (await probe(runtime, file.path, input.signal))
  if (!file || !video?.width || !video.height) throw new KernelError('invalid', '代理素材无法读取')
  const webm = name.endsWith('.webm')
  const encoder = VIDEO_ENCODERS[webm ? 'webm' : 'mp4'].find(({ name }) => name.startsWith('lib') && runtime.encoders.includes(name))
  const audio = webm ? 'libopus' : 'aac'
  if (!encoder || (video.audio && !runtime.encoders.includes(audio))) throw new KernelError('unavailable', '没有可用的代理编码器')
  const result = await runtime.process.run({
    name: 'FFmpeg',
    command: runtime.ffmpeg,
    signal: input.signal,
    cwd: input.dir,
    args: [
      ...['-hide_banner', '-nostdin', '-loglevel', 'error', '-xerror', '-progress', 'pipe:1'],
      ...['-protocol_whitelist', 'file', '-i', file.path, '-map', '0:v:0', '-map', '0:a:0?'],
      ...['-vf', "scale='min(960,iw)':'min(960,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"],
      ...['-fps_mode', 'passthrough', '-g', String(Math.max(1, Math.round((video.fps || 24) / 2)))],
      ...['-c:v', encoder.name, ...encoder.args],
      ...(video.audio ? ['-c:a', audio, '-ac', video.mono ? '1' : '2'] : []),
      ...['-map_metadata', '-1', '-map_chapters', '-1'],
      ...(webm ? [] : ['-movflags', '+faststart']),
      name,
    ],
    onLine(stream, line) {
      const at = stream === 'stdout' && /^out_time_us=(\d+)$/.exec(line)
      if (at) progress(Math.min(0.99, Number(at[1]) / 1_000_000 / video.duration))
    },
  })
  input.signal.throwIfAborted()
  if (result.code !== 0) {
    if (result.tail.some((line) => line.includes('No space left on device'))) throw diskFull()
    throw new KernelError('unavailable', '代理生成失败，请检查视频和 FFmpeg')
  }
  const output = join(input.dir, name)
  const made = await probe(runtime, output, input.signal)
  if (!made?.width || made.audio !== video.audio || Math.abs(made.duration - video.duration) > Math.max(0.08, 1 / (video.fps || 24)))
    throw new KernelError('unavailable', '代理与原素材的时长或声轨不一致')
  return output
}

async function publish(input: Input, output: string, path: string, bytes: number) {
  try {
    await rename(output, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    await input.room(bytes)
    const part = `${path}.part`
    try {
      await writeFile(part, createReadStream(output), { flag: 'wx', signal: input.signal, mode: 0o600 })
      input.signal.throwIfAborted()
      await rename(part, path)
    } finally {
      await rm(part, { force: true })
    }
  }
}

/** FilmJobs serializes mutations. Stage the whole requested batch before retiring any previous good version. */
async function build(input: Input, cut: PlayedCut, videos: Set<string>, dir: string, files: File[], limit: number) {
  const { action, signal } = input
  const keep = new Set<string>()
  if (action.type !== 'proxy' && action.type !== 'render') return keep
  const targets: Target[] =
    action.type === 'render' ? [{ range: action.range }] : (action.assets ?? [...videos]).map((asset) => ({ asset }))
  if (!targets.length || targets.some((target) => 'asset' in target && !videos.has(target.asset)))
    throw new KernelError('invalid', '只能为当前剪辑中的视频生成代理')
  const keyOf = fingerprints(input, cut, videos)
  const pending: { file: File; output: string }[] = []
  let runtime: FilmRuntime | undefined
  let bytes = 0
  for (const [i, target] of targets.entries()) {
    signal.throwIfAborted()
    const key = await keyOf(target)
    if (!key) throw new KernelError('invalid', '素材缺失或预渲染范围超出剪辑')
    const hit = !action.rebuild && files.find((file) => file.complete && file.key === key)
    const progress = (n: number) => input.progress((i + n) / targets.length)
    if (hit) {
      const now = new Date()
      await lutimes(join(dir, hit.id), now, now)
      keep.add(hit.id)
      bytes += hit.bytes
    } else {
      await input.room()
      runtime ??= await input.runtime()
      const format = runtime.encoders.includes('libvpx-vp9') && runtime.encoders.includes('libopus') ? 'webm' : 'mp4'
      const output =
        'asset' in target
          ? await proxy(input, runtime, target.asset, `proxy-${i}.${format}`, progress)
          : (
              await renderCut({
                cut: input.cut,
                dir: input.dir,
                runtime,
                room: input.room,
                signal,
                progress,
                format,
                resolve: async (asset) => (await source(input, asset))?.path,
                range: target.range,
                quality: 'draft',
                review: false,
                captions: cut.muted.includes('captions') ? 'none' : 'burn',
              })
            ).output
      const stat = await lstat(output)
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw new KernelError('unavailable', '预览文件不完整')
      const id = `${prefix(target)}.${key}.${stat.size}.${randomBytes(8).toString('hex')}.${format}`
      pending.push({ file: { id, target, key, bytes: stat.size, used: Date.now(), complete: true }, output })
      keep.add(id)
      bytes += stat.size
    }
    if (bytes > limit) throw new KernelError('refused', '所选预览超过缓存上限，请提高上限或缩小范围')
    progress(1)
  }
  const fresh = fingerprints(input, cut, videos)
  const published: File[] = []
  try {
    for (const { file, output } of pending) {
      if ((await fresh(file.target)) !== file.key) throw new KernelError('conflict', '缓存生成期间素材已改变，请重试')
      signal.throwIfAborted()
      await publish(input, output, join(dir, file.id), file.bytes)
      published.push(file)
    }
    signal.throwIfAborted()
  } catch (error) {
    await Promise.allSettled(published.map(({ id }) => rm(join(dir, id), { force: true })))
    throw error
  }
  files.push(...published)
  return keep
}

export async function previewCache(input: Input): Promise<CacheStatus> {
  const { action, cacheRoot, project, signal } = input
  signal.throwIfAborted()
  const create = action.type !== 'status' && action.type !== 'clear'
  const dir = await directory(cacheRoot, project, create)
  const status: CacheStatus = { bytes: 0, limit: DEFAULT_LIMIT, proxies: [], renders: [] }
  if (!dir) {
    if (create) throw new KernelError('refused', '无法使用缓存目录')
    return status
  }
  const names = await readdir(dir)
  const files = (await Promise.all(names.map((name) => entry(dir, name)))).filter((file) => file !== undefined)
  files.sort((a, b) => b.used - a.used)
  status.limit = action.type === 'limit' ? action.bytes : await quota(dir)
  signal.throwIfAborted()
  if (action.type === 'limit') await writeAtomic(join(dir, 'limit'), String(action.bytes), 0o600)
  if (!files.length && !create) return status
  const cut = playedCut(input.cut)
  const videos = new Set<string>()
  for (const track of [cut.clips, cut.overlays ?? [], cut.sounds])
    for (const { source } of track) if (source?.kind === 'video' && mediaKindOf(source.asset) === 'video') videos.add(source.asset)
  const keep = await build(input, cut, videos, dir, files, status.limit)
  const current = new Map<string, File>()
  for (const file of files) {
    if (file.complete && (!current.has(file.key) || keep.has(file.id))) current.set(file.key, file)
  }
  if (action.type === 'status') status.bytes = files.reduce((sum, file) => sum + file.bytes, 0)
  else {
    // Discount replaced or interrupted writes before deciding whether another preview must go.
    if (action.type === 'clear') current.clear()
    for (const file of current.values()) status.bytes += file.bytes
    for (const file of files.reverse()) {
      if (current.get(file.key) === file) {
        if (keep.has(file.id) || status.bytes <= status.limit) continue
        current.delete(file.key)
        status.bytes -= file.bytes
      }
      await rm(join(dir, file.id), { force: true })
    }
  }
  const keyOf = fingerprints(input, cut, videos)
  for (const { target, key, bytes, id } of current.values()) {
    if ((await keyOf(target)) !== key) continue
    const url = `${input.base}film-cache/${id}`
    if ('asset' in target) status.proxies.push({ asset: target.asset, url, bytes })
    else status.renders.push({ range: target.range, url, bytes })
  }
  return status
}
