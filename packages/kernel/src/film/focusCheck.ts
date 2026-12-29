import type { ClipInput } from './composite'

export type FocusClip = Pick<ClipInput, 'clip' | 'path' | 'lane' | 'pictureEnd' | 'alpha' | 'hd'> & { width: number; height: number }
