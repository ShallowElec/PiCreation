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
  void backend.start()
}

class SdcppBackend implements Backend {
  readonly id = 'sdcpp'
  readonly library: Engines
  readonly #context: PluginContext
  readonly #listeners = new Set<() => void>()
  #program: Supervised | null = null
  #version: string | undefined
  #problem: string | undefined = '正在启动引擎'
  /** Bumped by every restart, so one that a newer one follows in the queue knows to leave the work to it. */
  #generation = 0
  /** The restarts, one after another: two at once would each start a server and only one would be stopped. */
  #restarts: Promise<void> = Promise.resolve()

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

  /** Reads the installed builds, then starts the one in use; why either fails shows in the catalog. */
  async start(): Promise<void> {
    try {
      await this.library.start()
    } catch (error) {
      this.#failed('引擎库无法读取', error)
      return
    }
    await this.restart()
  }

  /**
   * Stops the sd-server that runs, if any, and starts the one of the engine in use, after the restarts asked before
   * it; when another is asked for meanwhile, the server it started is left for that one to stop.
   */
  restart(): Promise<void> {
    const generation = ++this.#generation
    this.#restarts = this.#restarts.then(() => this.#restart(generation))
    return this.#restarts
  }

  async #restart(generation: number): Promise<void> {
    const stale = () => generation !== this.#generation
    if (stale()) return
    try {
      await this.#program?.dispose()
      this.#program = null
      this.#version = undefined
      const engine = this.library.engine()
      if (!engine) {
        this.#say('未安装引擎：请在「设置 › 引擎」中下载推荐版本')
        return
      }
      this.#say('正在启动引擎')
      const server = supervise(this.#context.process, engine, join(this.#context.dataDir, 'work'))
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
      if (!stale()) this.#failed('引擎无法启动', error)
    }
  }

  #failed(what: string, error: unknown): void {
    const message = `${what}：${error instanceof Error ? error.message : String(error)}`
    this.#context.log(message, 'error')
    this.#say(message)
  }

  generate(): Promise<Made> {
    return Promise.reject(new Error(NOT_YET))
  }
}
