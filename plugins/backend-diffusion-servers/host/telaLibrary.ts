import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import type { DownloadInfo, Library, LibraryItem, LibraryState, PluginContext } from '@picreation/plugin-api'
import type { Engines } from './engines.ts'
import { filmBundles } from './filmModels.ts'

export const TELA_CHECKPOINT = 'minimax_h3_ref2va_pruned_int8_convrot.safetensors'
export function telaModels(dir: string): string {
  return join(dir, 'tela')
}

const id = 'model:minimax-h3-ref2va-int8'
const name = 'MiniMax-H3 Ref2VA'
const licence = 'MiniMax-H3 Community License'
const page = 'https://huggingface.co/Comfy-Org/MiniMax-H3'

// sfumato-ai/tela v0.5.26, presets/recipes.json: the defaults of `tela pull ref2va`, without --gpu auto.
const recipe = [
  {
    dest: `diffusion_models/${TELA_CHECKPOINT}`,
    name,
    kind: 'video',
    size: 20_970_379_616,
    sha256: '9255f52b6677845ad238f20dfaafa94727053694127ab7f255c048f0f9365779',
  },
  {
    dest: 'text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors',
    name: 'MiniMax-H3 Qwen3-VL 32B',
    kind: 'text-encoder',
    size: 27_141_342_152,
    sha256: 'bc2ced0fbea64757fa9acddccfc0b3f4819d1dcf1da6c124d690d368be283923',
  },
  {
    dest: 'vae/minimax_h3_video_vae_int8_convrot.safetensors',
    name: 'MiniMax-H3 视频 VAE',
    kind: 'vae',
    size: 2_811_065_184,
    sha256: '52a2c8c73583c86e4f41cdcce3a6ad0ea562987bc0bf3d60a0cef5f5c8e60c0e',
  },
  {
    dest: 'vae/minimax_h3_audio_vae_fp32.safetensors',
    name: 'MiniMax-H3 音频 VAE',
    kind: 'vae',
    size: 605_254_808,
    sha256: '8e505d95dd1561d47abd43d4238fd40d9bb1ae9e147ed0a4cba778d76ae4db48',
  },
] as const

type Part = (typeof recipe)[number]
type Host = Pick<PluginContext, 'log'> & {
  models: Pick<PluginContext['models'], 'dir' | 'list' | 'onChange'>
  downloads: Pick<PluginContext['downloads'], 'list' | 'onProgress' | 'enqueue' | 'cancel'>
}
type Builds = Pick<Engines, 'state' | 'onChange' | 'download' | 'cancel' | 'use' | 'remove'>
const sizeOf = (parts: readonly Part[]) => parts.reduce((sum, part) => sum + part.size, 0)
const total = sizeOf(recipe)
const ours = (d: DownloadInfo) => d.group?.startsWith(`${id}:`)
const live = (d: DownloadInfo) => d.state === 'queued' || d.state === 'running' || d.state === 'paused'

/** Tela's --models is a strict root. A matching SHA elsewhere in the shared library cannot satisfy the recipe. */
export class TelaLibrary implements Library {
  readonly refresh: () => Promise<void>
  readonly #ctx: Host
  readonly #engines: Builds
  readonly #listeners = new Set<() => void>()
  readonly #off: (() => void)[]
  #owned = false
  #external = true
  #missing: readonly Part[] = recipe
  #imports = ''
  #adding?: { cancelled: boolean }
  #problem?: string
  #disposed = false

  constructor(context: Host, engines: Builds, refresh: () => Promise<void>) {
    this.#ctx = context
    this.#engines = engines
    this.refresh = refresh
    this.#off = [
      engines.onChange(() => this.#changed()),
      context.models.onChange(() => {
        if (this.#owned && this.#scan(true)) this.#changed()
      }),
      context.downloads.onProgress((d) => {
        if (!ours(d)) return
        if (d.state === 'cancelled') {
          if (this.#adding) this.#adding.cancelled = true
          this.#problem = undefined
        }
        if (!live(d)) this.#scan(true)
        this.#changed()
      }),
    ]
  }

  #path(file: Part) {
    return join(telaModels(this.#ctx.models.dir), file.dest)
  }

  #present(file: Part) {
    const stat = statSync(this.#path(file), { throwIfNoEntry: false })
    return stat?.isFile() && stat.size === file.size
  }

  complete(model: string): boolean {
    return (model !== TELA_CHECKPOINT && `${model}.safetensors` !== TELA_CHECKPOINT) || recipe.every((file) => this.#present(file))
  }

  #scan(refresh: boolean) {
    const before = this.#missing
    this.#missing = recipe.filter((file) => !this.#present(file))
    const imports = JSON.stringify(filmBundles(this.#ctx.models).map(({ root, model }) => root ?? model.lacking))
    const changed = imports !== this.#imports
    this.#imports = imports
    if (!changed && before.length === this.#missing.length && before.every((file, i) => file === this.#missing[i])) return false
    if (refresh && this.#owned && (changed || !before.length || !this.#missing.length)) {
      void this.refresh().catch(() => this.#ctx.log('Tela model refresh failed', 'error'))
    }
    return true
  }

  update(owned: boolean, external: boolean): void {
    if (this.#disposed) return
    const switched = owned !== this.#owned || external !== this.#external
    this.#owned = owned
    this.#external = external
    if ((owned && this.#scan(false)) || switched) this.#changed()
  }

  onChange(listener: () => void): () => void {
    if (!this.#disposed) this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed() {
    for (const listener of this.#listeners) listener()
  }

  dispose(): void {
    this.#disposed = true
    this.#listeners.clear()
    for (const stop of this.#off) stop()
  }

  #parts() {
    return this.#ctx.downloads.list().filter(ours)
  }

  state(): LibraryState {
    const builds = this.#engines.state()
    const shown = this.#external ? { items: builds.items.filter((i) => i.state === 'downloading') } : builds
    const parts = this.#parts()
    const active = parts.filter(live)
    const fetching = this.#adding || active.length > 0
    if (!fetching && (this.#external || !this.#owned || !this.#missing.length)) return shown
    const failed = parts.find((d) => d.state === 'failed')
    const problem = this.#problem ?? (failed && (failed.problem ?? '下载失败，请重试'))
    const item: LibraryItem = {
      id,
      name,
      kind: 'model',
      note: 'INT8 · 视频',
      tip: `含主模型、Qwen3-VL 32B 文本编码器和音视频 VAE，整套约 51.53 GB。许可：${licence}，不覆盖欧盟、英国、韩国及美国；视频重绘与关键帧改片另需手动导入 INT4 模型`,
      capabilities: ['text-to-video', 'image-to-video', 'references'],
      size: fetching ? total : sizeOf(this.#missing),
      state: fetching ? 'downloading' : problem ? 'failed' : 'available',
    }
    if (fetching) {
      const bytes = this.#missing.reduce((n, file) => {
        const path = this.#path(file)
        return n + Math.min(file.size, active.find((d) => d.file === path)?.bytes ?? 0)
      }, 0)
      item.progress = { fraction: (total - sizeOf(this.#missing) + bytes) / total }
      if (active.some((d) => d.state === 'paused')) item.paused = true
    } else if (problem) item.problem = problem
    return { ...shown, items: [...shown.items, item] }
  }

  #local() {
    if (this.#external) throw new Error('请先断开外部 Tela 服务，再管理本机引擎和模型')
  }

  download(item: string): void {
    this.#local()
    if (item.startsWith('engine:')) return this.#engines.download(item)
    if (item !== id || !this.#owned || this.#adding || this.#disposed) return
    const active = this.#parts().filter(live)
    if (active.some((d) => d.state !== 'paused')) return
    this.#scan(false)
    if (!this.#missing.length) return
    this.#adding = { cancelled: false }
    this.#problem = undefined
    this.#changed()
    // Resume in the original group. A new attempt gets its own so a cancel cannot remove earlier completed files.
    const group = { id: active[0]?.group ?? `${id}:${randomUUID()}`, name }
    void this.#enqueue(group)
      .catch((error: unknown) => {
        if (this.#adding?.cancelled) return
        this.#ctx.log(`Tela model download: ${String(error)}`, 'error')
        this.#problem = '无法添加模型下载，请检查下载位置后重试'
      })
      .finally(() => {
        this.#adding = undefined
        this.#changed()
      })
  }

  async #enqueue(group: { id: string; name: string }) {
    const missing = this.#missing
    const models = this.#ctx.models.list()
    for (const file of missing) {
      const path = this.#path(file)
      if (statSync(path, { throwIfNoEntry: false })) {
        this.#problem = `同名文件大小不符，请先移走 ${path} 后重试`
        return
      }
      const other = models.find((m) => m.sha256 === file.sha256 && m.path !== path)
      if (other && statSync(other.path, { throwIfNoEntry: false })?.size === file.size) {
        this.#problem = `模型库已有 ${file.name}，请将它放到 ${path} 后重试`
        return
      }
    }
    let queued: string | undefined
    try {
      for (const { dest, size, sha256, kind, name } of missing) {
        queued = await this.#ctx.downloads.enqueue({
          urls: [`${page}/resolve/main/${dest}`],
          file: `tela/${dest}`,
          into: 'models',
          name,
          size,
          sha256,
          group,
          model: { kind, site: 'Hugging Face', page, card: { name, licence } },
        })
        if (this.#adding?.cancelled || this.#disposed) break
      }
    } finally {
      // A cancel can precede the first id or arrive while a later request is refused.
      if (this.#adding?.cancelled && queued) this.#ctx.downloads.cancel(queued)
    }
  }

  cancel(item: string): void {
    if (item.startsWith('engine:')) return this.#engines.cancel(item)
    if (item !== id) return
    if (this.#adding) this.#adding.cancelled = true
    else {
      const part = this.#parts().find(live)
      if (part) this.#ctx.downloads.cancel(part.id)
    }
  }

  async use(item: string): Promise<void> {
    this.#local()
    await this.#engines.use(item)
  }

  async remove(item: string): Promise<void> {
    this.#local()
    if (!item.startsWith('engine:')) throw new Error('请在「模型库」中删除模型')
    await this.#engines.remove(item)
  }
}
