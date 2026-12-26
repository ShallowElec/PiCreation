import { statfsSync, statSync } from 'node:fs'
import { realpath, unlink } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import type { Library, LibraryItem, ModelOffer, OfferedFile, PluginContext } from '@picreation/plugin-api'
import { catalog } from './catalog.ts'
import type { H3Features, Pack, Tool } from './types.ts'

interface Bundle {
  name: string
  tool: Exclude<Tool, 'rife' | 'realesrgan' | 'realcugan'>
  note: string
  control?: true
  shared?: Pack
}

const packs: Record<Pack, Bundle> = {
  'z-image-turbo': { name: 'Z-Image Turbo', tool: 'zimage', note: '文生图、局部重绘和扩图' },
  'z-image': { name: 'Z-Image', tool: 'zimage', note: '文生图、局部重绘和扩图', shared: 'z-image-turbo' },
  qwenimage21: { name: 'Qwen-Image 2.1', tool: 'qwenimage', note: '多图编辑、透明 PNG' },
  'qwenimage21-turbo': { name: 'Qwen-Image 2.1 Turbo', tool: 'qwenimage', note: '八步生成、多图编辑、透明 PNG', shared: 'qwenimage21' },
  h3image: { name: 'MiniMax-H3-Image', tool: 'h3image', note: '六步生成、多图编辑' },
  h3: { name: 'MiniMax-H3', tool: 'h3', note: '有声视频、首尾帧、关键帧导演 · Vulkan' },
  'h3-ref': { name: 'MiniMax-H3 Ref2VA', tool: 'h3', note: '参考导演 · 视频与音频参考可选配 · Vulkan', shared: 'h3' },
  'h3-direct-audio': { name: 'H3 关键帧音频', tool: 'h3', note: '关键帧导演 · 共享一段声音参考（实验性）' },
  'h3-ref-audio': { name: 'H3 参考音频', tool: 'h3', note: '参考导演 · 纯音频或与画面混合，最多 3 段' },
  'h3-ref-video': { name: 'H3 参考视频', tool: 'h3', note: '参考导演 · 最多 3 段视频画面，声音需单独添加' },
  'z-image-control': { name: 'Z-Image Turbo ControlNet', tool: 'zimage', control: true, note: '开启构图：姿势、涂鸦、轮廓与深度' },
  'z-image-control-tile': { name: 'Z-Image Turbo Tile', tool: 'zimage', control: true, note: '分块放大' },
  'qwen-control': { name: 'Qwen-Image 2.1 ControlNet', tool: 'qwenimage', control: true, note: '开启构图：姿势、涂鸦、线稿、轮廓与深度' },
}
const ids = Object.keys(packs) as Pack[]
const partOf = (id: string): id is Pack => Object.hasOwn(packs, id)
export const bundled = (id: string) => id === 'rife' || id === 'realesrgan' || id === 'realcugan'
export const toolFor = (id: string) => (partOf(id) ? packs[id].tool : bundled(id) ? id : undefined)

/** Each edition uses its sibling's encoders and VAE in place, not the sibling's diffusion transformer. */
function filesOf(id: Pack) {
  const own = catalog[id].files
  const base = packs[id].shared
  if (!base) return own
  const shared = catalog[base].files.filter(({ path }) => {
    if (id === 'z-image') return !path.includes('_transformer_')
    if (id === 'qwenimage21-turbo') return !path.includes('/transformer/')
    return !path.includes('/transformer/fl2va/')
  })
  return [...own, ...shared]
}

const contents = new Map(ids.map((id) => [id, filesOf(id)]))
const location = (path: string) => `ncnn/${path}`

/** NCNN needs adjacent .param and .bin files. The app's individual checkpoint index doesn't list these formats. */
export class Weights {
  readonly #ctx: PluginContext
  readonly #h3: () => H3Features
  readonly #offers: Library
  readonly #listeners = new Set<() => void>()
  readonly #off: (() => void)[]
  readonly #present = new Set<string>()
  readonly available = new Set<Pack>()
  #root = ''

  constructor(ctx: PluginContext, h3: () => H3Features) {
    this.#ctx = ctx
    this.#h3 = h3
    this.scan()
    const offers: ModelOffer[] = ids.map((id) => {
      const { name, note, tool } = packs[id]
      const { repo, revision } = catalog[id]
      const files = contents.get(id)!.map(({ path, size, sha256 }): OfferedFile => ({
        name: path,
        file: location(path),
        into: 'models',
        urls: [`https://huggingface.co/${repo}/resolve/${revision}/${path}`],
        size,
        sha256,
        has: () => this.#present.has(path),
      }))
      const tip =
        tool === 'h3' || tool === 'h3image'
          ? '使用 MiniMax-H3 社区许可，请先确认用途符合许可。权重按需从磁盘加载，运行时还需预留数十 GB 的临时空间。'
          : '建议使用 32 GB 内存。Windows 需满足系统内存的一半加显存至少 16 GB。'
      return { id, name, note, tip, files }
    })
    this.#offers = ctx.models.offers(() => offers)
    this.#off = [
      this.#offers.onChange(() => this.#notify()),
      ctx.models.onChange(() => {
        if (this.#root !== this.root) this.refresh()
      }),
      ctx.downloads.onProgress((d) => {
        if (d.file.startsWith(this.root + sep) && (d.state === 'done' || d.state === 'cancelled')) this.refresh()
      }),
    ]
  }

  get root() {
    return join(this.#ctx.models.dir, 'ncnn')
  }

  scan() {
    const root = this.root
    this.#root = root
    this.#present.clear()
    this.available.clear()
    if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return
    for (const { files } of Object.values(catalog)) {
      for (const file of files) {
        const s = statSync(join(root, file.path), { throwIfNoEntry: false })
        if (s?.isFile() && s.size === file.size) this.#present.add(file.path)
      }
    }
    for (const [id, files] of contents) if (files.every((f) => this.#present.has(f.path))) this.available.add(id)
  }

  refresh() {
    this.scan()
    this.#notify()
  }

  #notify() {
    for (const listener of this.#listeners) listener()
  }

  onChange(listener: () => void) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  dispose() {
    this.#listeners.clear()
    for (const off of this.#off) off()
  }

  #visible(id: Pack) {
    if (id === 'qwen-control') return this.available.has('qwenimage21') || this.available.has('qwenimage21-turbo')
    if (packs[id].control) return this.available.has('z-image-turbo')
    if (packs[id].tool !== 'h3') return true
    const h3 = this.#h3()
    if (this.#ctx.settings.get('device') === 'cpu' || h3.problem) return false
    if (id === 'h3-direct-audio') return h3.direct && h3.audio && this.available.has('h3')
    if (id === 'h3-ref-audio') return h3.reference && h3.audio && this.available.has('h3-ref')
    if (id === 'h3-ref-video') return h3.reference && h3.video && this.available.has('h3-ref')
    return true
  }

  items(): LibraryItem[] {
    const items: LibraryItem[] = []
    for (const item of this.#offers.state().items) {
      const id = item.id as Pack
      if (!this.#visible(id) && item.state !== 'downloading' && item.state !== 'installed') continue
      if (packs[id].control) item.kind = 'control'
      items.push(item)
    }
    return items
  }

  download(id: string) {
    this.scan()
    const h3 = partOf(id) && packs[id].tool === 'h3'
    const problem = h3 && this.#h3().problem
    if (problem) throw new Error(problem)
    if (!partOf(id) || !this.#visible(id)) throw new Error('请先安装对应的 NCNN 模型、更新引擎或切换到 Vulkan')
    let remaining = 0
    const downloads = h3 ? this.#ctx.downloads.list() : []
    for (const f of contents.get(id)!) {
      if (this.#present.has(f.path)) continue
      const file = join(this.root, f.path)
      if (statSync(file, { throwIfNoEntry: false })) throw new Error(`NCNN 模型文件大小不符，请先移走 ${f.path} 后重试`)
      if (h3) {
        const partial = downloads.find((d) => d.file === file && d.state !== 'cancelled' && d.state !== 'done')
        remaining += Math.max(0, f.size - (partial?.bytes ?? 0))
      }
    }
    if (remaining) {
      let dir = this.root
      while (dirname(dir) !== dir && !statSync(dir, { throwIfNoEntry: false })) dir = dirname(dir)
      const { bavail, bsize } = statfsSync(dir)
      if (remaining > bavail * bsize) throw new Error(`模型磁盘空间不足，H3 还需下载约 ${Math.ceil(remaining / 2 ** 20)} MiB，请先腾出空间`)
    }
    this.#offers.download(id)
  }

  cancel(id: string) {
    this.#offers.cancel(id)
  }

  /** Only remove the named pack's known files; never remove a model directory, a shared encoder or a user's extras. */
  async remove(id: string) {
    if (!partOf(id) || !this.available.has(id)) throw new Error('请选择已安装的 NCNN 模型')
    if (this.#offers.state().items.some((i) => i.state === 'downloading')) throw new Error('请先等 NCNN 模型下载完成或取消下载')
    const root = this.root
    const keep = new Set<string>()
    for (const other of this.available) if (other !== id) for (const f of contents.get(other)!) keep.add(f.path)
    const files = contents.get(id)!.filter((f) => !keep.has(f.path))
    for (const file of files) {
      const path = join(root, file.path)
      if ((await realpath(path)) !== path || statSync(path).size !== file.size)
        throw new Error(`请在模型文件夹中检查 ${file.path}，文件或位置已改变`)
    }
    try {
      for (const file of files) await unlink(join(root, file.path))
    } finally {
      this.refresh()
    }
  }
}
