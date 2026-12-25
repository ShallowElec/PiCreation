import { pictureClip } from '@picreation/kernel/shared/assemble'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { randomId } from '../bridge'

export const makePicture = (fps: number, source?: FilmSource) => pictureClip(randomId(), fps, source)

export function timecode(frame: number, fps: number) {
  const s = Math.floor(frame / fps)
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60, frame % fps].map((value) => String(value).padStart(2, '0')).join(':')
}
