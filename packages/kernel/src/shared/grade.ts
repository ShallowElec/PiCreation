import type { Grade } from './finish'

export const luma = [0.2126, 0.7152, 0.0722] as const
/** Change in red minus blue at unit luminance, per unit of temperature. */
export const warmth = 0.8

/** Row-major sRGB matrix on [r,g,b,a,1]. Temperature follows the light, so black stays neutral. */
export function gradeMatrix({ exposure, temperature, contrast, saturation }: Grade): number[] {
  const gain = 2 ** exposure * contrast
  const bias = (1 - contrast) / 2
  const shift = (temperature * warmth) / 2
  // Compensating green keeps the luminance unchanged by either colour control.
  const tint = [shift, (shift * (luma[2] - luma[0])) / luma[1], -shift]
  const matrix: number[] = []
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      matrix.push(gain * ((row === col ? saturation : 0) + (1 - saturation + tint[row]!) * luma[col]!))
    }
    matrix.push(0, bias)
  }
  matrix.push(0, 0, 0, 1, 0)
  return matrix
}
