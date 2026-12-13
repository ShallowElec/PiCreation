/** What the first run offers on this machine: a plan to make pictures here, what other tools left here, and the disk. */
import type { FoundFolder } from './models'

/**
 * A plugin's starter plan that fits this machine: its backend's engine and a first model with every part it needs, so
 * that one click makes it ready. The model's size, read from its site, is `starterSize`'s.
 */
export interface StarterPlan {
  /** `<plugin>/<plan id>`. */
  id: string
  vramGb: number
  ramGb?: number
  /** `id` is an SPDX id, or `LicenseRef-…` for a licence SPDX does not list. */
  licence: { id: string; name: string; commercial: boolean }
  /** The site gives the files only to a person signed in there who accepted the model's terms. */
  signIn?: true
  /** The Python environment of the backend that runs the model, `backend` being the backend's id and `name` its name. */
  engine: { plugin: string; backend: string; env: string; name: string; bytes?: number }
  /** The model's page on a model site. */
  model: { name: string; page: string }
  /** The download upstream that owns the page, whose status says where the files come from now. */
  upstream?: string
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
  /** The disk the person's projects folder is on, where pictures go. */
  projectsDisk: { freeBytes: number; totalBytes: number }
  /** The app came with a sample board, which `openSampleBoard` opens. */
  sampleBoard: boolean
}
