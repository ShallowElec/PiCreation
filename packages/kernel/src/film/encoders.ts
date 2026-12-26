/** What the picture of an exported film is encoded with; on its own, so that plain Node can import it, as the packaged app's test does. */
import { availableParallelism } from 'node:os'
import type { ExportFormat, FilmCodec } from '../shared/filmExport'

/** A video encoder at a visually clean constant quality; left to its defaults, most aim at a low bitrate instead. */
export interface VideoEncoder {
  name: string
  codec: FilmCodec
  args: string[]
  /** For one that only takes frames in the graphics card's memory: what opens the card, and the filter that puts them there. */
  upload?: { device: string[]; filter: string }
}

// On many cores the scalers and software encoder together can run out of memory at 1080p even after the four-frame trial.
// SVT takes a level of parallelism, not x264's thread count. Leave smaller machines to the encoders' own sizing.
const softwareLimits = (option: string, value: string) =>
  availableParallelism() > 8 ? ['-filter_complex_threads', '8', option, value] : []

/** In the order they are tried. The computer's own H.264 comes first: an FFmpeg under the LGPL, as the app's is, has no libx264. */
export const VIDEO_ENCODERS: Record<ExportFormat, VideoEncoder[]> = {
  mp4: [
    {
      name: 'h264_nvenc',
      codec: 'H.264',
      args: ['-preset', 'p5', '-tune', 'hq', '-rc', 'vbr', '-cq', '19', '-b:v', '0', '-pix_fmt', 'yuv420p'],
    },
    { name: 'h264_qsv', codec: 'H.264', args: ['-global_quality', '20', '-pix_fmt', 'nv12'] },
    {
      name: 'h264_vaapi',
      codec: 'H.264',
      args: ['-rc_mode', 'CQP', '-qp', '20'],
      upload: { device: ['-init_hw_device', 'vaapi=card', '-filter_hw_device', 'card'], filter: 'format=nv12,hwupload' },
    },
    {
      name: 'h264_amf',
      codec: 'H.264',
      args: ['-quality', 'quality', '-rc', 'cqp', '-qp_i', '19', '-qp_p', '19', '-qp_b', '21', '-pix_fmt', 'yuv420p'],
    },
    { name: 'h264_mf', codec: 'H.264', args: ['-rate_control', 'quality', '-quality', '80', '-pix_fmt', 'nv12'] },
    // Intel Macs have no constant quality, which FFmpeg refuses there.
    { name: 'h264_videotoolbox', codec: 'H.264', args: ['-q:v', '65', '-pix_fmt', 'yuv420p'] },
    { name: 'libx264', codec: 'H.264', args: ['-crf', '18', '-pix_fmt', 'yuv420p', ...softwareLimits('-threads:v', '8')] },
    // A Mac without the hardware, as a virtual machine may be, still has Apple's encoder in software, and older Macs do not
    // play the AV1 that would come next. It has no constant quality either; the rate it picks by itself looks as good,
    // except for fast movement.
    { name: 'h264_videotoolbox', codec: 'H.264', args: ['-allow_sw', '1', '-pix_fmt', 'yuv420p'] },
    {
      name: 'libsvtav1',
      codec: 'AV1',
      args: ['-preset', '8', '-crf', '20', '-pix_fmt', 'yuv420p', ...softwareLimits('-svtav1-params', 'lp=3')],
    },
  ],
  webm: [
    {
      name: 'libvpx-vp9',
      codec: 'VP9',
      // Left alone, libvpx codes 1080p at a few frames a second, whatever the processor. Rows and tiles share the work out
      // among the cores; its realtime mode is four times as fast again, for a larger file, not a worse picture.
      args: [
        ...['-crf', '32', '-b:v', '0', '-pix_fmt', 'yuv420p'],
        ...['-deadline', 'realtime', '-cpu-used', '6', '-row-mt', '1', '-tile-columns', '6'],
      ],
    },
  ],
}
