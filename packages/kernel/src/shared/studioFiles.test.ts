import { describe, expect, it } from 'vitest'
import { pathNodes, studioFile, type VectorArt } from './studioFiles'

const art: VectorArt = {
  width: 96,
  height: 64,
  paths: [{ d: 'M 1 2 C 3 4 5 6 7 8 L 0 0 Z', fill: '#012345', stroke: 'none', weight: 0, rule: 'evenodd', opacity: 1 }],
}

describe('portable studio results', () => {
  it('keeps real control points and winding instead of embedding a raster preview', () => {
    const { text } = studioFile({ art }, 'svg')
    expect(text).toContain('viewBox="0 0 96 64"')
    expect(text).toContain('fill-rule="evenodd"')
    expect(text).not.toContain('<image')
    const d = /\bd="([^"]+)"/.exec(text)![1]!
    expect(pathNodes(d)[1]).toEqual({ op: 'C', values: [3, 4, 5, 6, 7, 8] })
  })

  it.each([
    { d: 'M 1 2" onclick="alert(1)' },
    { d: 'M 0 0 Q 0 1' },
    { d: 'M 0 0 L 1e300 1' },
    { fill: 'url(https://example.org/p.svg)' },
    { stroke: 'black" onload="x' },
  ])('refuses unsafe or malformed edits %s before generating a file', (patch) => {
    expect(() => studioFile({ art: { ...art, paths: [{ ...art.paths[0]!, ...patch }] } }, 'svg')).toThrow('格式')
  })

  it('preserves red-fastest 16-bit samples when converting a colour preset to CUBE', () => {
    const samples = Buffer.alloc(17 ** 3 * 6)
    samples.writeUInt16LE(65535, 6)
    samples.writeUInt16LE(32768, 6 * 17 + 2)
    samples.writeUInt16LE(16384, 6 * 17 * 17 + 4)
    const { text } = studioFile({ lut: samples.toString('base64') }, 'cube')
    const rows = text.trimEnd().split('\n')
    expect(rows[0]).toBe('LUT_3D_SIZE 17')
    expect(rows).toHaveLength(17 ** 3 + 3)
    const rgb = (i: number) => rows[3 + i]!.split(' ').map(Number)
    expect(rgb(1)).toEqual([1, 0, 0])
    expect(rgb(17)[1]).toBeCloseTo(32768 / 65535, 6)
    expect(rgb(17 * 17)[2]).toBeCloseTo(16384 / 65535, 6)
  })

  it('never promotes a dubious alignment to a production subtitle until reviewed', () => {
    const word = { text: '灯塔', start: 60.125, end: 61.368 }
    expect(studioFile({ words: [word] }, 'srt').text).toContain('00:01:00,125 --> 00:01:01,368\n灯塔')
    const words = [{ ...word, uncertain: true }]
    expect(() => studioFile({ words }, 'srt')).toThrow('校对')
    expect(JSON.parse(studioFile({ words }, 'json').text)).toEqual({ words })
    expect(() => studioFile({ words: [word, { ...word, start: 60.5 }] }, 'srt')).toThrow('格式')
  })
})
