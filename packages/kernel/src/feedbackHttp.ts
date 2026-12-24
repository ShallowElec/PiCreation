/** Only the host chooses the destination. Neither a plugin error nor a page can supply headers or URLs. */
import { createHash } from 'node:crypto'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { KernelError } from './shared/rpc'

export type CountRevisions = { readonly usageRevision: number; readonly funnelRevision: number }
export type FeedbackProject = { readonly uuid: string; readonly difficulty: 0 | 14 | 16 | 18; readonly counts?: CountRevisions }

// The public submission address is shared by all clients. Only receipt tokens grant access to private replies.
export const feedbackProject: FeedbackProject = {
  uuid: '0d681102-2738-852e-97c3-b21f3d338aa0',
  difficulty: 0,
  // Only the approved counts-only revisions belong here. Changing one resets its local consent.
  counts: { usageRevision: 1, funnelRevision: 1 },
}

const accepted = z.object({ accepted: z.literal(true), id: z.uuidv7(), deduplicated: z.boolean() })
const status = z.object({
  id: z.uuidv7(),
  status: z.enum(['open', 'triaged', 'in_progress', 'resolved', 'ignored']),
  reply: z.string().refine((text) => Buffer.byteLength(text) <= 2048),
})

/** Yield between batches so a proof cannot monopolise the kernel or delay a withdrawal. */
async function proof({ uuid, difficulty }: FeedbackProject, body: string, signal: AbortSignal): Promise<string> {
  const minute = Math.floor(Date.now() / 60000)
  for (let n = 0; ; n++) {
    if (n % 512 === 0) await setImmediate(undefined, { signal })
    const hash = createHash('sha256').update(`${uuid}:${minute}:${n}:`).update(body).digest()
    if (Math.clz32(hash.readUInt32BE()) >= difficulty) return `${minute}:${n}`
  }
}

const feedbackUrl = (config: FeedbackProject) => `https://shitfind.com/v1/feedback/${config.uuid}`

/** Each accepted count increments the total. Unlike feedback, a lost response can never be retried. */
export async function sendCount(config: FeedbackProject, revisions: CountRevisions, body: string, signal: AbortSignal) {
  if (Buffer.byteLength(body) > 128) throw new KernelError('invalid', '匿名统计请求过大。')
  const url = `${feedbackUrl(config)}/activity/${revisions.usageRevision}/${revisions.funnelRevision}/v1/count`
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (config.difficulty) headers['X-PoW-Nonce'] = await proof(config, body, signal)
  signal.throwIfAborted()
  const response = await fetch(url, {
    method: 'POST',
    body,
    headers,
    signal,
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  })
  await response.body?.cancel()
  return response.status === 204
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
  429: '请求过于频繁，请稍后重试。',
  503: '反馈服务暂时不可用，请稍后重试。',
  404: '反馈地址不可用，请更新应用或联系维护者。',
}

async function post(config: FeedbackProject, body: string, cancel: AbortSignal, reading: boolean): Promise<unknown> {
  if (Buffer.byteLength(body) > 65536) throw new KernelError('invalid', failures[413]!)
  const endpoint = feedbackUrl(config)
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(8000)])
  const end = performance.now() + 8000
  const noResponse = () =>
    reading ? new KernelError('unavailable', '未能刷新反馈状态，请检查网络后再试。无需重新提交。') : new DeliveryUnknown()
  try {
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (!reading && config.difficulty) headers['X-PoW-Nonce'] = await proof(config, body, signal)
      signal.throwIfAborted()
      const answer = await fetch(endpoint + (reading ? '/status' : ''), { method: 'POST', redirect: 'error', headers, body, signal })
      if (answer.status === (reading ? 200 : 202)) return await answer.json()
      await answer.body?.cancel()
      if (answer.status === 408) throw noResponse()
      // A 202 can precede storage. Only a receipt lookup can recover from this 404.
      const missingReceipt = reading && answer.status === 404
      if ((missingReceipt || answer.status === 429 || answer.status === 503) && attempt < 2) {
        const after = Number(answer.headers.get('retry-after') ?? '0') * 1000
        const wait = Math.max(after, 250 * 2 ** attempt) + Math.random() * 100
        if (performance.now() + wait < end) {
          await delay(wait, undefined, { signal })
          continue
        }
      }
      if (missingReceipt) throw new KernelError('unavailable', '暂时没有查到这条反馈，已保留上次的状态。请稍后刷新，无需重新提交。')
      throw new KernelError('unavailable', failures[answer.status] ?? '未能确认反馈状态，请稍后重试。')
    }
  } catch (error) {
    if (error instanceof KernelError) throw error
    if (cancel.aborted) throw new KernelError('unavailable', '已取消反馈请求。')
    throw noResponse()
  }
}

export async function submitFeedback(config: FeedbackProject, json: string, signal: AbortSignal): Promise<string> {
  const result = accepted.safeParse(await post(config, json, signal, false))
  if (!result.success) throw new KernelError('unavailable', '没有收到有效的反馈回执。')
  return result.data.id
}

export async function readFeedback(config: FeedbackProject, id: string, token: string, signal: AbortSignal) {
  const result = status.safeParse(await post(config, JSON.stringify({ id, token }), signal, true))
  if (!result.success || result.data.id !== id) throw new KernelError('unavailable', '反馈状态无效，已保留上次的状态。')
  return result.data
}
