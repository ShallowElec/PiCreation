/** Evidence belongs to one turn: another page's edits, an earlier picture and a past approval are not its work. */
import type { AgentModels } from '@picreation/agent'
import { assetAvailable } from './filmAcceptance'
import type { Finished } from './keptRuns'
import { plain } from './plain'
import { withoutSecrets } from './said'
import { KernelError } from './shared/rpc'
import type { Session } from './session'
import type { ActivityView } from './shared/activity'
import type { AgentTurn, Receipt } from './shared/agent'
import type { RunState } from './shared/api'
import { MACHINE_ID, SERVER_MACHINE } from './shared/calls/machines'
import { PLACES } from './shared/catalogue'
import type { ComputeTarget } from './shared/creation'
import { needsProjectMedia, sameGeneration } from './shared/delivery'
import { cardTitle, currentResult, nameFromPrompt, readImage, shownResult, type Result } from './shared/image'
import { stillOf, type MediaAsset } from './shared/media'
import { actions } from './tools/actionIndex'
import type { ToolResult } from './tools/registry'

const LOOKUPS = new Set(['find_models', 'prepare_compute', 'find_action', 'read_app', 'read_skill'])

const GUIDES = {
  domain: '工作区与审批',
  tools: '工具用法',
  'picreation-continuity': '画面连续性',
  'picreation-scene-draft': '场景草稿',
  'picreation-shot-list': '分镜表',
}
const CAPABILITIES = {
  image: '图片',
  video: '视频',
  'text-to-image': '文生图',
  'image-to-image': '图生图',
  'text-to-video': '文生视频',
  'image-to-video': '图生视频',
  inpaint: '局部重绘',
}
const TARGETS = { local: '本机', remote: '远程机器', owned: '本机与远程机器', cloud: '云端平台' }

const words = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(' · ')
const named = (table: Readonly<Record<string, string>>, key: unknown) =>
  typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined
const fields = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {})
const countOf = (value: unknown, unit: string) => (Array.isArray(value) && value.length ? `${value.length} ${unit}` : undefined)

/** A catalogue label may come from a plugin or a worker. Drop a suspicious value, not just its path prefix. */
function display(text: string | undefined, length = 28): string | undefined {
  if (!text || text.length > 200 || /[\\/@:=?%]|\d+(?:\.\d+){3}|(?:sk[-_]|bearer |token|secret|password)/i.test(text)) return
  if (withoutSecrets(text) !== text || plain(text, text.length) !== text) return
  return text.length <= length ? text : plain(text, length)
}

function location(machine: unknown, target?: ComputeTarget) {
  if (machine === 'local') return '本机'
  if (machine === SERVER_MACHINE) return '服务器'
  if (typeof machine === 'string' && MACHINE_ID.test(machine)) return `远程机 …${machine.slice(-4)}`
  return target && TARGETS[target]
}

/** Only labels and counts, never a search phrase, the input of an action or a card's prompt. */
function operation(name: string, args: unknown, target?: ComputeTarget, info?: ToolResult['inspection']): string | undefined {
  const query = fields(args)
  const capability = named(CAPABILITIES, query.capability)
  switch (name) {
    case 'prepare_compute':
      return words('检查生成算力', capability ?? '图片和视频', display(info?.location) ?? location(query.machine, target))
    case 'find_models':
      return words('找模型', capability, query.ready === true ? '仅已就绪' : undefined, target && TARGETS[target])
    case 'read_skill':
      return words('查阅创作指南', query.name === undefined ? '目录' : named(GUIDES, query.name))
    case 'find_action': {
      const at = named(PLACES, query.at) ?? Object.values(PLACES).find((place) => place === query.at)
      const hits = info?.matches
      const matches = hits === undefined ? countOf(query.ids, '项') : hits ? `匹配 ${hits} 项` : '未找到匹配项'
      return words('查找操作', at, matches, display(info?.action))
    }
    case 'read_app': {
      const id = Array.isArray(query.reads) && fields(query.reads[0]).id
      const title = typeof id === 'string' ? actions().get(id)?.title : undefined
      return words(
        '查看应用',
        title ?? named({ document: '项目内容', settings: '设置', batch: '操作结果' }, id),
        countOf(query.reads, '项'),
      )
    }
    case 'wait_for_run':
      return '正在获取任务结果'
    case 'inspect_item':
      return query.images === true ? '核对卡片预览' : '查看卡片'
    case 'create_pictures':
      if (Array.isArray(query.alternatives)) return `准备候选图 · ${query.alternatives.length + 1} 个方案`
      if (Array.isArray(query.pictures) && query.pictures.length === 1 && fields(query.pictures[0]).variantOf) return '保留原图，准备变体'
      return words('添加生成卡片', countOf(query.pictures, '张'))
    case 'show':
      return query.recommend ? '展示推荐的候选图' : undefined
    case 'generate':
      return words(query.what === 'steps' ? '运行编辑步骤' : '请求生成', countOf(query.items, '张卡片'))
  }
}

function finding(name: string, { computeReport: report, inspection: info }: ToolResult) {
  const model = display(info?.model?.replace(/\.safetensors$/i, ''))
  if (report && !report.ready) {
    const reason = display(report.reason, 42) ?? '生成尚未就绪'
    const next = display(report.next?.split('。', 1)[0], 32) ?? '检查引擎与模型库'
    return words(model, reason, `下一步：${next}`)
  }
  if (name === 'prepare_compute' && report?.ready) return words(model, '已就绪')
  if (name === 'find_models' && info?.matches !== undefined) {
    if (!info.matches) return '未找到匹配模型，可调整筛选条件'
    const ready = info.ready === undefined ? undefined : info.ready ? '已就绪' : '未就绪，可检查模型文件与引擎'
    const example = words(model, display(info.location), ready)
    return words(`匹配 ${info.matches} 项`, info.matches > 1 && example ? `首项：${example}` : example)
  }
}

/** Name the request, not a predicted action. Only fixed labels can reach the status, never words from an approval. */
export function openingStatus(
  phase: 'view' | 'model' | 'approval' | 'steer',
  text: string,
  checksOnly: boolean,
  film: boolean,
  compute?: ComputeTarget,
): string {
  const stage = {
    view: '正在获取项目视图',
    model: '等待模型响应',
    approval: '已收到答复，等待继续',
    steer: '已收到补充，等待继续',
  }[phase]
  let subject: string | undefined
  if (film) subject = '短片'
  else if (phase !== 'approval') {
    const picture = /图片|图像|出图|生图|配图|插画|海报|照片|绘制|画[一张个幅]|(?:生成|做|出).{0,6}张|\b(?:images?|pictures?|draw)\b/i
    if (/分镜|\bstoryboards?\b/i.test(text)) subject = '分镜'
    else if (/剧本|\b(?:screenplay|script)s?\b/i.test(text)) subject = '剧本'
    else if (/剪辑|时间线|字幕|\btimeline\b/i.test(text)) subject = '剪辑'
    else if (/视频|动画|\bvideos?\b/i.test(text)) subject = '视频'
    else if (picture.test(text)) subject = '图片'
    else if (/画布|卡片|节点|\bcanvas\b/i.test(text)) subject = '画布'
    else if (/模型|算力|显卡|\b(?:models?|gpu)\b/i.test(text)) subject = '模型与算力'
  }
  const goal = words(subject && `${subject}任务`, checksOnly ? '只检查' : undefined, compute && TARGETS[compute])
  return goal ? `${stage}\n${goal}` : stage
}

/** Stop unchanged loops, not a search that explores new options or sees a changing catalogue. */
export class Inspections {
  count = 0
  summary: string | undefined
  #target: ComputeTarget | undefined
  #checking: string | undefined
  #finding: string | undefined
  #revision: number | undefined
  #blocker: ToolResult['computeReport']
  #seen = new Map<string, { text: string; times: number }>()

  reset(): void {
    this.count = 0
    this.summary = undefined
    this.#finding = undefined
    this.#checking = undefined
    this.#target = undefined
    this.#blocker = undefined
    this.#seen.clear()
  }

  #at(revision: number): void {
    if (this.#revision === revision) return
    this.reset()
    this.#revision = revision
  }

  start(name: string, args: unknown, target?: ComputeTarget, revision?: number): string | undefined {
    if (revision !== undefined) this.#at(revision)
    this.summary = undefined
    this.#target = target
    const label = operation(name, args, target)
    const status = label && this.#finding ? `${label}\n上次：${this.#finding}` : label
    this.#checking = name === 'prepare_compute' ? status : undefined
    return status
  }

  progress(text: string): string {
    return this.#checking ? `${text}\n${this.#checking}` : text
  }

  /** Let the model act on the last answer or finish. Stop only when it goes back to looking again. */
  before(name: string, args: unknown, revision: number): string | undefined {
    this.#at(revision)
    if (!LOOKUPS.has(name) || (this.#seen.get(JSON.stringify([name, args]))?.times ?? 0) < 3) return
    const reason = display(this.#blocker?.reason, 100)
    const next = display(this.#blocker?.next, 160)
    return ['反复检查未取得进展，已停止查找', reason, next ? `下一步：${next}` : '请核对目标或补充要求后继续'].filter(Boolean).join('。')
  }

  after(name: string, args: unknown, result: ToolResult, read = true): void {
    const label = operation(name, args, this.#target, result.inspection)
    const previous = this.#finding
    if (!read && !result.isError) this.reset()
    if (read && name !== 'wait_for_run') this.count++
    this.#checking = undefined
    this.summary = label && `${result.isError ? '未成功' : '上一步'}：${label}`
    if (!result.isError && (name === 'wait_for_run' || name === 'inspect_item')) {
      const previews = result.images?.length
      if (previews) this.summary = `${name === 'wait_for_run' ? '已收到成图预览' : '已收到卡片预览'} · ${previews} 张`
      else if (name === 'wait_for_run') this.summary = words('已查询任务状态', countOf(fields(args).runs, '项任务'))
    }
    if (read && LOOKUPS.has(name)) {
      if (result.computeReport) {
        // Readiness ended the loop, but the person still saw every check leading up to it.
        if (result.computeReport.ready && this.#blocker) this.#seen.clear()
        this.#blocker = result.computeReport.ready ? undefined : result.computeReport
      }
      const key = JSON.stringify([name, args])
      const prior = this.#seen.get(key)
      this.#seen.set(key, { text: result.text, times: prior?.text === result.text ? prior.times + 1 : 1 })
    }
    // A search with no matches does not supersede the worker's explanation of why the model is unavailable.
    if (
      name === 'find_models' &&
      !result.isError &&
      result.inspection?.matches === 0 &&
      !result.computeReport &&
      previous &&
      this.#blocker
    ) {
      this.summary = `${this.summary} · 未找到匹配模型\n上次：${previous}`
      return
    }
    const detail = !result.isError && (name === 'prepare_compute' || name === 'find_models') ? finding(name, result) : undefined
    if (detail) {
      this.#finding = words(name === 'prepare_compute' ? display(result.inspection?.location) : undefined, detail)
      this.summary = `${this.summary}\n${detail}`
    } else if (previous && (LOOKUPS.has(name) || name === 'create_pictures')) this.summary = `${this.summary}\n上次：${previous}`
  }
}

/** A thumbnail proves nothing about a different take, another card or a whole video. */
export class PictureReview {
  vision = false
  /** How many older results to ignore until each card returns a take for this comparison. */
  candidates?: Map<string, number>
  /** A draft or declined order has no pixels to compare and must not disqualify the originals. */
  pendingVariant?: string
  #pick: Receipt['recommendation']
  readonly #runs = new Map<string, ActivityView>()
  readonly #shown = new Set<string>()
  readonly #pending: NonNullable<ToolResult['images']> = []
  readonly #files = new Map<string, MediaAsset>()
  readonly #parts = new Set<string>()
  readonly #selected = new Map<string, { preview: string; source?: Result }>()
  readonly #orders = new Map<string, { seq: number; count: number; made: number; name: string }>()
  #left = 0
  progress?: Pick<AgentTurn, 'activePicture' | 'status'>

  /** A revision may finish after the turn watching its results has ended, even while a later turn waits. */
  syncVariant(session: Session): void {
    const node = this.pendingVariant
    if (!node || session.runs.has(node)) return
    const card = readImage(session.bus.document.nodes[node])
    if (card && currentResult(card)) this.#includeVariant(node)
  }

  #includeVariant(node: string): void {
    if (node !== this.pendingVariant || !this.candidates) return
    this.candidates.set(node, 0)
    this.pendingVariant = undefined
    this.#pick = undefined
  }

  /** Use the queue's own snapshots. A preview frame is not another result or another camera move. */
  track(session: Session, turn: string, states: readonly RunState[]): boolean {
    this.syncVariant(session)
    let active: string | undefined
    let left = 0
    let started = false
    for (const run of states) {
      if (run.state === 'failed' || run.kind !== 'generate' || session.runs.origin(run.node)?.turn !== turn) continue
      const { node } = run
      const seq = session.runs.latest(node)!
      let order = this.#orders.get(node)
      if (order?.seq !== seq) {
        const p = readImage(session.bus.document.nodes[node])
        if (p?.recipe?.output !== 'image') continue
        // An untitled picture defaults to the start of its prompt. Don't echo it in the work bar.
        const name = p.name === nameFromPrompt(p.recipe.prompt) ? undefined : display(cardTitle(session.bus.document, p))
        order = { seq, count: p.recipe.count, made: 0, name: name ?? `第 ${this.#orders.size + 1} 张` }
        this.#orders.set(node, order)
        started = true
      }
      if (run.state === 'queued' ? run.paused : run.stopping) continue
      left += Math.max(0, order.count - order.made)
      if (run.state === 'running' && !run.asking && run.phase !== '排队中' && !run.waits) active ??= node
    }
    if (!started && left === this.#left && active === this.progress?.activePicture) return false
    this.#left = left
    if (!left) {
      this.progress = undefined
      return true
    }
    let done = 0
    let total = 0
    for (const order of this.#orders.values()) {
      total += order.count
      done += order.made
    }
    const missing = total - done - left
    const counts = words(`已完成 ${done}/${total}`, `剩余 ${left} 张`, missing > 0 ? `未出图 ${missing} 张` : undefined)
    const current = active ? words('正在生成', this.#orders.get(active)?.name) : '等待生成'
    const status = `${counts}\n${current}`
    this.progress = { status, ...(active && { activePicture: active }) }
    return true
  }

  /** A layer, mask or secondary output must survive delivery but is not a separate generation. */
  #part({ asset, poster }: Pick<MediaAsset, 'asset' | 'poster'>): void {
    this.#parts.add(asset)
    if (poster) this.#parts.add(poster)
  }

  added({ node, results, shown }: Finished): void {
    const order = this.#orders.get(node)
    if (order) order.made += results.length
    // A repeated seed can return pixels already on the card without growing its result list.
    if (results.length && this.candidates?.get(node)) this.candidates.set(node, 0)
    for (const result of results) {
      this.#files.set(result.asset, result)
      if (result.layers) for (const layer of result.layers) this.#part(layer)
      if (result.extras) for (const extra of result.extras) this.#part(extra)
      if (result.tracking) this.#part(result.tracking.mask)
    }
    const source = results[0]
    if (shown && source) {
      this.#includeVariant(node)
      if (this.#pick && this.candidates?.has(node)) this.#pick = undefined
      this.#selected.set(node, { preview: stillOf(source) ?? source.asset, source })
    }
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

  previews(images: NonNullable<ToolResult['images']>): void {
    for (const image of images) if (image.asset) this.#pending.push(image)
  }

  /** A tool call planned beside a wait has not seen its result. Count only previews sent in a later vision request. */
  request(vision: boolean, messages: Parameters<AgentModels['stream']>[1]['messages']): void {
    this.vision = vision
    if (!this.#pending.length) return
    if (vision) {
      for (let i = messages.length - 1; i >= 0 && this.#pending.length; i--) {
        const message = messages[i]!
        if (message.role === 'assistant') break
        if (message.role !== 'toolResult') continue
        for (const part of message.content) {
          if (part.type !== 'image') continue
          const index = this.#pending.findIndex((image) => image.data === part.data && image.mime === part.mimeType)
          if (index !== -1) this.#shown.add(this.#pending.splice(index, 1)[0]!.asset!)
        }
      }
    }
    this.#pending.length = 0
  }

  /** After an approval the handles can survive, but a new vision request must see the earlier takes again. */
  requirePreviews(session: Session): void {
    for (const [id, before] of this.candidates ?? []) {
      const card = readImage(session.bus.document.nodes[id])
      const asset = card && card.results.length > before && shownResult(card)?.asset
      const expected = this.#selected.get(id)
      if (!this.vision || !asset || (expected && expected.preview !== asset) || !this.#shown.has(asset))
        throw new KernelError('conflict', 'Review every current candidate with inspect_item and images:true before choosing or refining.')
      if (!expected) this.#selected.set(id, { preview: asset })
    }
  }

  /** A recommendation is about the returned pixels, not the mutable position of a card or a user's favourites. */
  recommend(session: Session, node: string): void {
    if (!this.candidates?.has(node)) throw new KernelError('invalid', 'Choose one of this batch’s candidate cards.')
    this.requirePreviews(session)
    this.#pick = { node, asset: this.#selected.get(node)!.preview }
  }

  async reply(
    session: Session,
    turn: string,
    text: string,
  ): Promise<Pick<Receipt, 'outcome' | 'reply' | 'message' | 'recommendation' | 'assessment'>> {
    const count = session.generated(turn)
    if (!count && !this.#runs.size && !this.#pick) return { outcome: 'done', reply: text }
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
    const facts = count ? `已生成 ${count} 个结果${size}。` : this.#runs.size ? '编辑步骤已结束。' : ''
    const review =
      reviewed && text
        ? `\n模型回复（已收到预览）：${text}`
        : `${this.vision ? '未逐一查看成图' : '当前模型不支持看图'}，画面内容尚未核验。`
    if (this.#pick && this.#selected.get(this.#pick.node)?.preview !== this.#pick.asset)
      return failed('推荐的画面已更改，请重新比较候选图。')
    const best = this.#pick && reviewed && readImage(session.bus.document.nodes[this.#pick.node])
    const choice = best ? `推荐「${best.name}」。` : ''
    return {
      outcome: 'done',
      reply: facts + choice + review,
      ...(best && this.#pick && { recommendation: this.#pick }),
      ...(reviewed && text && { assessment: session.activity?.cut(text) ?? withoutSecrets(text) }),
    }
  }
}
