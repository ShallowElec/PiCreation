import { lstat, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { GenerateRequest, JobContext, JsonEvent, Made, PluginContext, RunError, Supervised } from '@picreation/plugin-api'
import type { Setup } from './models.ts'

const phases = new Map([
  ['foreground', '移除背景'],
  ['vision', '提取图片特征'],
  ['structure', '生成空间结构'],
  ['shape_512', '生成形状'],
  ['shape_1024', '细化形状'],
  ['decode', '解码形状'],
  ['texture', '生成纹理'],
  ['texture_decode', '解码纹理'],
  ['uv', '展开 UV'],
  ['bake', '烘焙贴图'],
  ['preview', '渲染预览图'],
])
const incompatible = 'Pi3D 服务协议不兼容，请重新安装支持协议 2 的 pi3d-server'
const malformed = () => Object.assign(new Error(incompatible), { code: 'unsupported_protocol' })
const messages = new Map([
  ['unsupported_protocol', incompatible],
  ['abi_mismatch', incompatible],
  ['cuda', 'Pi3D 无法运行 CUDA，请检查 NVIDIA 显卡、驱动和 CUDA 运行库'],
  ['out_of_memory', 'Pi3D 内存或显存不足，请释放内存和显存，或调整显存上限后重试'],
  ['model', 'Pi3D 无法加载权重，请检查建模文件及其版本'],
  ['io', 'Pi3D 无法读写文件，请检查文件权限和磁盘空间'],
  ['invalid_params', 'Pi3D 不接受当前建模参数，请检查输入图片和模型设置'],
  ['busy', 'Pi3D 正在建模，请稍后重试'],
  ['cancelled', 'Pi3D 建模已取消'],
  ['timeout', 'Pi3D 服务没有响应，请检查显卡驱动后重试'],
  ['exited', 'Pi3D 服务意外退出，请检查建模文件和显卡驱动后重试'],
])

// Paths can occur in every diagnostic, including a spawn error and a failed check. Only expose known codes.
function failure(error: unknown, phase: string): RunError {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown }
  const tag = typeof code === 'string' && messages.has(code) ? code : 'engine_error'
  const said = typeof message === 'string' ? /\bCUBLAS_STATUS_[A-Z_]+\b/.exec(message)?.[0] : undefined
  const text = said ? `Pi3D 在「${phase}」时计算失败，请检查显卡驱动及 CUDA 运行库` : messages.get(tag)
  return Object.assign(new Error(text ?? `Pi3D 在「${phase}」时出错，请检查引擎和建模文件`), { code: tag, ...(said && { said }) })
}

interface Hello {
  server: string
  protocol_version: number
  abi_version: number
  capabilities: Record<string, boolean>
  probe: {
    supported_device_count: number
    devices: { index: number; supported: boolean; name: string; total_bytes: number; free_bytes: number }[]
  }
}

function validate(hello: Hello): void {
  const required = ['check', 'release', 'model_files', 'preview', 'progress_fraction']
  if (
    hello?.server !== 'pi3d-server' ||
    hello.protocol_version !== 2 ||
    hello.abi_version !== 1 ||
    !required.every((name) => hello.capabilities?.[name] === true)
  )
    throw malformed()
  // The kernel arbitrates device zero. A supported card elsewhere is not the card this job can lease.
  const probe = hello.probe
  const card = Array.isArray(probe?.devices) && probe.devices.find((d) => d?.index === 0)
  if (
    !card ||
    card.supported !== true ||
    !Number.isSafeInteger(probe.supported_device_count) ||
    probe.supported_device_count < 1 ||
    typeof card.name !== 'string' ||
    !card.name.trim() ||
    !Number.isSafeInteger(card.total_bytes) ||
    card.total_bytes <= 0 ||
    !Number.isSafeInteger(card.free_bytes) ||
    card.free_bytes < 0 ||
    card.free_bytes > card.total_bytes
  )
    throw new Error(messages.get('cuda'))
}

/** Control requests have no terminal event. A silent or interrupted one invalidates the whole connection. */
async function answer<T>(reply: Promise<T>, signal?: JobContext['signal'], ms = 30_000): Promise<T> {
  const interrupted = Promise.withResolvers<never>()
  const abort = () => interrupted.reject(signal?.reason)
  const timer = setTimeout(() => interrupted.reject({ code: 'timeout' }), ms)
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  try {
    return await Promise.race([reply, interrupted.promise])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

export class Sidecar {
  readonly #host: PluginContext
  readonly #program: Supervised
  #stopping?: Promise<void>
  #loaded?: object
  #busy = false
  #phase = '加载模型'
  onExit?: () => void

  private constructor(host: PluginContext, command: string) {
    this.#host = host
    this.#program = host.process.supervise({
      name: 'pi3d-server',
      command,
      args: ['--parent-pid', String(process.pid)],
      gpu: true,
      log: { skip: true },
      stop: { line: JSON.stringify({ id: 'shutdown', method: 'shutdown' }), graceMs: 2000 },
    })
    this.#program.onExit(() => {
      void this.stop()
      this.onExit?.()
    })
  }

  static async start(host: PluginContext, command: string, signal: JobContext['signal']): Promise<Sidecar> {
    if (signal.aborted) throw signal.reason
    if (!isAbsolute(command)) throw new Error('请为 Pi3D 服务选择可执行文件的绝对路径')
    const server = new Sidecar(host, command)
    const hello = server.#program.ready().then(() =>
      server.#program.jsonLines().request<Hello>('hello', {
        client: 'PiCreation',
        protocol_version: 2,
        devices: true,
      }),
    )
    try {
      const info = await answer(hello, signal, 5000).catch((error: unknown) => {
        throw failure(error, '启动引擎')
      })
      if (signal.aborted || !server.alive) throw new Error(messages.get('exited'))
      validate(info)
      return server
    } catch (error) {
      await server.stop()
      throw signal.aborted ? signal.reason : error
    }
  }

  get alive(): boolean {
    return !this.#stopping && this.#program.state() === 'ready'
  }

  stop(): Promise<void> {
    return (this.#stopping ??= this.#program.dispose())
  }

  async generate(setup: Setup, request: GenerateRequest, job: JobContext, seed: number, vram: string): Promise<Made> {
    const { signal } = job
    if (signal.aborted) throw signal.reason
    if (this.#busy) throw new Error(messages.get('busy'))
    if (!this.alive) throw new Error(messages.get('exited'))
    const spec = request.creation?.studio
    const image = request.media?.[0]
    if (spec?.kind !== 'model3d' || !image || !isAbsolute(image) || !isAbsolute(request.dir))
      throw new Error(messages.get('invalid_params'))
    const output = join(request.dir, 'scene.glb')
    const file = join(request.dir, 'render.png')
    const generate = { image, output, preview_output: file, seed, fill: spec.fill, resolution: spec.resolution, texture: spec.texture }
    const weights = Object.fromEntries(
      setup.weights.map((entry) => {
        const split = entry.indexOf('=')
        return [entry.slice(0, split), entry.slice(split + 1)] as const
      }),
    )
    const budget = vram === 'auto' ? 0 : Number(vram) * 2 ** 20
    const load = { family: setup.family, model: this.#host.models.dir, weights, device: 0, vram_budget_bytes: budget }
    const client = this.#program.jsonLines()
    this.#busy = true
    let made: Made | undefined
    try {
      this.#phase = '加载模型'
      job.progress({ phase: this.#phase })
      // Soft release keeps open weight files. A library replacement can have the same path and size.
      const files = await Promise.all(
        Object.values(weights).map(async (path) => {
          const { dev, ino, ctimeNs } = await stat(path, { bigint: true })
          return { dev, ino, ctimeNs }
        }),
      )
      const key = { load, files }
      if (signal.aborted) throw signal.reason
      const check = await answer(client.request<{ ok: boolean; planned: boolean; error?: unknown }>('check', { load, generate }), signal)
      if (check?.ok !== true || check.planned !== true) throw check?.error ?? malformed()
      if (signal.aborted) throw signal.reason
      if (!isDeepStrictEqual(this.#loaded, key)) {
        const result = await answer(client.request<{ loaded: boolean }>('load', load), signal)
        if (result?.loaded !== true) throw malformed()
        this.#loaded = key
      }
      if (signal.aborted) throw signal.reason
      const done = await this.#render(generate, job)
      if (done['status'] === 'ok') {
        const used = (done['report'] as { seed_used?: number } | undefined)?.seed_used
        if (typeof used !== 'number' || !Number.isInteger(used) || used < 0 || used >= 2 ** 32) throw malformed()
        this.#phase = '读取建模结果'
        const outputs = await Promise.all([lstat(file), lstat(output)])
        if (!outputs.every((s) => s.isFile() && s.size > 0)) throw malformed()
        made = {
          outputs: [{ kind: 'image', file, mime: 'image/png', width: request.width, height: request.height }],
          mesh: output,
          seed: used,
        }
      } else if (done['status'] !== 'cancelled') throw done['error'] ?? malformed()
      // A broken release must not lose a finished model or leave a process holding the GPU.
      try {
        if (made) {
          const result = await answer(client.request<{ cancelled: boolean }>('release', { keep_host_copy: true }))
          if (result?.cancelled !== false) await this.stop()
        } else {
          await answer(client.request('unload'))
          this.#loaded = undefined
        }
      } catch {
        await this.stop()
      }
    } catch (error) {
      await this.stop()
      throw signal.aborted ? signal.reason : failure(error, this.#phase)
    } finally {
      this.#busy = false
    }
    if (signal.aborted) throw signal.reason
    if (!made) throw new Error(messages.get('cancelled'))
    return made
  }

  async #render(params: object, { signal, progress }: JobContext): Promise<JsonEvent> {
    const client = this.#program.jsonLines()
    const sent = client.request<{ accepted: boolean }>('generate', params)
    // The request listener expires at acceptance. Subscribe before awaiting it: done can share the very same read.
    const done = Promise.withResolvers<JsonEvent>()
    const failed = Promise.withResolvers<never>()
    const expired = () => failed.reject({ code: 'timeout' })
    let timer = setTimeout(expired, 10 * 60_000)
    const lost = this.#program.onExit(() => failed.reject({ code: 'exited' }))
    const off = client.onEvent((event) => {
      if (event.id !== sent.id) return
      if (event.event === 'done') return done.resolve(event)
      if (signal.aborted || event.event !== 'progress') return
      const { phase, fraction, step, total_steps: total } = event
      const label = typeof phase === 'string' && phases.get(phase)
      if (!label || typeof fraction !== 'number' || fraction < 0 || fraction > 1) return
      timer.refresh()
      const count = typeof step === 'number' && typeof total === 'number' && step > 0 && step <= total
      this.#phase = count ? `${label} ${step}/${total}` : label
      progress({ phase: this.#phase, fraction })
    })
    let cancelling: Promise<unknown> | undefined
    const cancel = () => {
      clearTimeout(timer)
      timer = setTimeout(expired, 15_000)
      cancelling = client.request('cancel', { id: sent.id }).catch(failed.reject)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const accepted = answer(sent).then((reply) => {
        if (reply?.accepted !== true) throw malformed()
      })
      const [, result] = await Promise.race([Promise.all([accepted, done.promise]), failed.promise])
      // A cancellation can cross a successful done. Drain both messages before the next job gets this engine.
      if (cancelling) await Promise.race([cancelling, failed.promise])
      return result
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      off()
      lost()
    }
  }
}
