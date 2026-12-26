import { rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { GenerateRequest, Made, ModelChoice } from '@picreation/plugin-api'
import { mediaSource, renderFrames } from './frames.ts'
import { picture } from './images.ts'
import { ffmpeg, run } from './run.ts'
import type { Execution } from './types.ts'

// Apply the app's edit-step size limit to the intermediate PNG as well as the final picture.
const SIDE = 16384
const tooLarge = (w: number, h: number) => Math.max(w, h) > SIDE || w * h > 64 * 1024 * 1024
const common = { tiers: ['standard'], takes: [], capabilities: ['upscale', 'video-upscale'], limits: { grid: 1, side: SIDE } }
export const upscaleChoices: ModelChoice[] = [
  { ...common, id: 'realesrgan', name: 'Real-ESRGAN', note: '照片与实拍视频，先放大 4 倍，再缩至目标尺寸。需要 Vulkan。' },
  { ...common, id: 'realcugan', name: 'Real-CUGAN', note: '插画与动画，轻度降噪，支持 CPU 和 Vulkan。' },
]

const NEED_INPUT = '超分放大需要一张图片或一个视频'

function taskOf(r: GenerateRequest) {
  if (r.model !== 'realesrgan' && r.model !== 'realcugan') return '请选择 NCNN 超分模型'
  if (!(r.kind === 'image' && r.task === 'upscale') && !(r.kind === 'video' && r.task === 'video-upscale'))
    return '超分模型只能用于图片或视频放大'
  if (r.init || r.control || r.mask || r.firstFrame || r.lastFrame || r.references?.length) return NEED_INPUT
  if ([r.width, r.height].some((n) => !Number.isInteger(n) || n < 1)) return '超分放大的目标宽高必须是正整数'
  if (tooLarge(r.width, r.height)) return '超分放大的目标尺寸单边不能超过 16384 像素，总计不能超过 64 MP'
  // Edit plans have the target size but no file or factor yet.
  if (!r.media && !r.params) return
  if (r.media?.length !== 1 || !r.media[0]) return NEED_INPUT
  if (r.kind === 'image' && !/\.(?:png|jpe?g|webp)$/i.test(r.media[0])) return '超分放大只接受 PNG、JPEG 或 WebP 图片'
  const factor = r.params?.['factor']
  if (factor !== 2 && factor !== 4) {
    if (r.kind === 'video') return '视频超分只支持放大 2 倍或 4 倍'
    if (factor !== 1.5 && factor !== 3) return '图片超分只支持放大 1.5、2、3 或 4 倍'
  }
  // The x4plus model always allocates a 4× result, even when the requested output is smaller.
  const scale = r.model === 'realesrgan' ? 4 : Math.ceil(factor)
  const width = Math.round(r.width / factor)
  const height = Math.round(r.height / factor)
  if (Math.round(width * factor) !== r.width || Math.round(height * factor) !== r.height) return '超分放大的目标尺寸与所选倍数不符'
  if (tooLarge(width * scale, height * scale)) return '模型原生放大后的画面超过 16384 像素或 64 MP，请先缩小输入或选择更低倍率的模型'
  return { input: r.media[0], factor, scale, width, height }
}

export function upscaleProblem(r: GenerateRequest): string | undefined {
  const task = taskOf(r)
  if (typeof task === 'string') return task
}

export async function upscale(e: Execution): Promise<Made> {
  const r = e.request
  const task = taskOf(r)
  if (!task || typeof task === 'string') throw new Error(task ?? NEED_INPUT)
  const { input, factor, scale, width, height } = task
  const photo = r.model === 'realesrgan'
  if (photo && e.cpu) throw new Error('Real-ESRGAN 需要 Vulkan，请切换设备或改用 Real-CUGAN')
  // In Real-CUGAN 20220728, -1 selects the conservative weights at every native scale.
  const options = ['-m', photo ? 'models' : 'models-se', '-n', photo ? 'realesrgan-x4plus' : '-1', '-s', String(scale), '-f', 'png']
  const resize = scale === factor ? [] : ['-vf', `scale=${r.width}:${r.height}:flags=lanczos,setsar=1`]
  const source = r.kind === 'image' && /\.png$/i.test(input) ? await picture(input) : await mediaSource(e, input)
  if (source.width !== width || source.height !== height) throw new Error('超分放大的目标尺寸与输入画面和倍数不符')
  if ('input' in source && r.kind === 'video') return renderFrames(e, source, { options: () => options, resize })

  const file = join(r.dir, 'image.png')
  const native = resize.length ? join(r.dir, 'native.png') : file
  try {
    await run(e, ['-i', input, '-o', native, ...options], dirname(e.command))
    const output = await picture(native)
    if (output.width !== width * scale || output.height !== height * scale) throw new Error('NCNN 输出的图片与超分倍率不符')
    if (!resize.length) return { outputs: [output] }
    await ffmpeg(e, ['-v', 'error', '-nostdin', '-xerror', '-i', native, ...resize, '-pix_fmt', 'rgba', '-frames:v', '1', file])
    const resized = await picture(file)
    if (resized.width !== r.width || resized.height !== r.height) throw new Error('图片缩放后的尺寸与目标尺寸不符')
    return { outputs: [resized] }
  } catch (error) {
    await rm(file, { force: true })
    throw error
  } finally {
    if (native !== file) await rm(native, { force: true })
  }
}
