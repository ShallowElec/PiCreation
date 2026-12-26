import { COLAB_MIN_RETRY_SECONDS, type ColabPlan, type ColabWait } from '../shared/calls/colab'
import { KernelError } from '../shared/rpc'
import { ColabCommandError } from './cli'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const BACKOFF = [COLAB_MIN_RETRY_SECONDS * 1_000, 30_000, MINUTE, 2 * MINUTE, 5 * MINUTE]

/** Both the confirmation and the start must still refer to a future appointment. */
export function checkStart({ startAt }: ColabPlan) {
  if (startAt === undefined) return
  const delay = startAt - Date.now()
  if (delay < 0 || delay > DAY) throw new KernelError('invalid', '请选择未来 24 小时内的开始时间')
}

function until(at: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, at - Date.now())
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}

/** The CLI must have confirmed both a refusal and an empty session list. A lost reply can still allocate a GPU. */
export async function acquireGpu<T>(
  id: string,
  kind: ColabWait['kind'],
  plan: ColabPlan,
  signal: AbortSignal,
  show: (state?: ColabWait) => void,
  run: (check: () => void, allocated: () => void) => Promise<T>,
): Promise<T> {
  const { gpu, retrySeconds } = plan
  const fixedDelay = retrySeconds === undefined ? undefined : retrySeconds * 1_000
  let nextAt = plan.startAt ?? Date.now()
  const end = nextAt + DAY
  let attempt = 0
  let applying = true
  const check = () => {
    signal.throwIfAborted()
    if (applying && Date.now() >= end) throw new KernelError('unavailable', `等待 ${gpu} 已满 24 小时，请稍后再试`)
  }
  const allocated = () => {
    if (!applying) return
    applying = false
    show()
  }
  try {
    for (;;) {
      if (nextAt > Date.now()) {
        show({ id, kind, gpu, attempt, nextAt, until: end })
        do await until(nextAt, signal)
        while (Date.now() < nextAt)
      }
      check()
      show({ id, kind, gpu, attempt: ++attempt, until: end })
      try {
        return await run(check, allocated)
      } catch (error) {
        if (!applying || !(error instanceof ColabCommandError) || error.stage !== 'create' || error.failure !== 'full') throw error
        check()
        const delay = fixedDelay ?? BACKOFF[Math.min(attempt - 1, BACKOFF.length - 1)]!
        nextAt = Math.min(end, Date.now() + delay)
      }
    }
  } finally {
    allocated()
  }
}
