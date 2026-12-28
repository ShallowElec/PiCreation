import { identity, setKey, withoutChannels, type Keyframe, type TextStyle } from './motion'
import type { FilmClip } from './timeline'

export const cameraPresets = ['push', 'pull', 'left', 'right', 'handheld', 'still', 'closeUp'] as const
export type CameraPreset = (typeof cameraPresets)[number]

/** Replace just the camera movement, not a fade or the soundtrack. Pans overscan the frame to keep its edges covered. */
export function cameraKeys(clip: Pick<FilmClip, 'transform' | 'frames' | 'keyframes'>, preset: CameraPreset): Keyframe[] {
  let keys = clip.keyframes?.flatMap((key) => withoutChannels(key, ['x', 'y', 'scale', 'rotation']) ?? []) ?? []
  if (preset === 'still') return keys
  const base = clip.transform ?? identity
  const last = clip.frames - 1
  const shift = (n: number) => Math.max(-2, Math.min(2, n))
  const pose = (at: number, factor: number, x = 0, y = 0, angle = 0) => {
    keys = setKey(keys, Math.round(last * at), {
      x: shift(base.x + x * base.scale),
      y: shift(base.y + y * base.scale),
      scale: Math.min(8, base.scale * factor),
      rotation: Math.max(-3600, Math.min(3600, base.rotation + angle)),
      ease: 'smooth',
    })
  }
  if (preset === 'handheld') {
    // A short, repeatable path so choosing the same preset again never changes the shot.
    pose(0, 1.05)
    pose(0.16, 1.055, -0.006, 0.008, -0.25)
    pose(0.32, 1.06, 0.005, 0.002, 0.15)
    pose(0.48, 1.055, 0.002, -0.009, 0.24)
    pose(0.72, 1.05, -0.008, -0.003, -0.16)
    pose(0.85, 1.055, -0.003, 0.004, 0.09)
    pose(1, 1.05)
  } else if (preset === 'left' || preset === 'right') {
    const offset = preset === 'left' ? 0.06 : -0.06
    pose(0, 1.14, offset)
    pose(1, 1.14, -offset)
  } else {
    const scale = preset === 'closeUp' ? 1.55 : 1.15
    pose(0, preset === 'pull' ? scale : 1)
    pose(1, preset === 'pull' ? 1 : scale)
  }
  return keys
}

export const textPresets = {
  classic: { font: 'sans', size: 4.4, color: '#FFFFFF', outline: '#000000', stroke: 2, background: 'none', x: 50, y: 92 },
  cinema: { font: 'serif', size: 4, color: '#FFF0BE', outline: '#121212', stroke: 1.5, background: 'none', x: 50, y: 90 },
  boxed: { font: 'sans', size: 4.5, color: '#FFFFFF', outline: '#000000', stroke: 0, background: '#202020', x: 50, y: 90 },
  title: { font: 'serif', size: 9, color: '#FFFFFF', outline: '#111111', stroke: 2, background: 'none', x: 50, y: 55 },
} satisfies Record<string, TextStyle>
