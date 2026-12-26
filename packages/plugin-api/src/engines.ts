import type { CancelSignal } from './backend'
import type { Library, LibraryItem } from './library'
import type { DownloadQueue, OfferedFile } from './models'
import type { LogLevel } from './plugin'
import type { ProcessService, RunSpec } from './process'

/** Services in the plugin process, also used to run the same installer in plugin tests. */
export interface EngineHost {
  dataDir: string
  downloads: DownloadQueue
  process?: Pick<ProcessService, 'run'>
  archive?: { extract(archive: string, into: string): Promise<void> }
  log?(message: string, level: LogLevel): void
}

/** A private, extracted build, not yet visible to users of the installed engine. */
export interface EngineInstall {
  stage: string
  signal: CancelSignal & { throwIfAborted(): void }
  /** A short, cancellable check. Only onLine sees the program's output; neither logs nor errors include it. */
  probe(spec: Pick<RunSpec, 'name' | 'command' | 'args' | 'cwd' | 'env' | 'onLine'>): Promise<number | null>
  /** Fetches and extracts the optional runtime into the same stage, only if the native probe needs it. */
  companion(): Promise<void>
}

/** One variant of a native engine or a tool that ships its own models. Only plugin-owned folders belong here. */
export interface EngineBuild {
  item: Omit<LibraryItem, 'state' | 'size'>
  /** Absolute target of this release, and every complete installation of this variant under dataDir. */
  dir: string
  installed: string[]
  /** Archives in extraction order, all into data, with pinned sizes and SHA-256 digests. */
  files: OfferedFile[]
  groupName?: string
  /** A single tarball split across the listed files, rather than independent archives. */
  concatenate?: boolean
  companion?: OfferedFile
  unavailable?: string
  /** Overrides version discovery for builds that keep the same folder across releases. */
  update?: boolean
  /** Native layout, permissions and probes. Return the absolute subfolder to publish for a wrapped archive. */
  prepare?(install: EngineInstall): Promise<string | void>
  /** A probe that must run in the final directory. A refusal undoes publication. */
  test?(dir: string, signal: CancelSignal): Promise<void>
}

export interface EnginePlan {
  /** Absolute, dedicated staging folder. Unpublished work here is discarded on startup. */
  staging: string
  /** Current releases, including older installed builds. Must not perform I/O. */
  builds(): EngineBuild[]
  /** Read the plugin's native installation layout and selection, without changing the running process. */
  scan(): Promise<void>
  /** Also accept a build downloaded with a model, or a legacy queue entry without an install marker. */
  adopt?: 'queued' | 'archives'
  /** Refuse a destructive operation while a program is in use. */
  guard?(build: EngineBuild, action: 'install' | 'remove'): void
  /**
   * Switch the running service and persist its native selection, reverting on failure or cancellation. Called serially,
   * after an install passes its probes or before removal. `build.installed` lists versions from before this operation.
   */
  select?(build: EngineBuild, action: 'install' | 'use' | 'remove', signal: EngineInstall['signal']): Promise<void>
  /** An older version still needed, for example until the new server's first successful start. */
  keep?(dir: string): boolean
}

export interface EngineLibrary extends Library {
  /** Recovers interrupted installations and follows the plugin's download queue until disposed. */
  start(): Promise<void>
  dispose(): void
  use(id: string): Promise<void>
  /** Whether this item is being transferred or changed, or just being changed on disk. */
  busy(id: string): boolean
  changing(id: string): boolean
  /** Remove superseded versions once they are no longer needed for rollback. */
  prune(id: string): Promise<void>
}
