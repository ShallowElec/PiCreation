/**
 * The widths thumbnails come in, in pixels: powers of two, so a page zooming smoothly asks for a handful of sizes and the
 * kernel makes and keeps no more than five of each picture.
 */
export const THUMB_WIDTHS = [64, 128, 256, 512, 1024] as const

export type ThumbWidth = (typeof THUMB_WIDTHS)[number]

export const isThumbWidth = (width: number): width is ThumbWidth => (THUMB_WIDTHS as readonly number[]).includes(width)

/**
 * The narrowest thumbnail that covers `screenPx` CSS pixels on a screen with `dpr` device pixels to each, so it is never
 * blown up; null when even the widest would be, and the full picture should show.
 */
export const steppedWidth = (screenPx: number, dpr: number): ThumbWidth | null =>
  THUMB_WIDTHS.find((width) => width >= screenPx * dpr) ?? null
