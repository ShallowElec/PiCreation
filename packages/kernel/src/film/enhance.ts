import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { loadSharp } from '../loadSharp'
import { enhanceProblem, enhanceSizeProblem, type EnhanceOp } from '../shared/enhance'
import type { ProductionResult } from '../shared/production'
import { KernelError } from '../shared/rpc'
import { endOf, type Cut } from '../shared/timeline'
import type { ProductionInput } from './productionInput'
import type { FilmRuntime } from './render'
import { soundWindow } from './render'
import { clipFile, replacedVideo, videoEncoding, videoRun } from './workingMedia'

type Work = Awaited<ReturnType<typeof clipFile>>
const labels = {
  deflicker: '去闪烁',
  stabilize: '防抖',
  denoise: '降噪',
  sharpen: '锐化',
  interpolate: '运动补帧',
  upscale: '放大',
  bridge: '镜头间补帧',
}
const extension = (alpha: boolean) => (alpha ? 'webm' : 'mp4')
const clock = (fps: number) => `settb=1/${fps},setpts=N`
const motion = (fps: number) => `minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`

/** Most picture filters only negotiate opaque YUV. Keep the mask in step across a temporal change too. */
function filtered(alpha: boolean, color: string, mask = 'null'): string {
  if (!alpha) return `format=yuv420p,${color}[v]`
  return `format=yuva420p,split[c][a];[c]format=yuv420p,${color}[rgb];[a]alphaextract,${mask},format=gray[opacity];[rgb][opacity]alphamerge=shortest=1[v]`
}

async function encoded(
  input: ProductionInput,
  work: Work,
  graph: string,
  options: { fps?: number; slow?: number; extra?: string; alpha?: boolean } = {},
) {
  const { fps = input.cut.fps, slow = 1, extra, alpha = work.alpha } = options
  const file = join(dirname(work.path), `enhanced.${extension(alpha)}`)
  const audio: string[] = []
  const map: string[] = []
  if (work.wav) {
    audio.push('-i', work.wav)
    map.push('-map', extra ? '2:a:0' : '1:a:0')
    if (slow !== 1) {
      const frames = work.clip.frames * slow
      const samples = Math.round((frames * 48_000) / input.cut.fps)
      const filters = soundWindow({ ...work.clip, inFrame: 0, frames, retime: undefined, speed: 1 / slow }, input.cut.fps)
      map.push('-af', [...filters, `apad=whole_len=${samples}`, `atrim=end_sample=${samples}`, 'asetpts=N/SR/TB'].join(','))
    }
  }
  const frames = Math.ceil((work.clip.frames * slow * fps) / input.cut.fps)
  await input.room(work.width * work.height * frames)
  const progress = (frame: number) => input.progress(0.2 + 0.7 * Math.min(1, frame / frames))
  await videoRun(
    input,
    [
      '-threads',
      '1',
      '-i',
      work.path,
      ...(extra ? ['-i', extra] : []),
      ...audio,
      '-filter_complex',
      graph,
      '-map',
      '[v]',
      ...map,
      '-r',
      String(fps),
      ...videoEncoding(alpha),
      file,
    ],
    '画面处理失败，请检查 FFmpeg 是否支持所选滤镜和 VP9 编码',
    extra ? undefined : progress,
  )
  return file
}

async function corrected(input: ProductionInput, work: Work, op: Extract<EnhanceOp, { strength?: number }>) {
  const strength = op.strength ?? 3
  let filter: string
  switch (op.action) {
    case 'deflicker': {
      const size = Math.min(work.clip.frames, strength * 2 + 1)
      filter = `deflicker=size=${size}:mode=am`
      break
    }
    case 'denoise':
      // The bundled LGPL build lacks hqdn3d. Include adjacent frames for temporal as well as spatial denoising.
      filter = `fftdnoiz=sigma=${strength}:prev=1:next=1`
      break
    case 'sharpen':
      filter = `unsharp=5:5:${strength / 4}:5:5:0`
      break
    case 'stabilize': {
      if (work.alpha) {
        // Estimate motion once: independently stabilizing the mask would shear it off the colours.
        const local = { ...input, dir: dirname(work.path) }
        await videoRun(
          local,
          [
            '-i',
            work.path,
            '-map',
            '0:v:0',
            '-vf',
            `format=yuv420p,vidstabdetect=shakiness=${strength * 2}:result=motion.trf`,
            '-f',
            'null',
            '-',
          ],
          '透明视频防抖需要 FFmpeg 的 vidstab 滤镜',
        )
        filter = `vidstabtransform=input=motion.trf:smoothing=${strength * 3}`
        return encoded(local, work, `[0:v]${filtered(true, filter, `format=yuv420p,${filter}`)}`)
      }
      filter = `deshake=contrast=${140 - strength * 20}:edge=mirror`
      break
    }
  }
  return encoded(input, work, `[0:v]${filtered(work.alpha, filter)}`)
}

/** Two extra samples let the motion estimator flush the final interval without losing the last visible frame. */
async function interpolated(input: ProductionInput, work: Work, fps: number, slow: number) {
  const frames = Math.ceil((work.clip.frames * slow * fps) / input.cut.fps)
  const filter = `tpad=stop_mode=clone:stop=2,${clock(input.cut.fps)}*${slow},${motion(fps)},trim=end_frame=${frames},${clock(fps)}`
  return encoded(input, work, `[0:v]${filtered(work.alpha, filter, filter)}`, { fps, slow })
}

/** Seek just before a known working-file frame to avoid rounding past its timestamp, including WebM's millisecond clock. */
const at = (frame: number, fps: number) => ['-ss', String(Math.max(0, (frame - 0.5) / fps))]

/** Interpolate only between the two untouched anchors. The cut, both clip IDs and the entire soundtrack stay put. */
async function bridge(input: ProductionInput, left: Work, right: Work, frames: number) {
  if (left.width !== right.width || left.height !== right.height) throw new KernelError('invalid', '两段视频的原始画面尺寸须一致')
  const { fps } = input.cut
  const alpha = left.alpha || right.alpha
  const first = Math.floor(frames / 2)
  const prefix = left.clip.frames - first
  const skip = frames - first
  const between = join(dirname(left.path), 'between.mkv')
  const anchor = (i: number) => `[${i}:v]trim=end_frame=1,setpts=PTS-STARTPTS,setsar=1,format=${alpha ? 'yuva420p' : 'yuv420p'}[p${i}];`
  // The anchors are one interval apart. Duplicate bookends supply the neighbours used by bidirectional estimation.
  const gap = frames + 1
  const flow = `tpad=start=1:start_mode=clone:stop=2:stop_mode=clone,${clock(fps)}*${gap},${motion(fps)}:scd=none,trim=start_frame=${gap + 1}:end_frame=${2 * gap},${clock(fps)}`
  const graph = `${anchor(0)}${anchor(1)}[p0][p1]concat=n=2:v=1:a=0,${filtered(alpha, flow, flow)}`
  await input.room(left.width * left.height * frames * (alpha ? 4 : 2))
  await videoRun(
    input,
    [
      ...at(prefix - 1, fps),
      '-i',
      left.path,
      ...at(skip, fps),
      '-i',
      right.path,
      '-filter_complex',
      graph,
      '-map',
      '[v]',
      '-c:v',
      'ffv1',
      '-threads',
      '1',
      '-pix_fmt',
      alpha ? 'bgra' : 'yuv420p',
      between,
    ],
    '无法补出衔接帧，请检查 FFmpeg 是否支持 minterpolate 运动估计',
  )
  const format = `setsar=1,format=${alpha ? 'yuva420p' : 'yuv420p'},${clock(fps)}`
  const joinClips = (head: string, tail: string) => `${head},${format}[h];${tail},${format}[t];[h][t]concat=n=2:v=1:a=0,${clock(fps)}[v]`
  const options = { extra: between, alpha }
  input.progress(0.5)
  const a = await encoded(input, left, joinClips(`[0:v]trim=end_frame=${prefix}`, `[1:v]trim=end_frame=${first}`), options)
  input.progress(0.7)
  const b = await encoded(input, right, joinClips(`[1:v]trim=start_frame=${first}`, `[0:v]trim=start_frame=${skip}`), options)
  const cut = await replacedVideo(input, left.clip, a, [right.clip.source!.asset], { ...left, alpha })
  return replacedVideo({ ...input, cut }, right.clip, b, [left.clip.source!.asset], { ...right, alpha })
}

const missing = '需要本机 PATH 中的 realesrgan-ncnn-vulkan、配套的 realesrgan-x4plus 模型和 Vulkan 设备；不会自动安装或下载'
const pattern = (dir: string) => join(dir.replaceAll('%', '%%'), '%08d.png')

async function ncnn(input: ProductionInput, runtime: FilmRuntime, dir: string, images?: string, native?: string) {
  const { signal } = input
  let known = false
  const args =
    images && native ? ['-i', images, '-o', native, '-n', 'realesrgan-x4plus', '-s', '4', '-f', 'png', '-t', '128', '-j', '1:1:1'] : ['-h']
  const ended = await runtime.process
    .run({
      name: 'Real-ESRGAN',
      command: 'realesrgan-ncnn-vulkan',
      signal,
      cwd: dir,
      args,
      ...(!images && {
        timeoutMs: 10_000,
        onLine: (_stream: string, line: string) => {
          if (line.includes('realesrgan-x4plus')) known = true
        },
      }),
    })
    .catch((error: unknown) => {
      signal.throwIfAborted()
      throw new KernelError('unavailable', missing, { cause: error })
    })
  signal.throwIfAborted()
  // The standalone build prints supported models to stderr and exits non-zero for help.
  if (images ? ended.code !== 0 : !known) throw new KernelError('unavailable', missing, { cause: ended.tail.at(-1) })
}

/** The x4plus weights always produce a 4× frame, even for a 2× request. Never substitute a resize for inference. */
async function upscale(input: ProductionInput, work: Work, scale: 2 | 4) {
  const {
    signal,
    cut: { fps },
  } = input
  const { width, height, alpha } = work
  const runtime = await input.runtime()
  const dir = dirname(work.path)
  const images = join(dir, 'in')
  const native = join(dir, 'out')
  const sharp = await loadSharp()
  const files: string[] = []
  // Bound both the number of PNGs on disk and the number of frames waiting on a GPU.
  const perFrame = width * height * 17 * 4
  const step = Math.max(1, Math.min(64, Math.floor((512 * 1024 ** 2) / perFrame)))
  const count = work.clip.frames
  for (let from = 0; from < count; from += step) {
    signal.throwIfAborted()
    const size = Math.min(count - from, step)
    await input.room(perFrame * size)
    await mkdir(images)
    await mkdir(native)
    try {
      await videoRun(
        input,
        [
          ...at(from, fps),
          '-i',
          work.path,
          '-map',
          '0:v:0',
          '-frames:v',
          String(size),
          '-threads',
          '1',
          '-pix_fmt',
          alpha ? 'rgba' : 'rgb24',
          '-start_number',
          '1',
          pattern(images),
        ],
        '无法拆分要放大的画面',
      )
      await ncnn(input, runtime, dir, images, native)
      // Some NCNN builds exit successfully even when one frame failed. image2 would stop silently at the gap.
      const made = await readdir(native)
      if (made.length !== size) throw new KernelError('unavailable', 'Real-ESRGAN 输出帧不完整，请检查本机模型、显存和磁盘空间')
      for (const image of made) {
        signal.throwIfAborted()
        const info = await sharp(join(native, image)).metadata()
        if (info.width !== width * 4 || info.height !== height * 4 || (alpha && !info.hasAlpha))
          throw new KernelError('unavailable', 'Real-ESRGAN 未返回完整的 4 倍画面或透明通道')
      }
      const part = `up-${files.length}.${extension(alpha)}`
      const resize = scale === 4 ? [] : ['-vf', `scale=${width * scale}:${height * scale}:flags=lanczos,setsar=1`]
      await videoRun(
        input,
        ['-framerate', String(fps), '-start_number', '1', '-i', pattern(native), ...resize, ...videoEncoding(alpha), join(dir, part)],
        '放大后的画面合成失败，请检查 FFmpeg 的 VP9 编码支持',
      )
      const us = (frame: number) => Math.round((frame * 1e6) / fps)
      files.push(`file ${part}\nduration ${(us(from + size) - us(from)) / 1e6}\n`)
      input.progress(0.2 + (0.65 * (from + size)) / count)
    } finally {
      await rm(images, { recursive: true, force: true })
      await rm(native, { recursive: true, force: true })
    }
  }
  const list = join(dir, 'up.txt')
  await writeFile(list, files.join(''), { signal })
  const path = join(dir, `enhanced.${extension(alpha)}`)
  const audio = work.wav ? ['-i', work.wav, '-map', '0:v:0', '-map', '1:a:0', '-c:a', alpha ? 'libopus' : 'aac', '-b:a', '192k'] : []
  await videoRun(input, ['-f', 'concat', '-safe', '1', '-i', list, ...audio, '-c:v', 'copy', path], '无法合并放大后的画面和原声')
  return replacedVideo(input, work.clip, path, [], { width: width * scale, height: height * scale, audio: work.audio, alpha })
}

export async function enhance(input: ProductionInput, op: EnhanceOp): Promise<ProductionResult> {
  input.signal.throwIfAborted()
  const problem = enhanceProblem(input.cut, op)
  if (problem) throw new KernelError('invalid', problem)
  if (op.action === 'upscale') {
    if (!input.local) throw new KernelError('refused', '只能在拥有项目的本机使用 Real-ESRGAN')
    await ncnn(input, await input.runtime(), input.dir)
  }
  const work = await clipFile(input, op.id)
  const size = enhanceSizeProblem(op.action, work.width, work.height)
  if (size) throw new KernelError('invalid', size)
  input.progress(0.2)
  const title = labels[op.action]
  const affected = [work]
  let cut: Cut, notice: string
  if (op.action === 'bridge') {
    const right = await clipFile(input, op.next)
    cut = await bridge(input, work, right, op.frames)
    affected.push(right)
    notice = `已在剪辑点前后插补共 ${op.frames} 帧，原声和片长不变。两侧原有调色、变换仍分别生效，请复核边界。`
  } else if (op.action === 'upscale') {
    cut = await upscale(input, work, op.scale)
    notice = `已用本机 Real-ESRGAN 放大至 ${work.width * op.scale} × ${work.height * op.scale}，剪辑尺寸未变。`
  } else if (op.action === 'interpolate') {
    const slow = op.slow ?? 1
    const fps = op.fps ?? (op.slow ? input.cut.fps : Math.min(input.cut.fps * 2, 120))
    const path = await interpolated(input, work, fps, slow)
    cut = await replacedVideo(input, work.clip, path, [], { ...work, fps, slow })
    notice = `已用运动估计补帧至 ${fps} fps，剪辑仍为 ${cut.fps} fps。${op.slow ? `画面和原声时长变为 ${slow} 倍，请复核后续同步。` : '高帧率文件可在素材中复用。'}`
  } else {
    const path = await corrected(input, work, op)
    cut = await replacedVideo(input, work.clip, path, [], work)
    notice = `已完成${title}（强度 ${op.strength ?? 3}），保留原声、剪辑时长及可编辑效果。`
  }
  input.signal.throwIfAborted()
  const point = op.action === 'bridge' ? endOf(work.clip) - Math.floor(op.frames / 2) : work.clip.start
  const comparisons = affected.map(({ clip }) => {
    const changed = cut.clips.find((item) => item.id === clip.id) ?? cut.overlays!.find((item) => item.id === clip.id)!
    return { frame: Math.max(point, clip.start), before: clip.source!, after: changed.source! }
  })
  return {
    cut,
    notices: [notice],
    comparisons,
    materials: comparisons.map(({ after }) => after),
    points: [{ frame: point, item: op.id, label: `${work.clip.name} · ${title}` }],
  }
}
