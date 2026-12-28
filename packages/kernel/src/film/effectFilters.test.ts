import { execFileSync, spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import type { Blend, Effect, Mask } from '../shared/effects'
import { lookTable, toneTable } from '../shared/looks'
import { blendLayer, effectStack } from './effectFilters'

const size = { width: 64, height: 48, fps: 8 }
const box: Mask = { shape: 'rectangle', x: 0.5, y: 0.5, width: 0.5, height: 0.5 }
const source = (color: string, frames: number, draw = '') =>
  `color=0x${color}:s=64x48:r=8,format=rgba,trim=end_frame=${frames}${draw},scale=iw:ih:out_color_matrix=bt709:out_range=tv,format=yuva420p`

function render(graph: string[], output: string) {
  graph.push(`[${output}]scale=iw:ih:in_color_matrix=bt709:in_range=tv,format=rgba[pixels]`)
  const bytes = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-filter_complex_threads',
    '1',
    '-filter_complex',
    graph.join(';'),
    '-map',
    '[pixels]',
    '-f',
    'rawvideo',
    '-',
  ])
  return (x: number, y: number, frame = 0) => {
    const offset = ((frame * size.height + y) * size.width + x) * 4
    return Array.from(bytes.subarray(offset, offset + 4))
  }
}

function filtered(effects: Effect[], input = source('808080@0.5', 1), from = 0) {
  const graph = [`${input}[input]`]
  return render(graph, effectStack(graph, 'input', effects, size, from, 'fx'))
}

function maxError(pixel: number[], expected: number[]) {
  return Math.max(...expected.map((value, i) => Math.abs(pixel[i]! - value)))
}

describe.skipIf(!!spawnSync('ffmpeg', ['-version']).error)('FFmpeg effect stack', () => {
  it('moves a concave polygon from the interpolated range start and holds its last key without replacing source alpha', () => {
    const mask: Mask = {
      ...box,
      x: 0.25,
      shape: 'polygon',
      points: [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 0.5 },
        { x: 0.5, y: 0.5 },
        { x: 0.5, y: 1 },
        { x: 0, y: 1 },
      ],
      keys: [{ frame: 4, x: 0.75, y: 0.5 }],
    }
    const pixel = filtered([{ type: 'mask', mask }], source('8855cc@0.5', 4), 2)
    expect(maxError(pixel(24, 28), [136, 85, 204, 127])).toBeLessThan(6)
    expect(pixel(40, 28)[3]).toBe(0)
    expect(pixel(40, 16)[3]).toBeGreaterThan(120)
    expect(pixel(24, 28, 2)[3]).toBe(0)
    expect(pixel(40, 28, 3)[3]).toBeGreaterThan(120)
    expect(pixel(40, 28, 4)).toEqual([])
  })

  it('follows both tracked coordinates between keys, including a frame-zero override in a full tracking path', () => {
    const keys = Array.from({ length: 64 }, (_, i) => ({ frame: i * 2, x: i % 2 ? 0.75 : 0.25, y: i % 2 ? 0.25 : 0.75 }))
    const pixel = filtered([{ type: 'mask', mask: { ...box, width: 0.25, height: 0.25, keys } }], source('4090c0', 4))
    expect(pixel(16, 36)[3]).toBe(255)
    expect(pixel(32, 24)[3]).toBe(0)
    expect(pixel(32, 24, 1)[3]).toBe(255)
    expect(pixel(48, 12, 2)[3]).toBe(255)
    expect(pixel(32, 24, 3)[3]).toBe(255)
  })

  it('feathers both sides of an inverted cutout while retaining the original transparency', () => {
    const pixel = filtered([{ type: 'mask', mask: { ...box, feather: 0.1, invert: true } }])
    expect(pixel(32, 24)[3]).toBeLessThan(3)
    expect(pixel(15, 24)[3]).toBeGreaterThan(pixel(16, 24)[3]!)
    expect(pixel(15, 24)[3]).toBeLessThan(100)
    expect(pixel(16, 24)[3]).toBeGreaterThan(30)
    expect(pixel(2, 24)[3]).toBeCloseTo(127, -1)
  })

  it.each(['flipX', 'flipY'] as const)('keeps transparent red out of both feathered %s edges of opaque blue', (type) => {
    const horizontal = type === 'flipX'
    const half = horizontal ? 'x=32:w=32:h=48' : 'y=24:w=64:h=24'
    const input = source('0000ff', 1, `,drawbox=${half}:c=red@0:t=fill:replace=1`)
    const pixel = filtered([{ type, mask: { ...box, feather: 0.1 } }], input)
    for (const edge of horizontal ? [pixel(16, 24), pixel(47, 24)] : [pixel(32, 12), pixel(32, 35)]) {
      expect(edge[3]).toBeGreaterThan(80)
      expect(edge[3]).toBeLessThan(175)
      expect(maxError(edge, [0, 0, 255])).toBeLessThan(6)
    }
  })

  it('keys only inside the ellipse, retaining the source alpha on non-key colours and the soft edge', () => {
    const paint = ',drawbox=x=32:w=32:h=48:c=0x16f530:t=fill,drawbox=x=40:w=24:h=48:c=blue:t=fill'
    const key: Effect = { type: 'key', color: '#00ff00', similarity: 0.02, softness: 0.2, mask: { ...box, shape: 'ellipse' } }
    const pixel = filtered([key], source('00ff00@0.5', 2, paint))
    expect(pixel(22, 24)[3]).toBe(0)
    expect(pixel(17, 13)[3]).toBeCloseTo(127, -1)
    expect(pixel(36, 24)[3]).toBeGreaterThan(50)
    expect(pixel(36, 24)[3]).toBeLessThan(80)
    expect(maxError(pixel(44, 24, 1), [0, 0, 255, 127])).toBeLessThan(6)
  })

  it('respects stack order and a static effect mask on every frame, including disabled and zero-strength effects', () => {
    const paint = ',drawbox=x=0:y=0:w=32:h=24:c=0x404040:t=fill'
    const pixel = filtered(
      [
        { type: 'flipX' },
        { type: 'flipY' },
        { type: 'flipX', disabled: true },
        { type: 'tones', highlights: -1, shadows: 1, mask: box },
        { type: 'lut', look: 'mono', amount: 0 },
      ],
      source('c0c0c0@0.5', 2, paint),
    )
    const tones = toneTable(-1, 1)
    expect(tones[64]).toBeGreaterThan(90)
    expect(tones[192]).toBeLessThan(170)
    expect(maxError(pixel(22, 16), [tones[192]!, tones[192]!, tones[192]!, 127])).toBeLessThan(6)
    expect(maxError(pixel(40, 28, 1), [tones[64]!, tones[64]!, tones[64]!, 127])).toBeLessThan(6)
    expect(maxError(pixel(56, 40), [64, 64, 64, 127])).toBeLessThan(6)
    expect(maxError(pixel(6, 6), [192, 192, 192, 127])).toBeLessThan(6)
  })

  it.each(['amber', 'cyan', 'cinema', 'mono'] as const)('matches the preview lookup for the %s look on translucent colour', (look) => {
    const pixel = filtered([{ type: 'lut', look, amount: 1 }], source('6050a0@0.5', 1))
    const table = lookTable(look, 1)
    const rgb = look === 'mono' ? [89, 89, 89] : [96, 80, 160]
    expect(maxError(pixel(24, 24), [table.r[rgb[0]!]!, table.g[rgb[1]!]!, table.b[rgb[2]!]!, 127])).toBeLessThan(6)
  })

  function edge(type: 'blur' | 'sharpen' | 'mosaic') {
    const paint = ',drawbox=x=32:w=32:h=48:c=0xc0c0c0:t=fill'
    const pixel = filtered([{ type, amount: 1 }], source('404040@0.5', 1, paint))
    expect(maxError(pixel(8, 24), [64, 64, 64, 127])).toBeLessThan(6)
    expect(pixel(31, 24)[3]).toBeCloseTo(127, -1)
    return pixel
  }

  it('softens an edge without changing transparency', () => {
    const pixel = edge('blur')
    expect(pixel(31, 24)[0]).toBeGreaterThan(78)
  })

  it('increases edge contrast without changing transparency', () => {
    const pixel = edge('sharpen')
    expect(pixel(31, 24)[0]).toBeLessThan(45)
  })

  it('averages the whole mosaic block across an edge without changing transparency', () => {
    const pixel = edge('mosaic')
    expect(pixel(31, 24)[0]).toBeGreaterThan(78)
    expect(pixel(30, 24)).toEqual(pixel(32, 24))
  })

  it('darkens corners and keeps grain on the same local frames across range exports', () => {
    const effects: Effect[] = [
      { type: 'vignette', amount: 1 },
      { type: 'grain', amount: 1 },
    ]
    const pixel = filtered(effects, source('808080@0.5', 3))
    const partial = filtered(effects, source('808080@0.5', 1), 2)
    expect(pixel(0, 0)[0]).toBeLessThan(80)
    expect(pixel(32, 24)[0]).toBeGreaterThan(80)
    expect(pixel(32, 24)[3]).toBeCloseTo(127, -1)
    expect(pixel(32, 24, 2)).not.toEqual(pixel(32, 24, 1))
    expect(pixel(32, 24, 2)).toEqual(partial(32, 24))
  })

  it('does not fill a transparent cutout when a later key keeps the colour and a blend follows', () => {
    const graph = [`${source('804020', 3)},format=yuv420p[base]`, `${source('20a040@0.5', 3)}[over]`]
    const layer = effectStack(
      graph,
      'over',
      [
        { type: 'mask', mask: box },
        { type: 'key', color: '#00ff00', similarity: 0.01, softness: 0 },
      ],
      size,
      0,
      'fx',
    )
    const pixel = render(graph, blendLayer(graph, 'base', layer, 'difference', 'mix'))
    expect(maxError(pixel(8, 24, 2), [128, 64, 32, 255])).toBeLessThan(6)
    expect(maxError(pixel(32, 24, 2), [112, 80, 32, 255])).toBeLessThan(6)
  })

  const blends: [Blend, number[]][] = [
    ['normal', [80, 112, 48]],
    ['multiply', [72, 52, 20]],
    ['screen', [136, 124, 60]],
    ['overlay', [80, 72, 24]],
    ['darken', [80, 64, 32]],
    ['lighten', [128, 112, 48]],
    ['difference', [112, 80, 32]],
  ]
  it.each(blends)('blends %s in RGB at half opacity, leaving the whole backing before and after a short layer', (mode, expected) => {
    const graph = [`${source('804020', 6)},format=yuv420p[base]`, `${source('20a040@0.5', 2)},setpts=PTS+2[over]`]
    const pixel = render(graph, blendLayer(graph, 'base', 'over', mode, 'mix'))
    for (const frame of [0, 1, 4, 5]) expect(maxError(pixel(32, 24, frame), [128, 64, 32, 255])).toBeLessThan(6)
    for (const frame of [2, 3]) expect(maxError(pixel(32, 24, frame), [...expected, 255])).toBeLessThan(6)
    expect(pixel(0, 0, 6)).toEqual([])
  })
})

it('rejects key colours containing filter syntax before building an executable graph', () => {
  const key: Effect = { type: 'key', color: '#000000;movie=foo[out]', similarity: 0.5, softness: 0 }
  expect(() => effectStack([], 'input', [key], size, 0, 'fx')).toThrow()
})
