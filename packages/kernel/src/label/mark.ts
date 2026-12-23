/**
 * 「AI 生成」, the AI label that people see, which an export puts on what a model made when asked to. It is drawn from the
 * outlines of its letters, not as text: a server may have no font that has them, and would leave the label out unnoticed.
 */

/** The size of the letters' outlines, which start at the top left of the ink. */
const INK = { width: 3120, height: 939 }

/** The letters as Source Han Sans CN Medium has them. Its licence, the SIL OFL, does not extend to what is made with it. */
const LETTERS = [
  // A
  'M0 846l244-737h134l244 737h-123l-62-209h-256l-62 209zM209 545h200l-29-99c-24-80-46-162-69-245h-4c-22 84-45 165-69 245z',
  // I
  'M719 846v-737h116v737z',
  // 生
  'M1479 38c-14 52-32 104-52 153h182v-189h98v189h351v92h-351v201h314v91h-314v232h400v92h-898v-92h400v-232h-288v-91h288v-201h-225c-30 60-64 113-99 156c-19-16-62-44-85-56c80-88 145-226 181-367z',
  // 成
  'M2786 3c0 54 1 108 3 160h193c-39-33-104-77-157-106l58-57c59 30 135 77 173 111l-49 52h104v93h-316c9 119 26 228 48 318c48-74 87-158 115-251l95 23c-43 131-101 246-175 343c33 87 73 138 116 138c26 0 39-52 44-181c22 21 56 43 82 52c-16 179-50 226-133 226c-75 0-134-57-179-151c-57 59-120 110-190 152c-14-20-48-59-69-78c84-45 158-103 220-174c-36-115-60-260-72-417h-323v121h254c0 0 0 26-1 38c-4 219-10 305-31 334c-18 22-37 30-65 33c-26 4-71 4-119 2c-1-28-12-65-26-89c42 4 81 4 98 4c14 0 23-1 31-10c11-16 17-73 20-225h-161c-1 145-18 347-106 475c-17-18-59-52-81-64c81-121 88-295 88-426v-286h416c-2-53-4-106-4-160z',
].join('')

/** The letters `height` high with the bottom right of their ink at `x` and `y`, as an SVG path with `look` for its other attributes. */
export function letters(x: number, y: number, height: number, look: string): string {
  const scale = height / INK.height
  return `<path transform="translate(${x - INK.width * scale} ${y - height}) scale(${scale})" d="${LETTERS}" ${look}/>`
}

/** How high the letters are at the least, as a part of the picture's shorter side: GB 45438—2025, for pictures and video alike. */
export const MARK_HEIGHT = 0.05

/** How far in from either edge they stay, as a part of that side: a screen may cut off what is further out. */
const SAFE = 0.05

/**
 * The label for a picture of `width` by `height`, as an SVG to lay right into its corner at the `top` or `bottom` right.
 * The letters are white over a soft shadow, a wide one and a close one, so that they can be read on white as well.
 */
export function cornerMark(width: number, height: number, edge: 'top' | 'bottom'): Buffer {
  const high = Math.min(width, height) * MARK_HEIGHT
  // Half their height is left for the shadow on the sides away from the corner; the edges leave it more.
  const w = Math.ceil(high * (INK.width / INK.height + 0.5) + width * SAFE)
  const h = Math.ceil(high * 1.5 + height * SAFE)
  const foot = edge === 'top' ? height * SAFE + high : h - height * SAFE
  const drawn = (look: string) => letters(w - width * SAFE, foot, high, look)
  const shadow = (blur: number) =>
    `<filter id="blur${blur}" x="-20%" y="-60%" width="140%" height="220%"><feGaussianBlur stdDeviation="${blur}"/></filter>${drawn(`fill-opacity="0.8" filter="url(#blur${blur})"`)}`
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${shadow(150)}${shadow(60)}${drawn('fill="#fff"')}</svg>`,
  )
}
