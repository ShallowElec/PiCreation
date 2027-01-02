/**
 * A backend's library: the engine builds and model files it offers to fetch. The backend keeps the list and says how
 * each item stands; the app shows it and passes on what the user asks for. The files themselves download through the
 * app's queue, and models land in the app's model library, which also holds what the user imported.
 */
import type { Capability } from './backend'

/** `node`: a pack of code the engine loads, such as a ComfyUI custom node pack. */
export type LibraryKind = 'engine' | 'model' | 'text-encoder' | 'vae' | 'lora' | 'control' | 'node'

/** One thing in the library: an engine build, a model file (or set of files) or a node pack the backend knows of. */
export interface LibraryItem {
  /** Unique in this library, and the id the app passes back to act on it. */
  id: string
  kind: LibraryKind
  name: string
  /** A short remark, a few words such as a precision or what it runs on, shown as a chip. */
  note?: string
  /** What `note` is too short to say, in a sentence, shown as its tip. */
  tip?: string
  /** Bytes, when known: the download for what is available, the files on disk for what is installed. */
  size?: number
  /**
   * `available` can be downloaded, `downloading` is under way (see `progress`), `installed` was downloaded by the
   * backend, `update` is installed with a newer version listed, `failed` stopped (see `problem`).
   */
  state: 'available' | 'downloading' | 'installed' | 'update' | 'failed'
  progress?: { fraction: number; bytesPerSecond?: number; etaSeconds?: number }
  /** While `downloading`: the person paused it, and `download` goes on with it. */
  paused?: boolean
  /** Why a download or update failed (retry with `download`), or an installed build failed to start (retry with `use`). */
  problem?: string
  /** What the system or a source said of it, in its own words, shown behind 详情. */
  detail?: string
  /** For an engine: the one in use. */
  active?: boolean
  /** What the backend suggests for this machine, e.g. the engine build that fits its GPU. */
  recommended?: boolean
  /**
   * Non-commercial use or explicit terms require the person's confirmation before download and use. Give the
   * restrictions in Chinese (one line, up to 800 characters) and the HTTPS address of the upstream licence.
   */
  licence?: { name: string; commercial: boolean; terms?: string; url?: string }
  /** A model offer that also installs one of this plugin's declared Python environments, after confirmation. */
  setup?: { python: string }
  /** The model family id, so the app can check prompt languages before the model is installed. */
  family?: string
  /** The main model's repository (owner/name), not that of its VAE, encoder or other dependencies. */
  repo?: string
  /** For a model: what it can do once it is there, so the app can offer it where the person needs one that does. */
  capabilities?: Capability[]
}

export interface LibraryState {
  items: LibraryItem[]
  /** When the list of what can be downloaded was last refreshed, as an ISO time. */
  refreshed?: string
  /** Why the last refresh failed; the list shown is then the last one kept. */
  problem?: string
  /**
   * Why no engine build listed runs on this machine, in a few words such as 需要 NVIDIA 显卡; the app then offers no
   * install, and still lists the builds.
   */
  unsupported?: string
}

export interface Library {
  state(): LibraryState
  /** Calls `listener` whenever the state changes, including download progress; returns how to stop. */
  onChange(listener: () => void): () => void
  /** Starts (or resumes) a download; it runs in the background and reports through the state. */
  download(id: string): void
  cancel(id: string): void
  /** Deletes what the backend installed. */
  remove(id: string): Promise<void>
  /** For an engine: makes it the one in use. */
  use?(id: string): Promise<void>
  /** Fetches the list of what can be downloaded again. */
  refresh(): Promise<void>
}
