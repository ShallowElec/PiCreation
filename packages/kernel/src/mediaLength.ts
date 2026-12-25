/**
 * How long a video or sound file lasts, as its own tables have it. An engine tells what it was asked for or what it meant
 * to make, and only the FFmpeg component, which not everybody has, could measure the file.
 */
import { fileTiming } from './label/file'

/**
 * What the file says of its tracks and length. What its engine `told` counts where that is one frame more: a writer
 * that is not told how long a frame shows ends the file as the last begins.
 */
export async function mediaTiming(path: string, told?: { duration?: number; fps?: number }) {
  const timing = await fileTiming(path)
  if (timing.duration !== undefined && told?.duration && told.fps) {
    // Such a file may round its length to the millisecond.
    const more = told.duration - timing.duration
    if (more > 0 && more <= 1 / told.fps + 0.001) timing.duration = told.duration
  }
  return timing
}
