/**
 * Where the camera of the task `camera-angle` stands, in the words Qwen-Image-Edit-2511's Multiple-Angles LoRA was
 * trained on (huggingface.co/fal/Qwen-Image-Edit-2511-Multiple-Angles-LoRA): 8 directions, 4 heights and 3 distances.
 * An angle between two of them is asked for as the nearer one.
 */
import type { GenerateRequest } from '@picreation/plugin-api'

/** Every 45° round the scene, from its front by way of its right side. */
const DIRECTIONS = [
  'front view',
  'front-right quarter view',
  'right side view',
  'back-right quarter view',
  'back view',
  'back-left quarter view',
  'left side view',
  'front-left quarter view',
]

type Words = [at: number, words: string]

/** In degrees above eye level. */
const HEIGHTS: Words[] = [
  [-30, 'low-angle shot'],
  [0, 'eye-level shot'],
  [30, 'elevated shot'],
  [60, 'high-angle shot'],
]

const DISTANCES: Words[] = [
  [0.6, 'close-up'],
  [1, 'medium shot'],
  [1.8, 'wide shot'],
]

const nearest = (known: Words[], at: number) => known.reduce((a, b) => (Math.abs(b[0] - at) < Math.abs(a[0] - at) ? b : a))[1]

/** The LoRA's words for the angle in a request's `params`; throws when one of the three numbers is not there. */
export function angleWords({ azimuth, elevation, distance }: NonNullable<GenerateRequest['params']> = {}): string {
  if (typeof azimuth !== 'number' || typeof elevation !== 'number' || typeof distance !== 'number') throw new Error('未指定机位')
  const turn = ((azimuth % 360) + 360) % 360
  return ['<sks>', DIRECTIONS[Math.round(turn / 45) % 8], nearest(HEIGHTS, elevation), nearest(DISTANCES, distance)].join(' ')
}
