import type { Bitmap } from './edits'
import type { Stack } from './layers'
import { loadSharp } from './loadSharp'
import { labelledPicture } from './shared/aiLabel'
import { KernelError } from './shared/rpc'

const FRAMES = 24
const LONG_EDGE = 720

/** Hold a single resized layer at a time. Depth follows visible order, so hiding a layer never moves the horizon. */
export async function parallax(
  stack: Stack,
  available: () => boolean,
  over: (frame: Bitmap, layer: Bitmap, left: number, top: number, opacity: number) => Promise<void>,
): Promise<Uint8Array> {
  const sharp = await loadSharp()
  const scale = Math.min(1, LONG_EDGE / Math.max(stack.width, stack.height))
  const width = Math.max(1, Math.round(stack.width * scale))
  const height = Math.max(1, Math.round(stack.height * scale))
  const stride = width * height * 4
  const data = Buffer.alloc(stride * FRAMES)
  const frames = Array.from({ length: FRAMES }, (_, i) => ({
    width,
    height,
    data: data.subarray(stride * i, stride * (i + 1)),
    phase: Math.sin((2 * Math.PI * i) / FRAMES),
  }))
  const layers = stack.layers.filter((p) => p.layer.visible && p.layer.opacity > 0)
  for (const [i, { source, layer }] of layers.entries()) {
    if (!available()) throw new KernelError('conflict', '项目已关闭，已停止制作视差动图')
    const w = Math.max(1, Math.round(width * layer.scale)),
      h = Math.max(1, Math.round(height * layer.scale))
    const left = Math.round(layer.x * width),
      top = Math.round(layer.y * height)
    const travel = (Math.max(1, width * 0.035) * i) / (layers.length - 1)
    if (left - travel >= width || left + w + travel <= 0 || top >= height || top + h <= 0) continue
    const pixels = await sharp(source.path, { limitInputPixels: 64 * 1024 * 1024 })
      .autoOrient()
      .resize(w, h, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .toColourspace('srgb')
      .ensureAlpha()
      .raw()
      .toBuffer()
    const picture = { width: w, height: h, data: pixels }
    for (const frame of frames) {
      if (!available()) throw new KernelError('conflict', '项目已关闭，已停止制作视差动图')
      if (i === 0 && frame !== frames[0]) frame.data.set(frames[0]!.data)
      else await over(frame, picture, left + Math.round(travel * frame.phase), top, layer.opacity)
    }
  }
  const bytes = await sharp(data, { raw: { width, height: height * FRAMES, pageHeight: height, channels: 4 } })
    .webp({ loop: 0, delay: Array<number>(FRAMES).fill(83), effort: 2, quality: 90 })
    .toBuffer()
  return stack.label ? labelledPicture(bytes, stack.label) : bytes
}
