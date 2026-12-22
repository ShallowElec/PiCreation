/**
 * A server's export under watch. One that gets no further is given up on, as everyone else's films wait for it and a
 * rented machine stays on for it: an FFmpeg that hangs in a driver never ends, not even once it is killed. So is one
 * that leaves the disk too little room, where everyone's projects are saved.
 */
import { DISK_FULL } from '../diskFloor'
import { KernelError } from '../shared/rpc'
import type { FilmWork } from './jobs'
import type { FilmRuntime } from './render'

type Process = FilmRuntime['process']

/** How often it is looked at. */
const LOOK_MS = 5_000

/**
 * For how long an export of `filmMs` may seem to stand still. FFmpeg says nothing while it puts the finished file in
 * order, nor does ffprobe while it counts the film's frames, which may take a small server longer than the film is.
 */
const stillFor = (filmMs: number) => 10 * 60_000 + 3 * filmMs

/** Where FFmpeg says it is. How fast it is, it goes on saying while it stands still. */
const REACHED = /\b(frame|total_size|out_time_us|time)=\s*(\S+)/g

/**
 * Does `work`, the export of a film of `filmMs`, unless the disk is `full`. What it runs, it runs through `heard`, which
 * follows how far that gets.
 */
export async function watched<T>(
  { signal, progress }: FilmWork,
  filmMs: number,
  full: () => Promise<boolean>,
  work: (at: FilmWork, heard: (process: Process) => Process) => Promise<T>,
): Promise<T> {
  const stop = new AbortController()
  const given = Promise.withResolvers<never>()
  const reached = new Map<string, string>()
  let still = 0
  const heard = (process: Process): Process => ({
    async run(spec) {
      still = 0
      try {
        return await process.run({
          ...spec,
          onLine(stream, line) {
            for (const [, what = '', at = ''] of line.matchAll(REACHED)) {
              if (reached.get(what) !== at) still = 0
              reached.set(what, at)
            }
            spec.onLine?.(stream, line)
          },
        })
      } finally {
        still = 0
      }
    },
  })
  const giveUp = (why: unknown) => {
    // Before what it runs is told to stop, which may never answer that.
    given.reject(why)
    stop.abort()
  }
  const room = async () => {
    if (await full()) throw new KernelError('refused', DISK_FULL)
  }
  // Before the other looks: until the work is under way, no one hears them give up.
  await room()
  const look = setInterval(() => {
    still += LOOK_MS
    if (still >= stillFor(filmMs)) giveUp(new KernelError('unavailable', '长时间没有进展，已停止，请重试'))
    room().catch(giveUp)
  }, LOOK_MS)
  try {
    return await Promise.race([work({ signal: AbortSignal.any([signal, stop.signal]), progress }, heard), given.promise])
  } finally {
    clearInterval(look)
  }
}
