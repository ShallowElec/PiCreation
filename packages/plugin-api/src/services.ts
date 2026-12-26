/**
 * What the app does for every plugin, so plugins do not each carry their own copy: the model library and the download
 * queue, downloading small files, unpacking archives, and providing runtimes such as Python or the CUDA libraries,
 * which the app looks for on the machine first and downloads only when they are missing, once for all plugins; and what
 * the machine's GPUs are.
 */
import type { CancelSignal } from './backend'
import type { EngineLibrary, EnginePlan } from './engines'
import type { DownloadQueue, ModelLibrary } from './models'

/**
 * A shared runtime, lower case letters, digits and dashes: one the app provides, or one a plugin declares under
 * `components` and provides. `need` resolves to a path. The app's: `uv` and `python` to the program; the CUDA
 * libraries to the folder holding them: `cuda-<major>` cuBLAS (`libcublasLt.so.<major>` / `cublasLt64_<major>.dll`),
 * `cudart-12` the CUDA 12 runtime (`libcudart.so.12` / `cudart64_12.dll`), `cudnn-<major>` cuDNN 9 built for that
 * CUDA major.
 */
export type ComponentId = string

/** Where a runtime is, as a full path to the program or to the folder of a library, and its version when known. */
export interface ComponentFound {
  path: string
  version?: string
}

/**
 * A runtime a plugin provides to every plugin (`components.provide`): where it is found on the machine, where the
 * plugin's own download of it is, and how to download and delete that, which the settings offer. Its name and purpose
 * are the manifest's. The kernel calls each method in the plugin's process.
 */
export interface PluginRuntime {
  /** Found on the machine, not downloaded by the plugin. */
  system(): Promise<ComponentFound | null>
  /** Downloaded by the plugin earlier, e.g. into its data folder. */
  ours(): Promise<ComponentFound | null>
  /** The newest version there is and its download size in bytes, when that can be known. */
  latest?(): Promise<{ version: string; size: number } | null>
  /** Downloads it (again, for an update), through `net`; `progress` shows in settings. */
  install(job: { signal: CancelSignal; progress(bytes: number, total?: number): void }): Promise<void>
  /** Deletes what `install` downloaded; never what `system` found. */
  remove(): Promise<void>
  /** Why it cannot be used on this machine at all, with a page to fix that, or null when it can. */
  unusable?(): Promise<{ reason: string; link?: string } | null>
}

/** A GPU of the machine, as the kernel's one probe of the driver sees it. */
export interface GpuDevice {
  index: number
  uuid?: string
  name: string
  vendor: 'nvidia' | 'apple' | 'other'
  /** NVIDIA only, e.g. `580.95.05`. */
  driver?: string
  /** NVIDIA only, e.g. `8.9`; undefined on a driver too old to say. */
  computeCapability?: string
  totalBytes: number
  /** The most it may have, where the driver does not say how much and `totalBytes` is the least it can be. */
  mostBytes?: number
  /** In use at the time of the call; undefined when the driver does not say. */
  usedBytes?: number
  /** The GPU shares the system's memory (Apple, and NVIDIA GPUs without memory of their own). */
  unified?: boolean
}

export interface DownloadOptions {
  /** The file's SHA-256 in hex; a file that does not match is deleted and the download fails. */
  sha256?: string
  /** Bytes; asked of the server when not given. With it the download resumes where an earlier attempt stopped. */
  size?: number
  signal?: CancelSignal
  /** Bytes on disk so far, and the whole size once known. */
  onProgress?(bytes: number, total?: number): void
}

export interface NetDownloadOptions extends DownloadOptions {
  /**
   * By origin (`https://huggingface.co`), each the origin of one of the URLs: sent only to that origin, never to a
   * mirror, and no more once a redirect leaves it.
   */
  headers?: Record<string, Record<string, string>>
}

export interface FetchInit {
  method?: string
  /** Sent only to the URL's own origin. */
  headers?: Record<string, string>
  body?: string | Uint8Array
  signal?: CancelSignal
  /** Off by default: metadata such as hashes and versions must come from the origin, or a mirror could vouch for itself. */
  mirrors?: boolean
}

export interface FetchAnswer {
  status: number
  headers: Record<string, string>
  body: Uint8Array
  /** The body as UTF-8. */
  text(): string
  json<T = unknown>(): T
}

export interface PluginServices {
  readonly components: {
    /** The runtime's path: found on the machine, downloaded earlier, or downloaded now (progress shows in settings). */
    need(id: ComponentId): Promise<string>
    /**
     * The environment to start a program with that loads these libraries: each needed first, then their folders put
     * where the system's loader looks (LD_LIBRARY_PATH on Linux; PATH, and CUDA_PATH for the first CUDA one, on
     * Windows), on top of the host's own environment.
     */
    env(ids: ComponentId[]): Promise<Record<string, string | undefined>>
    /**
     * Provides component `id`, which the manifest declares under `components`, to every plugin's `need` while this
     * process runs; the app's own ids cannot be provided. Throws for an id the manifest does not declare.
     */
    provide(id: ComponentId, runtime: PluginRuntime): void
  }
  /** The machine's GPUs, and turns on them: local runtimes share one GPU, and each frees its memory when another needs it. */
  readonly gpu: {
    /** The machine's GPUs, [] without one; rejects in words for the user when the driver does not answer. */
    devices(): Promise<GpuDevice[]>
    /**
     * Waits for this plugin's turn on the GPU, in the order plugins asked; a plugin whose turn it is gets another lease
     * at once. When `bytes`, the estimate of what the work needs, is unknown or does not fit in the free memory with
     * 1 GiB to spare, the runtimes that used the GPU before are asked to free theirs first, the least recently used
     * first. Holding the last lease's turn ends with `release`; the memory stays held until the plugin is asked to free
     * it. Rejects with the signal's reason when called off while waiting.
     */
    acquire(options: { bytes?: number; label: string; signal?: CancelSignal }): Promise<{ release(): void }>
    /**
     * Another runtime needs the GPU: unload the models and resolve once the memory is free. A plugin that has not within
     * 30 s, or has no handler, has its programs with `gpu` stopped. Returns how to stop handling.
     */
    onReclaim(handler: (need: { bytes?: number; by: string }) => Promise<void>): () => void
    /** How many bytes of GPU memory the plugin holds now, for where the driver does not say per process (Windows WDDM). */
    holding(bytes: number): void
  }
  /**
   * The Python environments the manifest declares under `pythonEnvs`, by their ids, which the kernel builds from the
   * plugin's lock; the user installs, repairs and rolls them back in settings.
   */
  readonly python: {
    /** The environment's Python; rejects in words for the user while it is not installed, outdated or failed. */
    ready(id: string): Promise<string>
    /** Builds it for the plugin's lock, when it is not built yet; rejects with why it failed. */
    install(id: string): Promise<void>
    /**
     * Builds environment `<base>+<name>` (`name` lower-case letters and digits): `base`'s exact pins with
     * `requirements` added (one requirement each, as a requirements file has them), which may not move any of those
     * pins; `ready` gives its Python once built. `base` itself is never changed. One derived already from the same pins
     * and requirements is not built again; a derived one is dropped once `base` is replaced, so derive again after
     * `ready` refuses it. The two derived last are kept, and `<base>+<k>` for each `k` of `keep`, which a server still
     * runs from. `base`'s pins of the packages `unpin` names are left out, so `requirements` choose their versions.
     * Resolves with the packages added, or with uv's reason when the requirements cannot be resolved with the pins;
     * rejects while `base` is not ready, or with why the build failed.
     */
    derive(
      base: string,
      extra: { name: string; requirements: string[]; keep?: string[]; unpin?: string[] },
    ): Promise<{ added: { name: string; version: string }[] } | { conflict: string }>
    /**
     * Calls `listener` once the Python `ready` gives has changed: installed, removed, repaired or rolled back. A server
     * started with the old one is to be stopped. Returns how to stop listening.
     */
    onChange(id: string, listener: () => void): () => void
  }
  readonly models: ModelLibrary
  /** Big downloads, which the user sees in the queue and can pause; `net.download` is for small ones the plugin waits on. */
  readonly downloads: DownloadQueue
  /** A native engine library backed by this plugin's data folder, download queue and archive extractor. */
  engines(plan: EnginePlan): EngineLibrary
  /**
   * The internet through the kernel, which applies the proxy, the mirrors and the bandwidth limit it applies to its own
   * downloads.
   */
  readonly net: {
    /**
     * Downloads to `file`, a full path in the plugin's data folder or the library's folder, at once, outside the queue.
     * Several URLs are canonical copies of the same file, used in turn when one fails, besides the mirrors the kernel
     * knows. The file appears only once it is complete (and checked, with `sha256`); a download called off or broken
     * resumes from `<file>.part`.
     */
    download(url: string | string[], file: string, options?: NetDownloadOptions): Promise<void>
    /** One HTTP request, to the URL's origin unless `mirrors` is on; an answer whose body passes 32 MiB fails. */
    fetch(url: string, init?: FetchInit): Promise<FetchAnswer>
    /** Variables for a program that reaches these upstreams (`pypi`, `huggingface`…): the proxy, and the chosen mirrors'. */
    env(upstreams: string[]): Promise<Record<string, string>>
    /** The URL to hand a program for the canonical `url`: as the mirror chosen for it serves it, else `url` itself. */
    resolve(url: string, use?: 'file' | 'index'): Promise<string>
  }
  readonly archive: {
    /** Unpacks a .zip, .tar, .tar.gz or .tgz into `into`; entries that would land outside it are refused. */
    extract(archive: string, into: string): Promise<void>
  }
  /**
   * Asks the person at the app whether to go ahead with something the plugin is about to do on the machine, such as
   * installing code, and waits; the app shows the plugin's name with it. Resolves true only on a yes: a question no page
   * could show, that nobody answered within `timeoutMs` (5 minutes when left out), or that was declined is a no. One
   * line each for the title and the message.
   */
  ask(question: { title: string; message?: string; accept: string; decline?: string; timeoutMs?: number }): Promise<boolean>
}
