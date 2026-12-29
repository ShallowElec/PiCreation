import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BUNDLE_LIMIT } from '../bundle'
import { loadSharp } from '../loadSharp'
import { labelledPicture } from '../shared/aiLabel'
import { privateText } from '../shared/creationMedia'
import { cleanName } from '../shared/delivery'
import { finishEdit } from '../shared/editCut'
import { frameSections, type FrameFilesOp } from '../shared/frameFiles'
import type { ProductionResult } from '../shared/production'
import { KernelError } from '../shared/rpc'
import { pictureLength, type FilmClip } from '../shared/timeline'
import { ZipWriter } from '../zip'
import { decimal, inputOf, partsOf, pictureOf } from './composite'
import type { ProductionInput } from './productionInput'
import { prepareFrames, probe, renderCut } from './render'

/** One editable exposure per ref: no intermediate codec, frame-rate rounding or preview media. */
async function sequence(input: ProductionInput, op: Extract<FrameFilesOp, { action: 'import' }>): Promise<ProductionResult> {
  const { cut, signal } = input
  if (cut.locked.includes('picture')) throw new KernelError('invalid', '画面轨已锁定')
  const images = new Map(input.media().map(({ ref, source }) => [ref, source]))
  const checked = new Set<string>()
  const group = input.newId()
  const hold = op.hold ?? 1
  const clips: FilmClip[] = []
  const sharp = await loadSharp()
  for (const [i, ref] of op.refs.entries()) {
    signal.throwIfAborted()
    const source = images.get(ref)
    if (source?.kind !== 'image') throw new KernelError('invalid', `第 ${i + 1} 张不是项目内的图片`)
    if (!checked.has(ref)) {
      const path = await input.resolve(source.asset)
      if (!path) throw new KernelError('not-found', `找不到第 ${i + 1} 张原图，请重新连接素材`)
      const metadata = await sharp(path)
        .metadata()
        .catch(() => undefined)
      if (!metadata || (metadata.pages ?? 1) > 1) throw new KernelError('invalid', `第 ${i + 1} 张不是可读取的静帧图片`)
      checked.add(ref)
    }
    clips.push({
      id: input.newId(),
      group,
      source,
      name: source.name,
      inFrame: 0,
      frames: hold,
      speed: 1,
      fit: op.fit ?? 'contain',
      transition: 'cut',
      transitionFrames: 0,
      volume: 0,
    })
    input.progress((i + 1) / op.refs.length)
  }
  signal.throwIfAborted()
  const frame = pictureLength(cut)
  const frames = clips.length * hold
  return {
    cut: finishEdit(cut, { ...cut, clips: [...cut.clips, ...clips] }),
    notices: [`已在主轨末尾编组 ${clips.length} 张原图，每张 ${hold} 帧，共 ${frames} 帧（${cut.fps} 帧/秒）`],
    points: [{ frame, end: frame + frames, item: clips[0]!.id, label: '图片序列' }],
  }
}

const safeName = (text: string) => (privateText.test(text) ? '画面' : cleanName(text.slice(0, 64)))
const tooLarge = () => new KernelError('refused', '压缩包超过 4 GB，请缩小范围后分批导出')

type PlateRender = Parameters<typeof prepareFrames>[0] & Pick<ProductionInput, 'label' | 'progress' | 'room' | 'signal'>

/** Spool only one run of PNGs. In a MOV, the same lossless RGBA frames are packets, never a flattened MP4. */
async function plates(options: PlateRender, zip: ZipWriter, name: string, movie: boolean) {
  const { dir, range, signal, label, mark, runtime, room, progress } = options
  const { cut, clips, burn, ffmpeg, incomplete } = await prepareFrames(options)
  const frames = range.end - range.start
  const rawFrame = cut.width * cut.height * 4
  const batch = Math.max(1, Math.floor((512 * 1024 ** 2) / rawFrame))
  const parts = partsOf(clips, range, movie ? Infinity : batch)
  const tags = label === undefined ? [] : ['-movflags', '+use_metadata_tags', '-metadata', `AIGC=${label}`]
  const visible = mark && !movie ? 'everyFrame' : mark
  let bytes = 0
  for (const [i, part] of parts.entries()) {
    signal.throwIfAborted()
    await room(Math.min(BUNDLE_LIMIT, part.frames * rawFrame))
    const file = `plate-${i}.mov`
    const graph = pictureOf(part, cut, { alpha: true }, burn, visible)
    const written = await ffmpeg(
      [
        '-xerror',
        '-filter_complex_threads',
        '1',
        ...part.read.flatMap((input) => inputOf(input, cut)),
        '-filter_complex',
        graph,
        '-map',
        '[picture]',
        '-frames:v',
        String(part.frames),
        '-an',
        '-map_metadata',
        '-1',
        '-map_chapters',
        '-1',
        '-c:v',
        'png',
        '-pix_fmt',
        'rgba',
        '-threads:v',
        '2',
        ...(movie
          ? ['-fs', String(BUNDLE_LIMIT - bytes), ...(parts.length === 1 ? tags : []), file]
          : ['-start_number', String(part.start), 'frame-%08d.png']),
      ],
      part.read.map(({ clip }) => clip.name),
      (n) => progress((part.offset + Math.min(n, part.frames)) / frames),
    )
    if (incomplete.size) throw new KernelError('unavailable', '原片不完整，请重新连接后导出')
    if (movie) {
      bytes += (await stat(join(dir, file))).size
      if (bytes >= BUNDLE_LIMIT) throw tooLarge()
    }
    if (written !== part.frames) throw new KernelError('unavailable', '导出帧数与时间线不一致')
    if (movie) continue
    for (let frame = part.start; frame < part.end; frame++) {
      signal.throwIfAborted()
      const leaf = `frame-${String(frame).padStart(8, '0')}.png`
      const path = join(dir, leaf)
      const entry = `${name}/${leaf}`
      if (label === undefined) await zip.addFile(entry, path)
      else await zip.add(entry, await labelledPicture(await readFile(path, { signal }), label))
      await rm(path)
    }
  }
  if (!movie) return
  let output = join(dir, 'plate-0.mov')
  if (parts.length > 1) {
    await room(bytes)
    const list = parts.map(({ frames }, i) => `file plate-${i}.mov\nduration ${decimal(frames / cut.fps)}\n`).join('')
    await writeFile(join(dir, 'plates.txt'), list)
    await ffmpeg(['-f', 'concat', '-i', 'plates.txt', '-map', '0:v:0', '-c:v', 'copy', '-map_metadata', '-1', ...tags, 'film.mov'], [])
    output = join(dir, 'film.mov')
  }
  const video = await probe(runtime, output, signal, true)
  if (
    video?.pixelFormat !== 'rgba' ||
    video.frames !== frames ||
    video.width !== cut.width ||
    video.height !== cut.height ||
    Math.abs(video.fps - cut.fps) > 0.001
  )
    throw new KernelError('unavailable', '透明视频的通道、尺寸或帧数与剪辑不符，请检查 FFmpeg')
  await room(bytes)
  await zip.addFile(`${name}.mov`, output)
}

export async function frameFiles(input: ProductionInput, op: FrameFilesOp): Promise<ProductionResult> {
  const { cut, signal, label, resolve, room } = input
  signal.throwIfAborted()
  if (op.action === 'import') return sequence(input, op)
  const sections = frameSections(cut, input.episode, op)
  const total = sections.reduce((sum, { start, end }) => sum + end - start, 0)
  const format = { png: 'PNG 序列', alpha: '透明 MOV', mp4: 'MP4' }[op.format]
  const runtime = await input.runtime()
  const notices = new Set<string>()
  const delivery = await input.deliver(`${safeName(cut.name)} · ${format}.zip`, 'application/zip', async (send) => {
    const zip = new ZipWriter(async (chunk) => {
      signal.throwIfAborted()
      await send(chunk)
      signal.throwIfAborted()
    })
    let done = 0
    for (const [i, { name, start, end }] of sections.entries()) {
      signal.throwIfAborted()
      await room()
      const file = `${String(i + 1).padStart(Math.max(2, String(sections.length).length), '0')}-${safeName(name)}`
      const dir = await mkdtemp(join(input.dir, 'frames-'))
      const progress = (value: number) => input.progress((0.99 * (done + value * (end - start))) / total)
      const render = {
        cut,
        dir,
        runtime,
        resolve,
        room,
        progress,
        signal: AbortSignal.any([signal]),
        range: { start, end },
        mark: label !== undefined,
        ...(label !== undefined && { label }),
      }
      try {
        if (op.format === 'mp4') {
          const { output, inspection } = await renderCut({ ...render, format: 'mp4', captions: 'burn' })
          for (const warning of inspection.warnings) notices.add(warning.message)
          await room((await stat(output)).size)
          await zip.addFile(`${file}.mp4`, output)
        } else await plates(render, zip, file, op.format === 'alpha')
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
      done += end - start
    }
    await zip.finish()
  })
  input.progress(1)
  if (op.format !== 'mp4') notices.add('保留透明区域，不自动去背景，不含声音')
  if (op.split === 'marker') notices.add('单帧标记导出到下一标记或出点，范围标记按自身长度导出')
  if (op.split === 'scene') notices.add('仅导出已填写分镜场景的镜头，相邻同场景合并')
  return {
    delivery,
    notices: [`已导出 ${sections.length} 段${format}，共 ${total} 帧（${cut.fps} 帧/秒）`, ...notices],
    points: sections.map(({ name, start, end }) => ({ frame: start, end, label: safeName(name) })),
  }
}
