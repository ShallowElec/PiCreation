/** What the first run offers on this machine: a plan to make pictures here, what other tools left here, and the disk. */
import type { FoundFolder } from './models'

/**
 * A plugin's starter plan that fits this machine: its backend's engine and a first model with every part it needs, so
 * that one click makes it ready. The model's size is that of the files `startStarter` queues.
 */
export interface StarterPlan {
  /** `<plugin>/<plan id>`. */
  id: string
  vramGb: number
  ramGb?: number
  licence: { name: string; url: string; commercial: boolean }
  /** The site gives the files only to a person signed in there who accepted the model's terms. */
  signIn?: true
  /** The Python environment of the backend that runs the model, `name` being the backend's. */
  engine: { plugin: string; env: string; name: string; bytes?: number }
  /** The model's page on a model site; `bytes` is absent while the site does not tell every file's size. */
  model: { name: string; page: string; bytes?: number }
  /** The download upstream that owns the page, whose status says where the files come from now. */
  upstream?: string
  /** Why its files could not be read, which keeps it from starting. */
  problem?: string
}

/** Another tool's model folder, with how many model files it holds. */
export interface FoundInstall extends FoundFolder {
  count: number
}

export interface FirstRunInfo {
  /** The NVIDIA GPU with the most memory of its own, which the plans are fitted to; absent without one. */
  gpu?: { name: string; vramBytes: number }
  /** The plans that fit this machine, the one to recommend first; none without a GPU the plans run on. */
  plans: StarterPlan[]
  found: FoundInstall[]
  /** The disk the app's models folder is on, where downloads go. */
  disk: { path: string; freeBytes: number; totalBytes: number }
}
