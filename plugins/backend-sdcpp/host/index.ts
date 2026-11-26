/**
 * Runs stable-diffusion.cpp's sd-server on this machine: the build that fits its GPU, installed from the plugin's
 * library, is started under the kernel once it is installed and again whenever the build in use changes. Making
 * pictures with it comes next, so the backend does not offer runs yet.
 */
import { join } from 'node:path'
import type { Backend, BackendCatalog, Made, PluginContext, Supervised } from '@picreation/plugin-api'
import { Engines, supervise } from './engine.ts'

const NOT_YET = '尚未支持生成'

export function activate(context: PluginContext): void {
  const backend = new SdcppBackend(context)
  context.backends.register(backend)
  void backend.library
    .start()
    .then(() => backend.restart())
    .catch((error: unknown) => context.log(`the engine library did not start: ${String(error)}`, 'error'))
}

class SdcppBackend implements Backend {
  readonly id = 'sdcpp'
  readonly library: Engines
  readonly #context: PluginContext
  readonly #listeners = new Set<() => void>()
  #program: Supervised | null = null
  #version: string | undefined
  #problem: string | undefined = '正在启动引擎'
  /** Bumped by every restart, so a slower earlier one stops when it notices. */
  #generation = 0

  constructor(context: PluginContext) {
    this.#context = context
    this.library = new Engines(context.dataDir, {
      downloads: context.downloads,
      archive: context.archive,
      devices: () => context.gpu.devices(),
      engineChanged: () => this.restart(),
      log: (message, level) => context.log(message, level),
    })
  }

  catalog(): BackendCatalog {
    return {
      ready: false,
      problem: this.#problem ?? NOT_YET,
      note: '使用 stable-diffusion.cpp 在本机运行 GGUF 等量化模型，支持 NVIDIA、AMD、Intel 显卡和 Apple 芯片。',
      models: [],
      capabilities: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
      ...(this.#version ? { engine: { name: 'stable-diffusion.cpp', version: this.#version } } : {}),
    }
  }

  onCatalog(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #say(problem: string | undefined): void {
    this.#problem = problem
    for (const listener of this.#listeners) listener()
  }

  /** Stops the sd-server that runs, if any, and starts the one of the engine in use. */
  async restart(): Promise<void> {
    const generation = ++this.#generation
    const stale = () => generation !== this.#generation
    await this.#program?.dispose()
    this.#program = null
    this.#version = undefined
    const engine = this.library.engine()
    if (!engine) {
      this.#say('未安装引擎：请在「设置 › 引擎」中下载推荐版本')
      return
    }
    this.#say('正在启动引擎')
    try {
      const server = supervise(this.#context.process, engine.dir, join(this.#context.dataDir, 'work'))
      this.#program = server.program
      await server.ready()
      if (stale()) return
      // Once up, an exit shows until the next restart.
      server.program.onExit((error) => {
        if (this.#program === server.program) this.#say(`引擎已退出：${error.message}`)
      })
      this.#version = engine.tag
      this.#say(undefined)
    } catch (error) {
      if (stale()) return
      const message = `引擎无法启动：${error instanceof Error ? error.message : String(error)}`
      this.#context.log(message, 'error')
      this.#say(message)
    }
  }

  generate(): Promise<Made> {
    return Promise.reject(new Error(NOT_YET))
  }
}
