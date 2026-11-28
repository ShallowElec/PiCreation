/** What the first run offers on this machine: a plan to make pictures here, what other tools left here, and the disk. */
import type { FoundFolder } from './models'

/**
 * An engine and a first model that runs well in `vramGb` of video memory, with every part the model needs, so that
 * one click makes it ready. Sizes are what the download is about, before the files are asked for.
 */
export interface StarterPlan {
  id: string
  vramGb: number
  /** The Python environment of a backend plugin that runs the model. */
  engine: { plugin: string; env: string; name: string; bytes: number }
  /** The model's page on a model site, whose diffusers folder is downloaded whole. */
  model: { name: string; page: string; bytes: number }
}

/** An image tool's server answering on this machine, which the backend for that tool reaches on its default address. */
export interface FoundServer {
  tool: string
  url: string
  /** The backend that talks to it. */
  backend: string
  /** How many models it offers, when it tells. */
  models?: number
}

/** Another tool's model folder, with how many model files it holds. */
export interface FoundInstall extends FoundFolder {
  count: number
}

export interface FirstRunInfo {
  /** The plans that fit this machine's GPU, the one to recommend first; none without a GPU the plans run on. */
  plans: StarterPlan[]
  found: FoundInstall[]
  servers: FoundServer[]
  /** The disk the app's models folder is on, where downloads go. */
  disk: { path: string; freeBytes: number; totalBytes: number }
}
