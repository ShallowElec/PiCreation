import type { Effect } from './effects'

type Look = Extract<Effect, { type: 'lut' }>['look']

/** The same integer knots drive the preview's 8-bit table and the exporter's piecewise-linear LUT. */
export const lookLevels = [0, 64, 128, 192, 255] as const
const silver = [4, 51, 128, 205, 251]
const looks = {
  cinema: { r: [6, 52, 128, 207, 255], g: [13, 65, 128, 196, 250], b: [23, 75, 127, 184, 234] },
  amber: { r: [12, 81, 154, 216, 255], g: [4, 68, 133, 194, 249], b: [0, 48, 99, 160, 218] },
  cyan: { r: [0, 43, 103, 172, 235], g: [13, 76, 142, 203, 255], b: [19, 85, 152, 211, 255] },
  mono: { r: silver, g: silver, b: silver },
}

function table(stops: number[], amount: number) {
  const values = lookLevels.map((x, i) => Math.round(x + amount * (stops[i]! - x)))
  const result = [values[0]!]
  for (let i = 1; i < values.length; i++) {
    const length = lookLevels[i]! - lookLevels[i - 1]!
    const start = values[i - 1]!
    for (let j = 1; j <= length; j++) result.push(Math.round(start + (j * (values[i]! - start)) / length))
  }
  return result
}

/** Mono also mixes the input towards Rec. 709 luminance before applying its contrast curve. */
export function lookTable(look: Look, amount: number) {
  const { r, g, b } = looks[look]
  return { r: table(r, amount), g: table(g, amount), b: table(b, amount) }
}

export function toneTable(highlights: number, shadows: number) {
  return table([Math.max(0, shadows) * 44, 64 + shadows * 52, 128, 192 + highlights * 52, 255 + Math.min(0, highlights) * 44], 1)
}
