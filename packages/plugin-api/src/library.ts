/**
 * A backend's library: the engine builds and model files it can fetch, and the files on this machine it was pointed
 * at. The backend keeps it (what is listed, where files go, how they download); the app shows it and passes on what
 * the user asks for. Imported files are only ever referred to where they are, never copied.
 */

export type LibraryKind = 'engine' | 'model' | 'text-encoder' | 'vae' | 'lora' | 'control'

/** One thing in the library: an engine build or a model file (or set of files) the backend knows of. */
export interface LibraryItem {
  /** Unique in this library, and the id the app passes back to act on it. */
  id: string
  kind: LibraryKind
  name: string
  /** A short remark: precision, VRAM it needs, what it is for. */
  note?: string
  /** Bytes, when known: the download for what is available, the files on disk for what is installed. */
  size?: number
  /**
   * `available` can be downloaded, `downloading` is under way (see `progress`), `installed` was downloaded by the
   * backend, `update` is installed with a newer version listed, `failed` stopped (see `problem`).
   */
  state: 'available' | 'downloading' | 'installed' | 'update' | 'failed'
  progress?: { fraction: number; bytesPerSecond?: number; etaSeconds?: number }
  problem?: string
  /** For an engine: the one in use. */
  active?: boolean
  /** What the backend suggests for this machine, e.g. the engine build that fits its GPU. */
  recommended?: boolean
}

/** A file or folder the user pointed the backend at, used where it is. */
export interface ImportedPath {
  path: string
  /** The tool the folder belongs to when it is another tool's models folder, e.g. ComfyUI. */
  tool?: string
  /** How many usable files it holds; absent while being looked through. */
  count?: number
  /** Why it cannot be used now, e.g. the folder is gone. */
  problem?: string
}

/** Another tool's models folder found on this machine and not imported yet. */
export interface FoundFolder {
  path: string
  tool: string
}

export interface LibraryState {
  items: LibraryItem[]
  imports: ImportedPath[]
  found: FoundFolder[]
  /** When the list of what can be downloaded was last refreshed, as an ISO time. */
  refreshed?: string
  /** Why the last refresh failed; the list shown is then the last one kept. */
  problem?: string
}

export interface Library {
  state(): LibraryState
  /** Calls `listener` whenever the state changes, including download progress; returns how to stop. */
  onChange(listener: () => void): () => void
  /** Starts (or resumes) a download; it runs in the background and reports through the state. */
  download(id: string): void
  cancel(id: string): void
  /** Deletes what the backend downloaded. Imported files are never deleted; `forget` drops them instead. */
  remove(id: string): Promise<void>
  /** For an engine: makes it the one in use. */
  use?(id: string): Promise<void>
  /** Files or folders to use in place. Folders are looked through for everything usable, now and on every start. */
  import(paths: string[]): Promise<void>
  forget(path: string): Promise<void>
  /** Fetches the list of what can be downloaded again. */
  refresh(): Promise<void>
}
