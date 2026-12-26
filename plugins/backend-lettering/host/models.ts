import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { ModelEntry, ModelLibrary, ModelOffer, OfferedFile } from '@picreation/plugin-api'

export const ENGINES = {
  ocr: { id: 'pp-ocrv6', model: 'pp-ocrv6-small', name: 'PP-OCRv6 Small' },
  retype: { id: 'pixtext', model: 'pixtext-meanflow', name: 'PixText MeanFlow' },
}
export type Tool = keyof typeof ENGINES

const DET = '28fe5895c24fd108c19eb3e8479f4ab385fbfc62'
const REC = 'b8f84f0b80c529de40b4fbb3544b84fa7233a513'
const PIX = 'f0630bd03a83a0b3e9012e306359fbb09a8bc491'
const HF = 'https://huggingface.co/'
const pix = `${HF}ATH-MaaS/PixText`
const release = `${pix}/resolve/${PIX}/models/PixText-MeanFlow`
const pixDir = 'ATH-MaaS--PixText-MeanFlow'

function onnx(part: 'det' | 'rec', revision: string, size: number, sha256: string): OfferedFile {
  const stem = `PP-OCRv6_small_${part}`
  const page = `${HF}PaddlePaddle/${stem}_onnx`
  const name = `PP-OCRv6 Small ${part === 'det' ? '文字检测' : '文字识别'}`
  return {
    name,
    size,
    sha256,
    into: 'models',
    file: `PaddlePaddle--${stem}_onnx/${stem}.onnx`,
    urls: [`${page}/resolve/${revision}/inference.onnx`],
    model: { kind: 'other', architecture: `pp-ocrv6-small-${part}`, site: 'Hugging Face', page, card: { name, licence: 'Apache-2.0' } },
  }
}

const det = onnx('det', DET, 9880512, 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e')
const rec = onnx('rec', REC, 21159378, '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634')
const dict: OfferedFile = {
  name: 'PP-OCRv6 Small 字典',
  into: 'models',
  file: 'PaddlePaddle--PP-OCRv6_small_rec_onnx/inference.yml',
  urls: [`${HF}PaddlePaddle/PP-OCRv6_small_rec_onnx/resolve/${REC}/inference.yml`],
  size: 150579,
  sha256: 'ab078671bb49f06228eadccd34f1bb501e157f7a047095ffb943ba81512c77d1',
}
const pixtext: OfferedFile = {
  name: ENGINES.retype.name,
  into: 'models',
  file: `${pixDir}/model.safetensors`,
  urls: [`${release}/model.safetensors`],
  size: 1907943360,
  sha256: 'd622bb403165c17853bcb9050e6df97330617df7d22516840f2be719240a08ea',
  model: {
    kind: 'other',
    architecture: ENGINES.retype.model,
    site: 'Hugging Face',
    page: pix,
    card: { name: ENGINES.retype.name, licence: 'Apache-2.0' },
  },
}
// The release's manifest authenticates both fonts. Only the OFL font and its notice are distributable here.
const fallback: OfferedFile = {
  name: 'Go Noto CJK Core v7.0',
  into: 'models',
  file: `${pixDir}/fonts/GoNotoCJKCore-v7.0.ttf`,
  urls: [`${release}/fonts/GoNotoCJKCore-v7.0.ttf`],
  size: 18499972,
  sha256: 'bfe18b47612e58ff28b568f32b55e35fde4505d6137581bf11d2363e257e2ad4',
}
const notice: OfferedFile = {
  name: 'Go Noto CJK · SIL OFL 1.1',
  into: 'models',
  file: `${pixDir}/fonts/OFL-GoNoto.txt`,
  urls: [`${release}/fonts/OFL-GoNoto.txt`],
  size: 4301,
  sha256: '6a73f9541c2de74158c0e7cf6b0a58ef774f5a780bf191f2d7ec9cc53efe2bf2',
}
const font = { sha256: 'be33bc8d45ced30fa5c542f6f056565baf85003d4e079522110d76016f8a04e2' }
const sources = { det, rec, dict, pixtext, fallback, font }
const ocrFiles = { det, rec, dict }
const pixFiles = { pixtext, notice, fallback, ...ocrFiles }

// The library identifies ONNX folders by the sha256sum lines of their weights, excluding dictionaries and configs.
function detector(file: OfferedFile) {
  const names = [basename(file.file), 'inference.onnx']
  const ids = names.map((name) => createHash('sha256').update(`${file.sha256}  ${name}\n`).digest('hex'))
  return (entries: ModelEntry[]) => {
    const entry = entries.find((e) => e.format === 'folder' && e.sha256 && ids.includes(e.sha256))
    if (entry) return { entry, file: join(entry.path, names[ids.indexOf(entry.sha256!)]!) }
  }
}
const detection = detector(det)
const recognition = detector(rec)

export function classify(models: ModelLibrary): void {
  for (const file of [det, rec]) models.classify({ kind: 'other', architecture: file.model!.architecture, folder: [basename(file.file)] })
  // Untouched Paddle exports have generic names. The two hashes above, not this rule, decide what can run.
  models.classify({ kind: 'other', folder: ['inference.onnx', 'inference.yml', 'inference.json'] })
}

function sidecar(root: string, local: string | undefined, file: OfferedFile) {
  const managed = join(root, file.file)
  const adjacent = local && join(local, basename(file.file))
  for (const path of adjacent && adjacent !== managed ? [adjacent, managed] : [managed]) {
    const info = statSync(path, { throwIfNoEntry: false })
    if (info?.isFile() && info.size === file.size) return path
  }
}

export function weights(models: ModelLibrary) {
  const { dir } = models
  const entries = models.list()
  const d = detection(entries),
    r = recognition(entries)
  const p = entries.find((e) => e.format === 'safetensors' && e.sha256 === pixtext.sha256)
  const fonts = p && join(dirname(p.path), 'fonts')
  const primary = fonts && join(fonts, 'AlibabaPuHuiTi-3-55-Regular.ttf')
  const files = {
    det: d?.file,
    rec: r?.file,
    dict: sidecar(dir, r?.entry.path, dict),
    pixtext: p?.path,
    notice: sidecar(dir, fonts, notice),
    fallback: sidecar(dir, fonts, fallback),
    font: primary && statSync(primary, { throwIfNoEntry: false })?.isFile() ? primary : undefined,
  }
  return { files, ocr: r?.entry, retype: p }
}

type Found = ReturnType<typeof weights>['files']
export function missing(files: Found, tool: Tool, verify = false): string | undefined {
  if (tool === 'retype' && (!files.pixtext || !files.fallback)) return '请在「模型库」中下载 PixText MeanFlow 及 Go Noto CJK 字体'
  if ((tool === 'ocr' || verify) && (!files.det || !files.rec || !files.dict))
    return '请在「模型库」中下载 PP-OCRv6 Small 的检测、识别模型和字典'
}

/** Never send the worker models it will not use. It verifies each file it opens against these pins. */
export function assets(files: Found, tool: Tool, verify: boolean) {
  const models = {
    ...((tool === 'ocr' || verify) && { det: files.det, rec: files.rec, dict: files.dict }),
    ...(tool === 'retype' && { pixtext: files.pixtext, fallback: files.fallback, ...(files.font && { font: files.font }) }),
  }
  const hashes = Object.fromEntries(Object.keys(models).map((k) => [k, sources[k as keyof typeof sources].sha256]))
  return { models, hashes }
}

export function offer(tool: Tool, found: Found): ModelOffer {
  const { model: id, name } = ENGINES[tool]
  const gpu = tool === 'retype'
  const files = Object.entries(gpu ? pixFiles : ocrFiles).map(([key, file]) => ({ ...file, has: () => !!found[key as keyof Found] }))
  return {
    id,
    name,
    files,
    note: gpu ? '精准改字 · NVIDIA 显卡' : '文字校对 · 处理器',
    tip: gpu
      ? '请先安装 PixText 改字环境。含校对模型和官方备用字体 Go Noto CJK。已按 alibabafonts.com 条款取得普惠体的用户，可将 AlibabaPuHuiTi-3-55-Regular.ttf 放入权重旁的 fonts 文件夹。'
      : '本机检测文字、识别并校对，PixText 复检也使用这份模型。不需要显卡。',
    licence: { name: gpu ? 'Apache-2.0 · 字体 SIL OFL 1.1' : 'Apache-2.0', commercial: true },
  }
}
