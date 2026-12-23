/** Only the host chooses the destination. Neither a plugin error nor a page can supply headers or URLs. */
import { createHash } from 'node:crypto'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { KernelError } from './shared/rpc'

const endpoint = 'https://shitfind.com/v1/feedback'
const accepted = z.object({ accepted: z.literal(true), id: z.uuidv7(), deduplicated: z.boolean() })
const status = z.object({
  id: z.uuidv7(),
  status: z.enum(['open', 'triaged', 'in_progress', 'resolved', 'ignored']),
  reply: z.string().refine((text) => Buffer.byteLength(text) <= 2048),
})

export function feedbackConfig(env: NodeJS.ProcessEnv) {
  if (env['SHITFIND_ENDPOINT'] !== undefined && env['SHITFIND_ENDPOINT'] !== endpoint) return
  const key = env['SHITFIND_PROJECT_KEY']
  const difficulty = env['SHITFIND_POW_DIFFICULTY'] ?? '0'
  return key && /^pk_[a-zA-Z0-9_-]{1,128}$/.test(key) && ['0', '14', '16', '18'].includes(difficulty)
    ? { key, difficulty: Number(difficulty) }
    : undefined
}
type Config = NonNullable<ReturnType<typeof feedbackConfig>>

/** Yield between batches so a proof cannot monopolise the kernel or delay a withdrawal. */
async function proof({ key, difficulty }: Config, body: string, signal: AbortSignal): Promise<string> {
  const minute = Math.floor(Date.now() / 60000)
  for (let n = 0; ; n++) {
    if (n % 512 === 0) await setImmediate(undefined, { signal })
    const hash = createHash('sha256').update(`${key}:${minute}:${n}:`).update(body).digest()
    if (Math.clz32(hash.readUInt32BE()) >= difficulty) return `${minute}:${n}`
  }
}

/** A request may already have arrived. Only a retry of the identical bytes can reuse its receipt. */
export class DeliveryUnknown extends KernelError {
  constructor() {
    super('unavailable', '没有收到反馈服务的确认，请检查网络后重试。')
  }
}

const failures: Record<number, string> = {
  400: '反馈格式无效，请检查内容。',
  415: '反馈格式不受支持，请更新应用。',
  401: '反馈服务配置无效，请联系维护者。',
  403: '反馈验证失败，请检查系统时间或联系维护者。',
  409: '反馈编号与内容冲突，请检查原来的提交。',
  413: '反馈过大，请减少附加信息。',
  429: '提交过于频繁，请稍后重试。',
  503: '反馈服务暂时不可用，请稍后重试。',
  404: '暂时没有查到这条反馈，已保留上次的状态。',
}

async function post(config: Config, body: string, cancel: AbortSignal, reading: boolean): Promise<unknown> {
  if (Buffer.byteLength(body) > 65536) throw new KernelError('invalid', failures[413]!)
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(8000)])
  const end = performance.now() + 8000
  try {
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Project-Key': config.key }
      if (!reading && config.difficulty) headers['X-PoW-Nonce'] = await proof(config, body, signal)
      signal.throwIfAborted()
      const answer = await fetch(endpoint + (reading ? '/status' : ''), { method: 'POST', redirect: 'error', headers, body, signal })
      if (answer.status === (reading ? 200 : 202)) return await answer.json()
      await answer.body?.cancel()
      if (answer.status === 408) throw new DeliveryUnknown()
      if ((answer.status === 429 || answer.status === 503) && attempt < 2) {
        const after = Number(answer.headers.get('retry-after') ?? '0') * 1000
        const wait = Math.max(after, 250 * 2 ** attempt) + Math.random() * 100
        if (performance.now() + wait < end) {
          await delay(wait, undefined, { signal })
          continue
        }
      }
      throw new KernelError('unavailable', failures[answer.status] ?? '未能确认反馈状态，请稍后重试。')
    }
  } catch (error) {
    if (error instanceof KernelError) throw error
    if (cancel.aborted) throw new KernelError('unavailable', '已取消反馈请求。')
    throw new DeliveryUnknown()
  }
}

export async function submitFeedback(config: Config, json: string, signal: AbortSignal): Promise<string> {
  const result = accepted.safeParse(await post(config, json, signal, false))
  if (!result.success) throw new KernelError('unavailable', '没有收到有效的反馈回执。')
  return result.data.id
}

export async function readFeedback(config: Config, id: string, token: string, signal: AbortSignal) {
  const result = status.safeParse(await post(config, JSON.stringify({ id, token }), signal, true))
  if (!result.success || result.data.id !== id) throw new KernelError('unavailable', '反馈状态无效，已保留上次的状态。')
  return result.data
}
