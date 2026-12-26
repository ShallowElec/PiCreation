import { studioDataSchema, type StudioData } from '@picreation/plugin-api'
import { dialogueCues } from './dialogueCut'
import { srtBlock } from './srt'

export { pathNodes } from '@picreation/plugin-api'
export type VectorArt = NonNullable<StudioData['art']>
export type VectorPath = VectorArt['paths'][number]

function svg({ width, height, paths }: VectorArt) {
  const geometry = paths.map(
    ({ d, fill, stroke, weight, opacity, rule }) =>
      `  <path d="${d}" fill="${fill}" fill-rule="${rule}" stroke="${stroke}" stroke-width="${weight}" opacity="${opacity}"/>`,
  )
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n${geometry.join('\n')}\n</svg>\n`
}

function cube(lut: string) {
  const bytes = atob(lut)
  const value = (i: number) => ((bytes.charCodeAt(i) + 256 * bytes.charCodeAt(i + 1)) / 65535).toFixed(7)
  const lines = ['LUT_3D_SIZE 17', 'DOMAIN_MIN 0 0 0', 'DOMAIN_MAX 1 1 1']
  for (let i = 0; i < bytes.length; i += 6) lines.push(`${value(i)} ${value(i + 2)} ${value(i + 4)}`)
  return lines.join('\n') + '\n'
}

/** Use the same export in the editor and in the agent. Validate even unsaved edits before interpolating geometry. */
export function studioFile(input: StudioData, extension: 'json' | 'svg' | 'cube' | 'srt') {
  const checked = studioDataSchema.safeParse(input)
  if (!checked.success) throw new Error('请检查创作结果的路径、时码或标注格式')
  const data = checked.data
  switch (extension) {
    case 'json':
      return { extension, mime: 'application/json', text: JSON.stringify(data) + '\n' }
    case 'svg':
      if (!data.art) throw new Error('当前结果没有矢量路径')
      return { extension, mime: 'image/svg+xml', text: svg(data.art) }
    case 'cube':
      if (!data.lut) throw new Error('当前结果没有调色表')
      return { extension, mime: 'application/octet-stream', text: cube(data.lut) }
    case 'srt': {
      if (!data.words) throw new Error('当前结果没有台词时码')
      if (data.words.some((w) => w.uncertain)) throw new Error('请先校对不确定的字词时间，再导出字幕')
      const text = dialogueCues(data.words)
        .map(({ start, end, text }, i) => srtBlock(i, start, end, text))
        .join('\n')
      return { extension, mime: 'application/x-subrip', text }
    }
  }
}
