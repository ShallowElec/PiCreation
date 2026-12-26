import { createHash } from 'node:crypto'
import type { GenerateRequest, RunError } from '@picreation/plugin-api'

export type Engine = 'tela' | 'sglang' | 'multimodal'
export type Json = Record<string, unknown>
export const names = { tela: 'Tela', sglang: 'SGLang Diffusion', multimodal: 'Multimodal.cpp', 'audio-cpp': 'audio.cpp' }
const ports = { tela: 8765, sglang: 30000, multimodal: 8000 }

export function object(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Only the configured endpoint receives the key, never a redirect or an address from a saved job. */
export class Server {
  readonly name: string
  readonly base: string
  readonly local: boolean
  readonly #key: string | undefined

  constructor(engine: Engine, get: (key: string) => string | undefined) {
    this.name = names[engine]
    const url = URL.parse(get(`${engine}Url`)?.trim() || `http://127.0.0.1:${ports[engine]}`)
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
      throw new Error(`请填写 ${this.name} 的 HTTP 或 HTTPS 地址，不要包含登录信息或查询参数`)
    this.base = url.href.replace(/\/+$/, '').replace(/\/v1$/, '') + '/v1'
    this.local = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(url.hostname)
    this.#key = get(`${engine}Key`)?.trim()
    if (this.#key && !/^[\x21-\x7e]+$/.test(this.#key)) throw new Error(`请检查 ${this.name} API 密钥是否包含空格或特殊字符`)
  }

  sameConnection(other: Server): boolean {
    return this.base === other.base && this.#key === other.#key
  }

  /** Video ids are local to one server; the URL itself may contain a private gateway path. */
  get fingerprint(): string {
    return createHash('sha256').update(`${this.name}:${this.base}`).digest('hex')
  }

  /** The error object may sit beside an echo of the request. Keep only the engine's own message, never the envelope. */
  failure(answer: unknown, request?: GenerateRequest, status?: number): RunError {
    const error = object(answer) ? (answer.error ?? answer.detail) : undefined
    const text = object(error) ? error.message : error
    // Multimodal.cpp accepts bare base64. Its validation errors can quote the input without a data URL prefix.
    const said =
      this.name !== names.multimodal &&
      typeof text === 'string' &&
      ![this.#key, request?.prompt, request?.negative, 'base64,'].some((s) => s && text.includes(s))
        ? text
        : undefined
    const oom =
      (typeof text === 'string' && /out of memory|cuda_error_out_of_memory/i.test(text)) ||
      (object(error) && error.code === 'out_of_memory')
    const message = oom
      ? `${this.name} 显存不足，请减小尺寸或释放显存`
      : status === 401 || status === 403
        ? `${this.name} 拒绝了连接，请检查 API 密钥`
        : object(error) && error.code === 'model_disabled'
          ? `${this.name} 未启用这个模型，请检查启动时指定的 --models`
          : status === 404
            ? `${this.name} 找不到请求的资源，请检查地址、模型或任务是否仍然可用`
            : `${this.name} ${status ? `请求失败（HTTP ${status}）` : '生成失败'}，请检查模型和服务日志`
    return Object.assign(new Error(message), { code: oom ? 'out_of_memory' : 'engine_error', ...(said && { said }) })
  }

  async call(path: string, init: RequestInit, request?: GenerateRequest): Promise<Response> {
    const headers = new Headers(init.headers)
    if (this.#key) headers.set('authorization', `Bearer ${this.#key}`)
    // Tela's local control endpoints are beside the versioned OpenAI API.
    const endpoint = path === '/free' || path === '/health' ? new URL(path, this.base).href : `${this.base}${path}`
    const response = await fetch(endpoint, { ...init, headers, redirect: 'error' }).catch(() => {
      if (init.signal?.aborted && init.signal.reason?.name !== 'TimeoutError') throw init.signal.reason
      throw new Error(`无法连接 ${this.name}，请确认服务已启动并检查地址`)
    })
    if (!response.ok) {
      const error: unknown = await response.json().catch(() => undefined)
      throw Object.assign(this.failure(error, request, response.status), { status: response.status })
    }
    return response
  }

  async json(path: string, init: RequestInit, request?: GenerateRequest): Promise<Json> {
    const response = await this.call(path, init, request)
    const answer: unknown = await response.json().catch(() => undefined)
    if (init.signal?.aborted) throw init.signal.reason
    if (!object(answer)) throw new Error(`${this.name} 返回的数据格式无效，请检查服务地址和版本`)
    if (answer.error && !answer.status) throw this.failure(answer, request)
    return answer
  }

  submit(path: string, body: Json | FormData, r: GenerateRequest, signal: AbortSignal): Promise<Json> {
    const payload = body instanceof FormData ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    return this.json(path, { method: 'POST', signal, ...payload }, r)
  }
}
