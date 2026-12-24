/**
 * What ComfyUI says went wrong, as one sentence for the user and the code the app acts on: a workflow it refuses
 * (`validate_prompt` of its execution.py, answered with 400), a node that failed (`handle_execution_error`, kept in the
 * history) and a ComfyUI that does not start. The sentence names the node and the file where ComfyUI does; what is not
 * known here gets no guess, and ComfyUI's own words go along with the error (`said`).
 */
import type { RunError } from '@picreation/plugin-api'

export type Failure = RunError & { said?: string }

export const failure = (message: string, code: string, said?: string): Failure =>
  Object.assign(new Error(message), { code, ...(said === undefined ? {} : { said }) })

/** One reason a node of a workflow is refused for. */
interface Refusal {
  type?: string
  message?: string
  details?: string
  extra_info?: { input_name?: string; received_value?: unknown; class_type?: string | null }
}

/** What an error answer to `/prompt` holds: what is wrong with the workflow, and with each node of it. */
interface Refused {
  error: Refusal
  node_errors: Record<string, { class_type?: string; errors?: Refusal[] }>
}

/** The `execution_error` a failed workflow leaves in the history. */
export interface NodeFailure {
  node_id?: string
  node_type?: string
  exception_type?: string
  exception_message?: string
  /** What the node was given, by input: a prompt too, so it is only looked at, never told on. */
  current_inputs?: Record<string, unknown[]>
}

const WEIGHTS = /[^\\/'"\n]+\.(?:safetensors|sft|ckpt|pth?|bin|gguf)(?![\w.])/i
const baseName = (path: string) => path.replace(/^.*[\\/]/, '')
const isFile = (value: string) => value.endsWith(WEIGHTS.exec(baseName(value))?.[0] ?? '\n')

/** Whether `value` is longer than an option is: words of the person's, such as their prompt, that nothing repeats. */
const wordy = (value: unknown): value is string => typeof value === 'string' && value.length > 40 && !isFile(value)

function parsed(text: string): Partial<Refused> | null {
  try {
    return JSON.parse(text) as Partial<Refused> | null
  } catch {
    return null
  }
}

/** The failure an answer of `status` holds; its `extra_info` is left out of `said`, as it repeats what was sent. */
export function answerFailure(status: number, text: string): Failure {
  const body = parsed(text)
  if (body?.error && typeof body.error === 'object' && body.node_errors) return refusal(body as Refused)
  const said = `HTTP ${status} ${text}`.trim()
  if (status === 401 || status === 403) return failure('ComfyUI 拒绝访问：检查反向代理的登录设置', 'comfy_auth', said)
  if (status === 404) return failure('没有找到 ComfyUI API：检查地址和 ComfyUI 版本', 'comfy_api_missing', said)
  // Only a proxy before it answers with these, when it does not reach the ComfyUI behind it: Cloudflare's own are 520 to 530.
  if ([502, 503, 504].includes(status) || (status >= 520 && status <= 530))
    return failure('无法连接到 ComfyUI：请确认它在运行', 'comfy_unreachable', said)
  return failure('ComfyUI 出错，没有完成请求', 'comfy_request_failed', said)
}

function refusal({ error, node_errors }: Refused): Failure {
  const reasons = Object.entries(node_errors).flatMap(([id, { class_type = '', errors = [] }]) =>
    errors.map((reason) => ({ id, node: class_type, reason })),
  )
  const line = ({ message, details, extra_info: { input_name, received_value } = {} }: Refusal) =>
    [message, wordy(received_value) ? input_name : details].filter(Boolean).join(': ')
  const said = [
    line({ ...error, ...(reasons.length ? { details: '' } : {}) }),
    ...reasons.map((r) => `${r.node} (${r.id}): ${line(r.reason)}`),
  ]
  const first = reasons[0]
  const missing = error.type === 'missing_node_type' && error.extra_info?.class_type
  const message = missing ? `缺少节点：${missing}` : first ? refusedFor(first.node, first.reason) : '「ComfyUI」没有完成这次生成'
  return failure(message, 'comfy_workflow_invalid', said.join('\n'))
}

const SIDES: Record<string, string> = { width: '宽度', height: '高度' }

function refusedFor(
  node: string,
  { type, message = '', extra_info: { input_name: input = '', received_value: value } = {} }: Refusal,
): string {
  if (type === 'value_not_in_list')
    return isFile(String(value))
      ? `未安装：ComfyUI 中没有 ${baseName(String(value))}`
      : `节点「${node}」的「${input}」没有${wordy(value) ? '' : `「${String(value)}」`}这个选项`
  if (type === 'required_input_missing') return `节点「${node}」缺少输入「${input}」`
  const limit = /(smaller than min|bigger than max) of (\S+)$/.exec(message)
  if (limit) {
    const rule = `${limit[1] === 'smaller than min' ? '最小' : '最大'} ${limit[2]}`
    return SIDES[input]
      ? `ComfyUI 不支持${SIDES[input]} ${String(value)}：${rule}`
      : `节点「${node}」的「${input}」${rule}，当前为 ${String(value)}`
  }
  return `ComfyUI 的节点「${node}」不接受工作流给它的输入`
}

/** PyTorch's words for a driver it cannot work with, said by a node or by a ComfyUI that does not start. */
const DRIVER = '显卡驱动版本过低，请更新驱动后重启 ComfyUI'
const oldDriver = (said: string) => said.includes('NVIDIA driver on your system is too old')

/** The weights file a failed node was given, when that is one. */
function givenFile(inputs: NodeFailure['current_inputs']): string | undefined {
  const files = Object.values(inputs ?? {})
    .flat()
    .filter((value): value is string => typeof value === 'string' && isFile(value))
  return files.length === 1 ? baseName(files[0]!) : undefined
}

export function nodeFailure({ node_id, node_type, exception_type = '', exception_message = '', current_inputs }: NodeFailure): Failure {
  const text = Object.values(current_inputs ?? {})
    .flat()
    .filter(wordy)
    .reduce((said, words) => said.replaceAll(words, '…'), exception_message.trim())
  const said = [node_type && `${node_type}${node_id ? ` (${node_id})` : ''}`, exception_type, text].filter(Boolean).join(': ')
  const fail = (message: string, code = 'comfy_execution') => failure(message, code, said)
  if (/(?<!OutOf)MemoryError$/.test(exception_type) || /DefaultCPUAllocator|Unable to allocate .+ for an array/.test(text))
    return fail('运行 ComfyUI 的电脑系统内存不足，请关闭占用内存的程序后重试')
  if (/out of memory|OUT_OF_MEMORY|OutOfMemory/.test(`${exception_type} ${text}`))
    return fail('ComfyUI 显存不足，请减小图片尺寸后重试', 'out_of_memory')
  if (oldDriver(text)) return fail(DRIVER)
  if (text.includes('no kernel image is available')) return fail('ComfyUI 的 PyTorch 版本不支持这张显卡')
  const file = WEIGHTS.exec(text)?.[0] ?? givenFile(current_inputs)
  const named = file ? `「${file}」` : ''
  if (/safetensors file is corrupt|deserializing header|invalid load key|PytorchStreamReader failed/.test(text))
    return fail(`模型文件${named}不完整或已损坏，请重新下载`, 'model')
  if (/^Model in folder .+ not found/.test(text))
    return fail(`未安装：ComfyUI 中没有 ${/filename '(.+?)'/.exec(text)?.[1] ?? '这个模型'}`, 'model')
  if (text.includes('Could not detect model type of')) return fail(`ComfyUI 不支持模型${named}，请更换模型`, 'model')
  const lacks = /your checkpoint does not contain a valid (VAE|clip)/.exec(text)?.[1]
  if (lacks) return fail(`所选模型文件里没有${lacks === 'VAE' ? ' VAE' : '文本编码器'}，请更换模型`, 'model')
  return fail(node_type ? `ComfyUI 的节点「${node_type}」出错，没有完成这次生成` : '「ComfyUI」没有完成这次生成')
}

/**
 * A ComfyUI the system took the memory from, or something else killed, which may have been for memory, as the app says
 * in the first line of `said`, why it ended; undefined for one that ended otherwise. That was the computer's memory, which none of the app's fixes for the GPU's would free.
 */
const killed = (said: string) =>
  /^.*可能是内存不足/.test(said)
    ? failure('ComfyUI 意外退出，可能是内存不足，请关闭占用内存的程序后重试', 'exited', said)
    : /^.*被系统或其他程序结束/.test(said)
      ? failure('ComfyUI 被系统或其他程序结束，内存不足时也会这样，请重试', 'exited', said)
      : undefined

/** `error`, which a run of the plugin's own ComfyUI ended with as that stopped, by `said`, why the app says it did. */
export const stopFailure = (error: Error, said: string): Error => killed(said) ?? Object.assign(error, { said })

/** Why the plugin's own ComfyUI did not start: the app says how it ended, and below that its last lines. */
export function startFailure(error: unknown): unknown {
  const said = error instanceof Error ? error.message : String(error)
  const taken = killed(said)
  if (taken) return taken
  if (!said.includes('\n')) return error
  return failure(oldDriver(said) ? DRIVER : 'ComfyUI 无法启动，请在「引擎与平台」中检查', 'comfy_start', said)
}
