/**
 * What the app does for every plugin, so plugins do not each carry their own copy: the model library and the download
 * queue, downloading small files, unpacking archives, and providing runtimes such as Python or the CUDA libraries,
 * which the app looks for on the machine first and downloads only when they are missing, once for all plugins; and what
 * the machine's GPUs are.
 */
import type { CancelSignal } from './backend'
import type { DownloadQueue, ModelLibrary } from './models'

/**
 * Runtimes the app provides. `need` resolves to a path: `uv` and `python` to the program; the CUDA libraries to the
 * folder holding them: `cuda-<major>` cuBLAS (`libcublasLt.so.<major>` / `cublasLt64_<major>.dll`), `cudnn-<major>`
 * cuDNN 9 built for that CUDA major.
 */
export type ComponentId = 'uv' | 'python' | 'cuda-12' | 'cuda-13' | 'cudnn-12' | 'cudnn-13'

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
  }
  readonly gpu: {
    /** The machine's GPUs, [] without one; rejects in words for the user when the driver does not answer. */
    devices(): Promise<GpuDevice[]>
  }
  readonly models: ModelLibrary
  /** Big downloads, which the user sees in the queue and can pause; `net.download` is for small ones the plugin waits on. */
  readonly downloads: DownloadQueue
  readonly net: {
    /**
     * Downloads to `file` at once, outside the queue. Several URLs are mirrors of the same file, used in turn when one fails. The file appears
     * only once it is complete (and checked, with `sha256`); an interrupted download resumes from `<file>.part`.
     */
    download(url: string | string[], file: string, options?: DownloadOptions): Promise<void>
  }
  readonly archive: {
    /** Unpacks a .zip, .tar, .tar.gz or .tgz into `into`; entries that would land outside it are refused. */
    extract(archive: string, into: string): Promise<void>
  }
}
