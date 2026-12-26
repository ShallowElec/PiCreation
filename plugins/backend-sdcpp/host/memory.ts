/**
 * How a model is kept within a graphics card's memory, for the ones that say how little they run in (`Least`). Left to
 * itself sd.cpp plans each run with what is free at that moment, which on an 8 GB card followed four pictures in a
 * server's first run and ran out of memory in a later one. Told a limit it goes over it by up to 2 GB, as far as that is
 * free. The figures are FLUX.2 klein 4B's, measured with more and less of an NVIDIA card's memory free, by which
 * Qwen-Image-Edit-2511 ran too.
 */
import type { GpuDevice } from '@picreation/plugin-api'

export const GIB = 2 ** 30

/** What a model needs: free on a card with memory of its own, or in all of a computer whose GPU shares the computer's. */
export interface Least {
  free: number
  shared: number
}

/** What sd-server was started with of the card, for a model kept within what is free. */
export interface Room {
  /** The size of the model's files. */
  bytes: number
  /** What was free before it started. */
  free: number
  /** The most it may use, in GiB, when not all of the model fits. */
  limit?: number
  /** What it and the other programs had in use once its last run was over. */
  used?: number
}

/** What a picture takes beside the weights when nothing limits it: klein's files are 4.9 GB, and 9.0 GB were in use. */
export const WORKING = 4 * GIB
/** Free besides, as the kernel wants before it gives a turn on the GPU. */
const SPARE = GIB
/** The share of what is free that is its limit, so what it goes over by still fits. */
const SHARE = 0.7
/** The least free with which klein ran under a limit of 5 GiB. It can follow three pictures and more with that, but not with 4. */
const FIVE = 5.5 * GIB
/** The share of a card that the system and other programs hold, where its driver does not say what is in use. */
const TAKEN = 0.1
/** The least free with which a run could follow four pictures. Three took nearly as much, 5.5 GiB, and two ran with 5.4. */
const MANY_PICTURES = 5.75 * GIB

/** Measured free memory for klein, including the reference latents for this run. */
export const kleinFree = (pictures: number) =>
  pictures >= 4 ? MANY_PICTURES : pictures === 3 ? FIVE : pictures === 2 ? Math.floor(5.4 * GIB) : 5 * GIB

export const gib = (bytes: number) => `${(bytes / GIB).toFixed(1)} GB`

/** `devices` as large as they may be, where a driver does not say how large: a model is not taken away on a guess. */
export const atMost = (devices: GpuDevice[]) => devices.map((d) => ({ ...d, totalBytes: d.mostBytes ?? d.totalBytes }))

/** The size of the largest of `devices`. */
const largest = (devices: GpuDevice[]) => Math.max(0, ...devices.map((d) => d.totalBytes))

/**
 * What a model that needs `least` asks for, in words, when the machine's `devices` are too small for it, however little
 * others hold of them. Undefined `devices`, of a driver that does not answer, are not.
 */
export function tooSmall(devices: GpuDevice[] | undefined, least: Least): string | undefined {
  if (!devices) return undefined
  if (devices.some((d) => d.unified)) return largest(devices) < least.shared ? `需要 ${least.shared / GIB} GB 内存` : undefined
  const card = least.free / (1 - TAKEN)
  return largest(devices) < card ? `需要 ${Math.ceil(card / GIB)} GB 显存` : undefined
}

/** How many pictures a run can follow at once on `devices`, of the `most` its model takes. */
export const picturesOn = (devices: GpuDevice[] | undefined, most: number) =>
  devices && largest(devices) * (1 - TAKEN) < MANY_PICTURES ? Math.min(2, most) : most

/** The memory in use on `devices`, as far as their drivers say. */
export const inUse = (devices: GpuDevice[]) => devices.reduce((sum, d) => sum + (d.usedBytes ?? 0), 0)

/** The most sd-server may use for a model of `bytes` with `free` bytes free, in whole GiB as `--max-vram` takes it; undefined when all of it fits. */
function limitFor(bytes: number, free: number): number | undefined {
  if (bytes + WORKING + SPARE <= free) return undefined
  return Math.max(free >= FIVE ? 5 : 0, Math.round((SHARE * free) / GIB))
}

/**
 * The room a server started now has for a model of `bytes`, on the card with the most free, which is the one sd.cpp
 * takes. Undefined where nothing is known of a card, or the GPU shares the computer's memory, which sd.cpp keeps within
 * by itself.
 */
export function roomOn(devices: GpuDevice[], bytes: number): Room | undefined {
  const cards = devices.filter((d) => !d.unified)
  if (!cards.length) return undefined
  const free = Math.max(...cards.map((d) => d.totalBytes - (d.usedBytes ?? TAKEN * d.totalBytes)))
  const limit = limitFor(bytes, free)
  return { bytes, free, ...(limit === undefined ? {} : { limit }) }
}

/**
 * Whether a server still has its `room` now that `used` bytes are in use: what others took or gave back since its last
 * run is little, or leaves it the same limit.
 */
export function holds({ bytes, free, limit, used: before }: Room, used: number, minimum = 0): boolean {
  if (before === undefined) return false
  const freed = before - used
  // A server started under a four-GiB limit cannot follow three pictures even if memory has since been freed.
  if (minimum && (free + freed < minimum || (minimum >= FIVE && limit !== undefined && limit < 5))) return false
  return Math.abs(freed) <= SPARE || limitFor(bytes, free + freed) === limit
}

/** By how many bytes a part of a run was too large for what the card had left, and for what its limit had; below 0 where it was not. */
export interface Short {
  card: number
  limit: number
}

/** How much must be free for a server to have what a run was `short` of in its `room`. */
export function neededFor({ free, limit }: Room, short: Short): number {
  if (limit === undefined || short.limit <= 0) return free + short.card
  const next = Math.ceil(limit + short.limit / GIB)
  const least = ((next - 0.5) * GIB) / SHARE
  return Math.max(free + short.card, next <= 5 ? Math.min(FIVE, least) : least)
}

/** That `needed` bytes must be free where `free` are, rounded so that the first never reads as no more than the second. */
export function tooLittle(needed: number, free: number): string {
  const tenths = (bytes: number) => (10 * bytes) / GIB
  return `显存不足：需要 ${gib((Math.ceil(tenths(needed)) * GIB) / 10)}，可用 ${gib((Math.floor(tenths(free)) * GIB) / 10)}`
}
