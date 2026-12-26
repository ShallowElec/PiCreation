import { setTimeout as wait } from 'node:timers/promises'
import type { GenerateRequest, JobContext, JobState, JobStatus, Made } from '@picreation/plugin-api'
import { saveVideo } from './media.ts'
import { object, type Json, type Server } from './server.ts'

const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]+$/.test(id)

function saved(server: Server, state: JobState) {
  if (!object(state) || !validId(state.id) || typeof state.seed !== 'number' || state.server !== server.fingerprint) return undefined
  return { id: state.id, seed: state.seed }
}

function status(info: Json): JobStatus {
  switch (info.status) {
    case 'queued':
    case 'in_progress':
      return 'running'
    case 'completed':
    case 'failed':
      return info.status
    default:
      return 'unknown'
  }
}

export async function query(server: Server, state: JobState): Promise<JobStatus> {
  const kept = saved(server, state)
  if (!kept) return 'unknown'
  try {
    return status(await server.json(`/videos/${kept.id}`, { signal: AbortSignal.timeout(10_000) }))
  } catch (error) {
    if (object(error) && error.status === 404) return 'unknown'
    throw error
  }
}

/** Resume never goes through submit, even if the server restarted and forgot the job. */
export async function resume(server: Server, r: GenerateRequest, job: JobContext, state: JobState): Promise<Made> {
  const kept = saved(server, state)
  if (!kept || r.kind !== 'video') throw new Error('无法定位原视频任务，请确认仍连接到提交任务时的服务')
  if (job.signal.aborted) throw job.signal.reason
  return collect(server, r, job, kept.id, kept.seed)
}

export async function submitted(server: Server, r: GenerateRequest, job: JobContext, answer: Json, seed: number): Promise<Made> {
  if (!validId(answer.id)) throw new Error(`${server.name} 没有返回有效的视频任务编号，请在服务上查看原任务`)
  await job.submitted({ id: answer.id, seed, server: server.fingerprint })
  return collect(server, r, job, answer.id, seed, answer)
}

async function collect(server: Server, r: GenerateRequest, job: JobContext, id: string, seed: number, initial?: Json): Promise<Made> {
  const path = `/videos/${id}`
  const signal = job.signal as AbortSignal
  let info = initial?.status === undefined ? undefined : initial
  try {
    for (;;) {
      signal.throwIfAborted()
      info ??= await server.json(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }, r)
      switch (status(info)) {
        case 'completed': {
          job.progress({ phase: '取回结果', fraction: 1 })
          const content = await server.call(`${path}/content`, { signal }, r)
          return { outputs: [await saveVideo(r, info, content, signal)], seed }
        }
        case 'failed':
          throw server.failure(info, r)
        case 'unknown':
          throw new Error(`${server.name} 返回了无法识别的视频任务状态，请检查服务版本`)
        case 'running': {
          const value = info.progress
          job.progress({
            phase: info.status === 'queued' ? '排队中' : '生成中',
            ...(typeof value === 'number' && value >= 0 && value <= 100 ? { fraction: value / 100 } : {}),
          })
          if (info !== initial) await wait(1000, undefined, { signal })
          info = undefined
        }
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error
    // Only Unwatched asks us to leave the job running. DELETE would also remove a completed artifact.
    if (signal.reason?.name !== 'Unwatched' && (!info || status(info) === 'running')) {
      const cancelled = await server.call(path, { method: 'DELETE', signal: AbortSignal.timeout(5000) })
      await cancelled.body?.cancel()
    }
    throw signal.reason
  }
}
