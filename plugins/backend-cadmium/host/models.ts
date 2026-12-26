// CPU exports from latentspacelabs/cadmium-oss@d817cae, app/src/util/model-manifest.js.
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { ModelEntry, ModelOffer } from '@picreation/plugin-api'

const REPO = 'https://github.com/latentspacelabs/cadmium-oss'
export const ANT = {
  id: 'cadmium',
  name: 'Cadmium AnT v2',
  note: '线稿上色 · 处理器',
  tip: '按参考图的色块为线稿上色。建议使用透明底或白底的清晰线稿。',
  file: 'ant_v2_fp32.onnx',
  size: 1388610539,
  sha256: '6c8d95cbfa62408f3cbfbbc29204fac7df5a587466dbb751e7e1b0bb530ff12b',
}
export const GAP = {
  id: 'cadmium-gap',
  name: 'Cadmium GapCloser',
  note: '自动补线 · 可选',
  tip: '给 Cadmium AnT v2 配套，在划分色块前识别断开的线条，不改变原来的笔触。',
  file: 'gap_closer_fp32.onnx',
  size: 497500380,
  sha256: '3a9a792f72fd3451c36145a0657328e333d6e5e982f0760b5e5a6e7e9934d327',
}

// Imported ONNX files may share a directory. The library hashes sorted sha256sum lines, not the directory name.
const identity = (...parts: (typeof ANT)[]) =>
  createHash('sha256')
    .update(parts.map((m) => `${m.sha256}  ${m.file}\n`).join(''))
    .digest('hex')
const ant = identity(ANT)
const gap = identity(GAP)
const pair = identity(ANT, GAP)

export function weights(entries: ModelEntry[]) {
  const folder = (hash: string) => entries.find((m) => m.format === 'folder' && (m.sha256 === hash || m.sha256 === pair))
  return { ant: folder(ant), gap: folder(gap) }
}

export function local(model: typeof ANT, entry: ModelEntry) {
  return { path: join(entry.path, model.file), sha256: model.sha256, size: model.size }
}

export function offer(model: typeof ANT, entry?: ModelEntry): ModelOffer {
  const { id, name, note, tip, file, size, sha256 } = model
  return {
    id,
    name,
    note,
    tip,
    licence: { name: 'Apache-2.0', commercial: true },
    files: [
      {
        name,
        urls: [`${REPO}/releases/download/models-v2/${file}`],
        into: 'models',
        file: `latentspacelabs--${id}/${file}`,
        size,
        sha256,
        model: {
          site: 'GitHub',
          page: `${REPO}/releases/tag/models-v2`,
          kind: 'other',
          architecture: id,
          card: { name, licence: 'Apache-2.0' },
        },
        has: () => !!entry,
      },
    ],
  }
}
