/**
 * Makes pictures with Hugging Face diffusers on the local GPU. The Python environment is the backend's library item,
 * installed when the user asks (env.ts); the models come from the app's model library. The server (python/server.py)
 * starts at the first run and keeps the last model loaded, so only a change of model loads again.
 */
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Backend, BackendCatalog, Capability, GenerateRequest, JobContext, Made, PluginContext } from '@picreation/plugin-api'
import { PythonEnv } from './env.ts'
import { choicesFrom, type Found } from './models.ts'
import { explain, progressOf, serverParams } from './request.ts'
import { Server, ServerError } from './server.ts'

const PROJECT = fileURLToPath(new URL('../python', import.meta.url))
/** The file a request's picture is written to, in its folder. */
const PICTURE = 'picture.png'
const CAPABILITIES: Capability[] = ['text-to-image', 'image-to-image', 'inpaint']
const SAMPLERS = ['euler', 'euler_a', 'dpmpp_2m', 'dpmpp_2m_sde', 'ddim', 'unipc']
const SCHEDULERS = ['normal', 'karras']

interface Hello {
  torch: string
  diffusers: string
  device: string | null
}

export function activate(context: PluginContext): void {
  const backend = new DiffusersBackend(context)
  context.backends.register(backend)
  context.models.onChange(() => backend.find())
  void backend.library
    .start()
    .then(() => backend.find())
    .catch((error: unknown) => context.log(`the Python environment could not be read: ${String(error)}`, 'error'))
}

class DiffusersBackend implements Backend {
  readonly id = 'diffusers'
  readonly library: PythonEnv
  readonly #context: PluginContext
  readonly #listeners = new Set<() => void>()
  #found: Found = choicesFrom([])
  #server: Promise<Server> | null = null

  constructor(context: PluginContext) {
    this.#context = context
    this.library = new PythonEnv(context.dataDir, PROJECT, {
      components: context.components,
      log: (message, level) => context.log(message, level),
      changed: async () => {
        this.#changed()
        await this.#stop()
      },
    })
  }

  find(): void {
    this.#found = choicesFrom(this.#context.models.list())
    this.#changed()
  }

  #problem(): string | undefined {
    if (!this.library.python()) {
      const item = this.library.state().items[0]
      if (item?.state === 'downloading') return '正在安装 Diffusers 运行环境，进度见「设置 › 引擎」'
      if (item?.state === 'update') return '运行环境需要更新：请在「设置 › 引擎」中更新 Diffusers 运行环境'
      if (item?.state === 'failed') return `运行环境不可用：${item.problem ?? ''}`
      return '未安装运行环境：请在「设置 › 引擎」中安装 Diffusers 运行环境'
    }
    if (!this.#found.models.length) return '未找到可用的模型：请在「设置 › 模型」中导入 SD 1.5 或 SDXL 的模型文件或 diffusers 文件夹'
    return undefined
  }

  catalog(): BackendCatalog {
    const problem = this.#problem()
    return {
      ready: !problem,
      ...(problem ? { problem } : {}),
      note: '使用本机显卡通过 Hugging Face diffusers 生成图片。',
      models: this.#found.models,
      capabilities: CAPABILITIES,
      vaes: [],
      loras: [],
      samplers: SAMPLERS,
      schedulers: SCHEDULERS,
      controls: [],
    }
  }

  onCatalog(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  /** The running server, started now if none is. */
  #ready(): Promise<Server> {
    const python = this.library.python()
    if (!python) return Promise.reject(new Error(this.#problem()))
    if (this.#server) return this.#server
    const starting = this.#start(python)
    this.#server = starting
    const gone = () => {
      if (this.#server === starting) this.#server = null
    }
    starting.then((server) => {
      server.onExit = (error) => {
        gone()
        this.#context.log(error.message, 'warn')
      }
    }, gone)
    return starting
  }

  async #start(python: string): Promise<Server> {
    const log = this.#context.log.bind(this.#context)
    const env = {
      ...process.env,
      // Single checkpoint files need their pipeline's configs, which diffusers fetches once and keeps here.
      HF_HOME: join(this.#context.dataDir, 'hf'),
      HF_HUB_DISABLE_PROGRESS_BARS: '1',
      // Fewer out-of-memory errors from fragmentation when models of different sizes load one after another.
      PYTORCH_CUDA_ALLOC_CONF: 'expandable_segments:True',
    }
    // Isolated (-I), so PYTHONPATH and PYTHONHOME cannot put other packages before the locked ones; UTF-8 (-X utf8), so
    // a description or path in any language crosses the pipes intact whatever the system's code page.
    const server = new Server(python, ['-I', '-B', '-u', '-X', 'utf8', join(PROJECT, 'server.py')], env, log)
    const hello = await server.request<Hello>('hello')
    log(`diffusers ${hello.diffusers}, PyTorch ${hello.torch}, ${hello.device ?? 'no CUDA GPU'}`)
    return server
  }

  async #stop(): Promise<void> {
    const server = this.#server
    this.#server = null
    await (await server?.catch(() => null))?.stop()
  }

  async generate(r: GenerateRequest, { signal, progress }: JobContext): Promise<Made> {
    if (r.kind !== 'image') throw new Error('Diffusers 本地引擎只能生成图片')
    const source = this.#found.sources.get(r.model)
    if (!source) throw new Error('未找到该模型的文件')
    const server = await this.#ready()
    if (signal.aborted) throw signal.reason
    const file = join(r.dir, PICTURE)
    const started = server.request<{ seed: number; width: number; height: number }>('generate', serverParams(r, source, file), (event) =>
      progress(progressOf(event)),
    )
    const cancel = () => void server.request('cancel', { id: started.id }).catch(() => undefined)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const made = await started
      return { outputs: [{ kind: 'image', file, mime: 'image/png', width: made.width, height: made.height }], seed: made.seed }
    } catch (error) {
      if (signal.aborted) throw signal.reason
      throw error instanceof ServerError ? new Error(explain(error.code, error.message)) : error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
}
