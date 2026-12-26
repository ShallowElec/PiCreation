import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { ModelEntry, ModelOffer, OfferedFile } from '@picreation/plugin-api'

export const MATTE: OfferedFile = {
  name: 'LayerD BiRefNet',
  urls: ['https://huggingface.co/cyberagent/layerd-birefnet/resolve/679f743cd001fb5d6360e59e8e1904678c5fa734/model.safetensors'],
  into: 'models',
  file: 'cyberagent--layerd-birefnet/layerd-birefnet.safetensors',
  size: 884878824,
  sha256: '28f8acba2736067bf2eb8152f2d3ce75a388dd4e4e57f068b30760a8fe1c44d0',
  model: {
    kind: 'other',
    architecture: 'layerd',
    site: 'Hugging Face',
    page: 'https://huggingface.co/cyberagent/layerd-birefnet',
    card: { name: 'LayerD BiRefNet', licence: 'Apache-2.0' },
  },
}

// Share the ONNX backend's exact LaMa release, including its location in the library.
export const LAMA_NAME = 'lama_fp32.onnx'
export const LAMA: OfferedFile = {
  name: 'LaMa',
  urls: [`https://huggingface.co/Carve/LaMa-ONNX/resolve/c3c0c9e468934d62e79c329e35d82dd09ff8c444/${LAMA_NAME}`],
  into: 'models',
  file: `Carve--LaMa-ONNX/${LAMA_NAME}`,
  size: 208044816,
  sha256: '1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6',
  model: { site: 'Hugging Face', page: 'https://huggingface.co/Carve/LaMa-ONNX' },
}

// An ONNX model is indexed as a folder. The library hashes the sorted sha256sum lines of its weights.
const LAMA_FOLDER = createHash('sha256').update(`${LAMA.sha256}  ${LAMA_NAME}\n`).digest('hex')

export function weights(entries: ModelEntry[]) {
  const matte = entries.find((m) => m.format === 'safetensors' && m.sha256 === MATTE.sha256)?.path
  const folder = entries.find((m) => m.format === 'folder' && m.sha256 === LAMA_FOLDER)?.path
  return { matte, lama: folder && join(folder, LAMA_NAME) }
}

export function offer(entries: ModelEntry[]): ModelOffer {
  const { lama } = weights(entries)
  return {
    id: 'layerd',
    name: 'LayerD · BiRefNet + LaMa',
    note: '设计稿拆层 · 处理器',
    tip: '逐层提取设计元素并补绘背景。与 ONNX Runtime 共用同一份 LaMa。',
    licence: { name: 'Apache-2.0', commercial: true },
    files: [MATTE, { ...LAMA, has: () => !!lama }],
  }
}
