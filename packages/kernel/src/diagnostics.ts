/** Only fixed categories reach this boundary. No exception text, application logs or identifiers enter a report. */
import { createHash, randomUUID } from 'node:crypto'
import { DeliveryUnknown, submitFeedback, type FeedbackProject } from './feedbackHttp'

const incidents = {
  save_failed: ['项目保存失败', 'save', 'response'],
  plugin_disabled: ['插件反复退出后已停用', 'recover', 'recovery'],
  agent_canvas_read_failed: ['Agent 发现画布读取异常', 'load', 'response'],
  agent_edit_failed: ['Agent 发现画布编辑异常', 'submit', 'response'],
  agent_generation_failed: ['Agent 发现生成异常', 'submit', 'response'],
  agent_provider_setup_failed: ['Agent 发现模型服务配置异常', 'load', 'prepare'],
  agent_tool_failed: ['Agent 发现工具执行异常', 'submit', 'response'],
  agent_wrong_result: ['Agent 发现工具结果与实际状态不符', 'submit', 'response'],
  agent_misleading_tool: ['Agent 发现工具说明与行为不符', 'submit', 'prepare'],
  generation_failed: ['引擎生成失败', 'submit', 'response'],
  generation_incompatible_tier: ['生成质量和模型精度不兼容', 'submit', 'response'],
  generation_out_of_memory: ['生成时内存或显存不足', 'submit', 'response'],
  model_import_failed: ['模型导入失败', 'load', 'response'],
  install_failed: ['运行环境安装失败', 'load', 'prepare'],
  runtime_start_failed: ['运行时启动失败', 'load', 'response'],
  runtime_exited: ['运行时意外退出', 'recover', 'recovery'],
  download_failed: ['模型下载失败', 'load', 'response'],
  export_failed: ['导出失败', 'save', 'response'],
  upload_terminal: ['项目上传失败', 'submit', 'request'],
  extension_queue_failed: ['浏览器扩展添加下载失败', 'submit', 'response'],
  upload_failed: ['分片上传连续失败', 'submit', 'request'],
  render_failed: ['界面未能显示', 'render', 'render'],
  extension_failed: ['浏览器扩展请求失败', 'load', 'request'],
  renderer_gone: ['桌面页面意外停止', 'render', 'render'],
  kernel_gone: ['后台服务意外停止', 'recover', 'recovery'],
  main_gone: ['桌面程序意外停止', 'recover', 'recovery'],
} as const
type Kind = keyof typeof incidents
export type Surface = 'desktop' | 'kernel' | 'web' | 'extension'
type Observation = { kind: Kind; at: number; duration?: number }

export function summary(kind: Kind) {
  const [summary] = incidents[kind]
  return {
    kind,
    summary,
    fingerprint: createHash('sha256')
      .update(kind + '\0' + summary)
      .digest('hex')
      .slice(0, 16),
  }
}

/** A subscription owns every buffer and pending request for exactly one grant of consent. */
export class Diagnostics {
  readonly lease = randomUUID()
  readonly #stop = new AbortController()
  readonly #recent: Observation[] = []
  readonly #queue: string[] = []
  #sending = false
  readonly #pending = new Map<Kind, { count: number; observation: Observation; timer: NodeJS.Timeout }>()
  readonly #config: FeedbackProject
  readonly #context: { platform: string; app_version: string }
  constructor(config: FeedbackProject, platform: Surface, version: string) {
    this.#config = config
    this.#context = { platform, app_version: version }
  }
  stop() {
    this.#stop.abort()
    this.#recent.length = 0
    this.#queue.length = 0
    for (const { timer } of this.#pending.values()) clearTimeout(timer)
    this.#pending.clear()
  }
  record(kind: Kind, duration?: number) {
    if (this.#stop.signal.aborted) return
    const observation = { kind, at: performance.now(), duration }
    this.#recent.push(observation)
    if (this.#recent.length > 8) this.#recent.shift()
    const waiting = this.#pending.get(kind)
    if (waiting) {
      if (!waiting.count) waiting.observation = observation
      waiting.count = Math.min(0xffffffff, waiting.count + 1)
      return
    }
    // Only the new occurrences in the window get a second id. A transport retry keeps its original bytes.
    const timer = setTimeout(() => {
      const entry = this.#pending.get(kind)
      this.#pending.delete(kind)
      if (entry?.count) this.#send(entry.observation, entry.count)
    }, 1000).unref()
    this.#pending.set(kind, { count: 0, observation, timer })
    queueMicrotask(() => this.#send(observation, 1))
  }
  #send({ kind, duration }: Observation, repeat_count: number) {
    if (this.#stop.signal.aborted) return
    const [, operation, stage] = incidents[kind]
    const diagnostics = {
      operation,
      stage,
      outcome: 'failed',
      duration_ms: duration,
      ...(kind === 'upload_failed' ? { retry_count: 2 } : {}),
    }
    const payload = {
      type: 'bug',
      event_id: randomUUID(),
      error: { ...summary(kind), repeat_count },
      context: { ...this.#context, extra: { diagnostics } },
    }
    if (this.#queue.length < 8) this.#queue.push(JSON.stringify(payload))
    if (!this.#sending) void this.#drain()
  }

  async #drain() {
    this.#sending = true
    try {
      while (this.#queue.length) {
        const json = this.#queue.shift()!
        try {
          await submitFeedback(this.#config, json, this.#stop.signal)
        } catch (error) {
          if (this.#stop.signal.aborted) return
          // Wait for new activity instead of a retry timer. Keep at most one uncertain delivery.
          if (error instanceof DeliveryUnknown) {
            this.#queue.unshift(json)
            this.#queue.length = Math.min(this.#queue.length, 8)
            return
          }
          // A refused report is not an application failure and must never recursively report itself.
        }
      }
    } finally {
      this.#sending = false
    }
  }

  evidence(logs: boolean, incident: boolean) {
    const now = performance.now()
    const actions = this.#recent.map(({ kind, at }) => ({
      name: kind,
      result: 'failed',
      age_s: Math.min(86400, Math.floor((now - at) / 1000)),
    }))
    return {
      ...(incident && actions.length ? { incident: { actions } } : {}),
      ...(logs && actions.length ? { logs_tail: this.#recent.map(({ kind }) => incidents[kind][0]).join('\n') } : {}),
    }
  }
}
