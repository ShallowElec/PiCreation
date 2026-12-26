/** Evidence belongs to one turn: another page's edits, an earlier picture and a past approval are not its work. */
import { assetAvailable } from './filmAcceptance'
import type { Finished } from './keptRuns'
import type { Session } from './session'
import type { ActivityView } from './shared/activity'
import type { Receipt } from './shared/agent'
import { needsProjectMedia, sameGeneration } from './shared/delivery'
import { currentResult, readImage, shownResult, type Result } from './shared/image'
import { stillOf, type MediaAsset } from './shared/media'
import type { ToolResult } from './tools/registry'

const LOOKUPS = new Set(['find_models', 'prepare_compute', 'find_action', 'read_app'])
const MAX_LOOKUPS = 8

/** Reading the next page of a large catalogue is not another attempt at discovering a way forward. */
function paged(args: unknown): boolean {
  if (!args || typeof args !== 'object') return false
  if ('reads' in args && Array.isArray(args.reads)) return args.reads.length > 0 && args.reads.every(paged)
  return (
    ('offset' in args && typeof args.offset === 'number' && args.offset > 0) ||
    ('chunk' in args && typeof args.chunk === 'number' && args.chunk > 0) ||
    ('args' in args && paged(args.args))
  )
}

/** Bound catalogue exploration, not the number of shots the person can ask to inspect, edit or wait for. */
export class Inspections {
  count = 0
  #lookups = 0
  #revision: number | undefined
  #blocker: ToolResult['computeReport']
  #seen = new Map<string, number>()

  reset(): void {
    this.count = 0
    this.#lookups = 0
    this.#blocker = undefined
    this.#seen.clear()
  }

  /** Let the model act on the last answer or finish. Stop only when it goes back to looking again. */
  before(name: string, args: unknown, revision: number): string | undefined {
    if (this.#revision !== revision) {
      this.reset()
      this.#revision = revision
    }
    if (!LOOKUPS.has(name) || paged(args)) return
    if (this.#lookups < MAX_LOOKUPS && (this.#seen.get(JSON.stringify([name, args])) ?? 0) < 3) return
    const { reason, next } = this.#blocker ?? {}
    return ['反复检查未取得进展，已停止查找', reason, next ? `下一步：${next}` : '请核对目标或补充要求后继续'].filter(Boolean).join('。')
  }

  after(name: string, args: unknown, result: ToolResult): string | undefined {
    this.count++
    if (!LOOKUPS.has(name) || paged(args)) return
    if (result.computeReport) {
      if (result.computeReport.ready && this.#blocker) this.reset()
      this.#blocker = result.computeReport.ready ? undefined : result.computeReport
    }
    const key = JSON.stringify([name, args])
    const attempts = (this.#seen.get(key) ?? 0) + 1
    this.#seen.set(key, attempts)
    if (++this.#lookups === MAX_LOOKUPS / 2 || attempts === 2)
      return 'Use the information already found. If blocked, report the reason and next step instead of repeating lookups.'
  }
}

/** A thumbnail proves nothing about a different take, another card or a whole video. */
export class PictureReview {
  vision = false
  readonly #runs = new Map<string, ActivityView>()
  readonly #shown = new Set<string>()
  readonly #files = new Map<string, MediaAsset>()
  readonly #parts = new Set<string>()
  readonly #selected = new Map<string, { preview: string; source?: Result }>()

  /** A layer, mask or secondary output must survive delivery but is not a separate generation. */
  #part({ asset, poster }: Pick<MediaAsset, 'asset' | 'poster'>): void {
    this.#parts.add(asset)
    if (poster) this.#parts.add(poster)
  }

  added({ node, results, shown }: Finished): void {
    for (const result of results) {
      this.#files.set(result.asset, result)
      if (result.layers) for (const layer of result.layers) this.#part(layer)
      if (result.extras) for (const extra of result.extras) this.#part(extra)
      if (result.tracking) this.#part(result.tracking.mask)
    }
    const source = results[0]
    if (shown && source) this.#selected.set(node, { preview: stillOf(source) ?? source.asset, source })
  }

  /** A completed edit step may replace the original preview. Only the last selection on each card must still be showing. */
  observe(entry: ActivityView): void {
    // A card runs one job at a time. A retry supersedes its failure, never another card's.
    for (const target of entry.targets ?? []) this.#runs.set(target.id, entry)
    for (const { field, node, after } of entry.changes ?? []) {
      if (field !== 'picture' || !node || !after || !('asset' in after)) continue
      const selected = this.#selected.get(node)
      if (selected) selected.preview = after.asset
      else this.#selected.set(node, { preview: after.asset })
    }
  }

  shown(images: NonNullable<ToolResult['images']>): void {
    for (const image of images) if (image.asset) this.#shown.add(image.asset)
  }

  async reply(session: Session, turn: string, text: string): Promise<Pick<Receipt, 'outcome' | 'reply' | 'message'>> {
    const count = session.generated(turn)
    if (!count && !this.#runs.size) return { outcome: 'done', reply: text }
    const failed = (message: string) => ({ outcome: 'error' as const, reply: '', message })
    for (const entry of this.#runs.values()) {
      if (entry.outcome === 'failed') return failed(`生成未全部完成：${entry.reason ?? '请查看任务详情'}`)
      if (entry.outcome !== 'done') return { outcome: 'done', reply: '生成任务尚未完成，请在画布上查看进度。' }
    }
    const missing = '生成文件缺失、已更改或无法读取，请检查任务结果。'
    const sizes = new Set<string>()
    let reviewed = this.#files.size > 0 || this.#selected.size > 0
    for (const [asset, result] of this.#files) {
      if (!(await assetAvailable(session, asset))) return failed(missing)
      sizes.add(`${result.width}×${result.height}`)
      if (!this.#shown.has(asset)) reviewed = false
    }
    for (const asset of this.#parts) {
      if (!this.#files.has(asset) && !(await assetAvailable(session, asset))) return failed(missing)
      if (!this.#shown.has(asset)) reviewed = false
    }
    for (const { preview } of this.#selected.values())
      if (!this.#files.has(preview) && !(await assetAvailable(session, preview))) return failed(missing)
    for (const [node, { preview, source }] of this.#selected) {
      const card = readImage(session.bus.document.nodes[node])
      const result = card && shownResult(card)
      const current = card && currentResult(card)
      if (
        !result ||
        (stillOf(result) ?? result.asset) !== preview ||
        (source && needsProjectMedia(source, null) && (!current || !sameGeneration(current, source)))
      )
        return failed('画布上的结果已更改，请重新检查当前版本。')
      if (!this.#shown.has(result.asset)) reviewed = false
    }
    const size = sizes.size === 1 ? `（${[...sizes][0]}）` : ''
    const facts = count ? `已生成 ${count} 个结果${size}。` : '编辑步骤已结束。'
    const review =
      reviewed && text ? `\n画面检查（模型判断）：${text}` : `${this.vision ? '未逐一查看成图' : '当前模型不支持看图'}，画面内容尚未核验。`
    return { outcome: 'done', reply: facts + review }
  }
}
