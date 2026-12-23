/**
 * How long a video or sound file lasts, as its own tables have it. An engine tells what it was asked for or what it meant
 * to make, and only the FFmpeg component, which not everybody has, could measure the file.
 */
import { fileSeconds } from './label/file'

/**
 * The seconds that the MP4, WebM, WAV or MP3 at `path` lasts; undefined when it does not say. What its engine `told`
 * counts where that is one frame more: a writer that is not told how long a frame shows ends the file as the last begins.
 */
export async function mediaSeconds(path: string, told: { duration?: number; fps?: number } = {}): Promise<number | undefined> {
  const seconds = await fileSeconds(path)
  if (seconds === undefined) return undefined
  // Such a file may round its length to the millisecond.
  const more = (told.duration ?? 0) - seconds
  return told.duration && told.fps && more > 0 && more <= 1 / told.fps + 0.001 ? told.duration : seconds
}
