import type { Grade } from '@picreation/kernel/shared/finish'
import { gradeMatrix, luma } from '@picreation/kernel/shared/grade'
import { lookTable, toneTable } from '@picreation/kernel/shared/looks'
import type { Effect } from '@picreation/kernel/shared/effects'

type Pixels = Pick<ImageData, 'width' | 'height' | 'data'>
type Lookup = Extract<Effect, { type: 'lut' | 'tones' }>
const grades = new WeakMap<Grade, number[]>()
const tables = new WeakMap<Lookup, ReturnType<typeof lookTable>>()

export function grade({ data }: Pixels, settings: Grade) {
  let m = grades.get(settings)
  if (!m) {
    m = gradeMatrix(settings)
    grades.set(settings, m)
  }
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i]!,
      g = data[i + 1]!,
      b = data[i + 2]!
    data[i] = m[0]! * r + m[1]! * g + m[2]! * b + m[4]! * 255
    data[i + 1] = m[5]! * r + m[6]! * g + m[7]! * b + m[9]! * 255
    data[i + 2] = m[10]! * r + m[11]! * g + m[12]! * b + m[14]! * 255
  }
}

export function lookup({ data }: Pixels, effect: Lookup) {
  let channels = tables.get(effect)
  if (!channels) {
    if (effect.type === 'lut') channels = lookTable(effect.look, effect.amount)
    else {
      const curve = toneTable(effect.highlights, effect.shadows)
      channels = { r: curve, g: curve, b: curve }
    }
    tables.set(effect, channels)
  }
  const mono = effect.type === 'lut' && effect.look === 'mono' ? effect.amount : 0
  for (let i = 0; i < data.length; i += 4) {
    let r = data[i]!,
      g = data[i + 1]!,
      b = data[i + 2]!
    if (mono) {
      const grey = luma[0] * r + luma[1] * g + luma[2] * b
      r = Math.round(r + mono * (grey - r))
      g = Math.round(g + mono * (grey - g))
      b = Math.round(b + mono * (grey - b))
    }
    data[i] = channels.r[r]!
    data[i + 1] = channels.g[g]!
    data[i + 2] = channels.b[b]!
  }
}

export function key({ data }: Pixels, { color, similarity, softness }: Extract<Effect, { type: 'key' }>) {
  const rgb = Number.parseInt(color.slice(1), 16)
  const r = rgb >> 16,
    g = (rgb >> 8) & 255,
    b = rgb & 255
  const threshold = 255 * Math.sqrt(3) * similarity
  const feather = 255 * Math.sqrt(3) * softness
  for (let i = 0; i < data.length; i += 4) {
    const distance = Math.sqrt((data[i]! - r) ** 2 + (data[i + 1]! - g) ** 2 + (data[i + 2]! - b) ** 2)
    if (distance <= threshold) data[i + 3] = 0
    else if (distance < threshold + feather) data[i + 3] = data[i + 3]! * ((distance - threshold) / feather)
  }
}

export function grain({ data, width, height }: Pixels, amount: number, frame: number) {
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      // Use the same local frame seed as the export. Seeking back must reproduce a paused grain pattern.
      const noise = Math.sin((x + 1) * 12.9898 + (y + 1) * 78.233 + frame * 37.719) * 43758.5453
      const offset = (noise - Math.floor(noise) - 0.5) * 80 * amount
      data[i] = data[i]! + offset
      data[i + 1] = data[i + 1]! + offset
      data[i + 2] = data[i + 2]! + offset
    }
  }
}

export function vignette({ data, width, height }: Pixels, amount: number) {
  for (let y = 0, i = 0; y < height; y++) {
    const dy = ((y + 0.5) / height - 0.5) ** 2
    for (let x = 0; x < width; x++, i += 4) {
      const gain = 1 - 1.6 * amount * (((x + 0.5) / width - 0.5) ** 2 + dy)
      data[i] = data[i]! * gain
      data[i + 1] = data[i + 1]! * gain
      data[i + 2] = data[i + 2]! * gain
    }
  }
}

export function mosaic({ data, width, height }: Pixels, amount: number) {
  const block = 1 + Math.round(Math.min(width, height) * 0.05 * amount)
  if (block === 1) return
  for (let y = 0; y < height; y += block) {
    const bottom = Math.min(y + block, height)
    for (let x = 0; x < width; x += block) {
      const right = Math.min(x + block, width)
      const count = (right - x) * (bottom - y)
      let r = 0,
        g = 0,
        b = 0
      for (let j = y; j < bottom; j++) {
        for (let i = (j * width + x) * 4, end = (j * width + right) * 4; i < end; i += 4) {
          r += data[i]!
          g += data[i + 1]!
          b += data[i + 2]!
        }
      }
      r /= count
      g /= count
      b /= count
      for (let j = y; j < bottom; j++) {
        for (let i = (j * width + x) * 4, end = (j * width + right) * 4; i < end; i += 4) {
          data[i] = r
          data[i + 1] = g
          data[i + 2] = b
        }
      }
    }
  }
}

/** Three horizontal [1 2 1] rows are enough for an in-place 3×3 unsharp mask. */
export function sharpen({ data, width, height }: Pixels, amount: number, rows: Uint16Array) {
  const stride = width * 4
  const horizontal = (y: number) => {
    const row = (y % 3) * stride
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x
      const left = x < 4 ? (width > 1 ? i + 4 : i) : i - 4
      const right = x >= stride - 4 ? left : i + 4
      rows[row + x] = data[left]! + 2 * data[i]! + data[right]!
    }
  }
  horizontal(0)
  for (let y = 0; y < height; y++) {
    if (y + 1 < height) horizontal(y + 1)
    // The export mirrors the nearest interior sample at a frame edge.
    const top = ((y > 0 ? y - 1 : Math.min(1, height - 1)) % 3) * stride
    const middle = (y % 3) * stride
    const bottom = y + 1 < height ? ((y + 1) % 3) * stride : top
    for (let x = 0; x < stride; x++) {
      if (x % 4 === 3) continue
      const i = y * stride + x
      const blur = (rows[top + x]! + 2 * rows[middle + x]! + rows[bottom + x]!) / 16
      data[i] = data[i]! + 2 * amount * (data[i]! - blur)
    }
  }
}
