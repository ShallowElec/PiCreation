import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import type { JobContext, PluginContext } from '@picreation/plugin-api'

const incompatible = 'Pi3D 探测结果不兼容，请选择支持协议 1 的 pi3d 程序'
const cuda = 'Pi3D 无法运行 CUDA，请检查 NVIDIA 显卡、驱动和 CUDA 运行库'
const phases = [
  ['structure', '生成空间结构'],
  ['shape 512', '生成形状'],
  ['shape 1024', '细化形状'],
  ['texture', '生成纹理'],
] as const

function progress(line: string) {
  // Four sampling passes, followed by UV unwrapping and texture baking.
  if (line.startsWith('UV:')) return { phase: '展开 UV', fraction: 4 / 6 }
  if (line.startsWith('baking ')) return { phase: '烘焙贴图', fraction: 5 / 6 }
  const match = /^([a-z]+(?: \d+)?) (\d{1,4})\/(\d{1,4})$/.exec(line)
  if (!match) return
  const stage = phases.findIndex(([name]) => name === match[1])
  const step = Number(match[2])
  const total = Number(match[3])
  if (stage >= 0 && step > 0 && step <= total)
    return { phase: `${phases[stage]![1]} ${step}/${total}`, fraction: (stage + step / total) / 6 }
}

function failure(line: string, phase: string): Error | undefined {
  if (/out[ _]of[ _]memory|bad_alloc|alloc_failed|device budget|needs at least \d+ MiB of device arena|insufficient VRAM/i.test(line))
    return Object.assign(new Error('Pi3D 内存或显存不足，请释放内存和显存，或调整显存上限后重试'), { code: 'out_of_memory' })
  if (/no space left|disk full/i.test(line)) return new Error('Pi3D 无法写入成品，请清理磁盘空间后重试')
  if (/^pi3d: attention (scores|values|softmax|stream|[QK] normalization):/.test(line)) {
    // Only keep the cuBLAS status token: the rest of an engine diagnostic can contain file paths.
    const status = /\bCUBLAS_STATUS_[A-Z_]+\b/.exec(line)?.[0]
    return Object.assign(new Error(`Pi3D 在「${phase}」时注意力计算失败，请检查显卡驱动及 CUDA 运行库`), {
      code: 'engine_error',
      ...(status && { said: status }),
    })
  }
  if (/image dimensions out of range/i.test(line)) return new Error('建模图片的每边须为 32 至 8192 像素，总像素不能超过 4096 × 4096')
  if (/cannot (?:read|map) image|PNG|JPEG/i.test(line)) return new Error('Pi3D 无法读取图片，请换用完整的 PNG 或 JPEG 图片')
  if (/GLB exceeds/i.test(line)) return new Error('三维模型文件过大，请将贴图尺寸调至 1024 后重试')
  if (/cuda|cublas|no kernel image/i.test(line)) return new Error(cuda)
  if (/safetensors|tensor (?:shape|dtype)|missing tensor/i.test(line)) return new Error('Pi3D 无法加载权重，请检查建模文件及其版本')
}

/** Neither the engine's stderr nor a spawn error is safe to pass through: both can include private paths. */
export async function run(
  host: PluginContext,
  command: string,
  args: string[],
  signal: JobContext['signal'],
  job?: JobContext,
): Promise<string> {
  if (signal.aborted) throw signal.reason
  let stdout = ''
  let phase = job ? '加载模型' : '检测显卡'
  let issue: Error | undefined
  let code: number | null
  try {
    const result = await host.process.run({
      name: 'Pi3D',
      command,
      args,
      signal,
      timeoutMs: job ? undefined : 5000,
      log: { skip: true },
      onLine(stream, line) {
        if (stream === 'stdout') {
          if (!job && stdout.length <= 4096) stdout += line.slice(0, 4097) + '\n'
          return
        }
        const text = line.slice(0, 2048)
        if (job && !signal.aborted) {
          const step = progress(text)
          if (step) {
            phase = step.phase
            job.progress(step)
          }
        }
        issue = failure(text, phase) ?? issue
      },
    })
    code = result.code
  } catch {
    if (signal.aborted) throw signal.reason
    throw new Error('Pi3D 无法启动，请检查程序路径、执行权限和运行库')
  }
  if (signal.aborted) throw signal.reason
  if (code !== 0) {
    if (issue) throw issue
    if (!job) throw new Error('Pi3D 探测失败，请检查程序版本、NVIDIA 驱动和 CUDA 运行库')
    throw new Error(`Pi3D 在「${phase}」时${code === null ? '被系统终止' : `退出（代码 ${code}）`}，请检查建模文件和显卡驱动`)
  }
  return stdout
}

export async function probe(host: PluginContext, command: string, signal: JobContext['signal']): Promise<void> {
  try {
    if (!(await stat(command)).isFile()) throw new Error('not a file')
    await access(command, constants.X_OK)
  } catch {
    if (signal.aborted) throw signal.reason
    throw new Error('未找到可执行的 Pi3D 程序，请检查文件路径和执行权限')
  }
  const reply = await run(host, command, ['probe'], signal)
  let data: unknown
  try {
    data = JSON.parse(reply)
  } catch {
    throw new Error(incompatible)
  }
  if (!data || typeof data !== 'object' || reply.length > 4096) throw new Error(incompatible)
  const { protocol, cuda: supported, device, vramMiB, freeMiB } = data as Record<string, unknown>
  if (protocol !== 1) throw new Error(incompatible)
  if (supported === false) throw new Error(cuda)
  if (
    supported !== true ||
    typeof device !== 'string' ||
    !device.trim() ||
    typeof vramMiB !== 'number' ||
    !Number.isSafeInteger(vramMiB) ||
    vramMiB <= 0 ||
    typeof freeMiB !== 'number' ||
    !Number.isSafeInteger(freeMiB) ||
    freeMiB < 0 ||
    freeMiB > vramMiB
  )
    throw new Error(incompatible)
}
