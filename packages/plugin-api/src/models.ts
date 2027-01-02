/**
 * The app's model library and download queue, one of each for every plugin. The library lists the model files and
 * folders on this machine that the app downloaded or the user pointed it at; a file is listed once, whichever folder or
 * plugin it came from, and used where it is, never copied. The queue downloads everything big, in order of priority, a
 * few at a time, through the user's proxy and within their bandwidth limit, and carries on after the app restarts.
 */
import type { Library, LibraryItem } from './library'

/**
 * What a model file is for. `model` is an image model, a whole checkpoint or a diffusion model on its own; `video` is
 * a video model; `control` a ControlNet or other control adapter; `lora` takes in LyCORIS and the like.
 */
export type ModelKind = 'model' | 'video' | 'text-encoder' | 'vae' | 'lora' | 'control' | 'embedding' | 'upscaler' | 'other'

/** How it is stored. A `folder` is one model of several files, such as a diffusers folder. */
export type ModelFormat = 'safetensors' | 'gguf' | 'ckpt' | 'folder'

/** What the user or a plugin wrote down about a model. */
export interface ModelCard {
  name: string
  /** The http(s) address of a picture it made. */
  cover?: string
  /** Words a prompt needs for a LoRA or embedding to show. */
  triggerWords?: string[]
  /** Settings it works best with, e.g. `{ steps: 28, cfg: 3.5 }`. */
  settings?: Record<string, string | number>
  licence?: string
  notes?: string
}

/** Where a model came from. */
export interface ModelSource {
  /** The address it was downloaded from: the canonical one, which names the file whichever copy served it. */
  url?: string
  /** The address that delivered the file, when it was not `url`: another copy, or a mirror of one. */
  servedFrom?: string
  /** The name of the mirror that delivered it, e.g. hf-mirror. */
  mirror?: string
  /** The site it was found on, e.g. Hugging Face, and its page there. */
  site?: string
  page?: string
  /** The id of the site's rule, what finds the model on the site again (e.g. its repo and revision), and its version there. */
  siteId?: string
  ref?: Record<string, string>
  version?: string
  /** The tool whose folder it is in, e.g. ComfyUI. */
  tool?: string
}

/** Where on a site a model was found. */
type SiteSource = Pick<ModelSource, 'site' | 'page' | 'siteId' | 'ref' | 'version'>

export interface ModelEntry {
  /** `sha256:<hex>` of its bytes once worked out, `path:<path>` until then and for folders. */
  id: string
  sha256?: string
  /** Where it is used from. */
  path: string
  /** Other places holding the same bytes, which are not listed on their own. */
  copies: string[]
  kind: ModelKind
  /** The family it is or is made for: sd1, sd2, sdxl, sd3, flux, moss-image, wan, hunyuan-video, ltx…; absent when unknown. */
  architecture?: string
  format: ModelFormat
  /** Bytes; a folder's files together. */
  size: number
  /** When it last changed, in ms since the epoch. */
  modified: number
  /** The app downloaded it, so removing it deletes it. Anything else is only ever forgotten. */
  downloaded: boolean
  source: ModelSource
  card: ModelCard
}

/** What a GGUF or safetensors file says of itself at its start. */
export interface ModelHeader {
  /** Its words on itself by key, such as a GGUF file's `general.architecture`. */
  metadata: Record<string, string>
  /** Each tensor's shape, outermost first as PyTorch has it; none where the header goes on in a way the app cannot read. */
  tensors: Map<string, number[]>
  /** False when the file is shorter than its tensors take, as a copy or a download cut short leaves it. */
  whole: boolean
}

/**
 * Teaches the library a kind of file or folder. Plugins' rules are tried before the app's own, the first that matches
 * wins. A rule gives `tensors`, `folder` or both.
 */
export interface ClassifierRule {
  kind: ModelKind
  architecture?: string
  /** A safetensors file matches when, for each of these, one of its tensor names contains it. */
  tensors?: string[]
  /** A folder matches when it holds all of these; it is then one model, and the files in it are not listed. */
  folder?: string[]
}

export interface ModelQuery {
  kind?: ModelKind | ModelKind[]
  architecture?: string | string[]
}

export interface ModelLibrary {
  /** Where downloads into the library go: the files of the app's own models. */
  readonly dir: string
  /** The models on this machine; a file that is not whole, as a copy cut short leaves it, is not among them. */
  list(): ModelEntry[]
  /**
   * What people call the family `id` of `ModelEntry.architecture`, as the plugins turned on name it (`modelFamilies`);
   * undefined when none does. `onChange` tells of a change of these too.
   */
  familyName?(id: string): string | undefined
  /**
   * The header of the model file at `path`, for telling more of a file than the library does, such as which variant of
   * its family it is; null for one that is not of `format` or ends within its header, and rejects for a file that
   * cannot be read.
   */
  header(path: string, format: ModelFormat): Promise<ModelHeader | null>
  /** The models of a kind, of an architecture, or both. */
  find(query: ModelQuery): ModelEntry[]
  /** Calls `listener` after the list changed; returns how to stop. */
  onChange(listener: () => void): () => void
  /**
   * Lists a file or folder where it is, or, for one already listed, says what it is and adds to its card. What a
   * plugin says wins over what the library worked out.
   */
  register(entry: { path: string; kind?: ModelKind; architecture?: string; card?: Partial<ModelCard> }): Promise<void>
  classify(rule: ClassifierRule): void
  /**
   * The models `list` gives, asked anew at every look, as a library whose every item downloads all of its files as
   * one. A file already there is neither counted nor fetched, and one cancel calls off the rest and deletes what it
   * fetched. `state` says how each stands, after a restart too; `remove` is refused, as a downloaded model is the
   * app's model library's to delete.
   */
  offers(list: () => ModelOffer[]): Library
}

/** A file of an offered model, as `enqueue` takes it, with the size and SHA-256 it is checked against. */
export interface OfferedFile extends Pick<DownloadRequest, 'urls' | 'file' | 'into' | 'name' | 'model'> {
  size: number
  sha256: string
  /**
   * Whether the plugin has what this file is for already, such as in a text encoder the user imported. The file itself
   * counts as there once the library lists its path or its SHA-256. For a model with `setup`, a supplied `has`
   * decides on its own, so a stale entry cannot stand in for a required file.
   */
  has?(): boolean
}

/** A model a plugin offers to download, with the files it needs beside its own, such as its VAE. */
export interface ModelOffer extends Pick<
  LibraryItem,
  'id' | 'name' | 'note' | 'tip' | 'licence' | 'setup' | 'recommended' | 'family' | 'repo'
> {
  files: OfferedFile[]
}

/** `paused` and `queued` downloads keep what they have and carry on; `failed` ones say why in `problem`. */
export type DownloadState = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled'

export interface DownloadRequest {
  /** Canonical addresses of the same file, tried in turn when one fails; the app adds the mirrors it knows. */
  urls: string[]
  /** Where it goes, as a relative path: in the library's folder (`models.dir`) for `models`, else the plugin's data folder. */
  file: string
  into: 'models' | 'data'
  /** What the queue shows: the file's own name, or its part's in a `group`. */
  name: string
  /**
   * The download this file is one part of, such as a model and the VAE and text encoder it needs: the files a plugin
   * queues with one `id` are one download, shown as `name`, and paused, resumed and cancelled together. The `id` is the
   * plugin's own, so two downloads that share a name stay two.
   */
  group?: { id: string; name: string }
  /** Bytes; asked of the server when not given. */
  size?: number
  /** The file's SHA-256 in hex; a file that does not match is deleted and the download fails. */
  sha256?: string
  /** Higher goes first; 0 when left out. */
  priority?: number
  /**
   * By origin (`https://huggingface.co`), each the origin of one of `urls`: sent only to that origin, never to a mirror,
   * and no more once a redirect leaves it, e.g. Authorization or Cookie. Kept with the queue until the download is
   * done or cancelled (a failed one keeps them to be resumed), never logged or shown.
   */
  headers?: Record<string, Record<string, string>>
  /** For a download `into` the models: what the library should know of it once it is there. */
  model?: { kind?: ModelKind; architecture?: string; card?: Partial<ModelCard> } & SiteSource
}

export interface DownloadInfo {
  id: string
  name: string
  /** The plugin that asked for it. */
  owner: string
  /** The `id` of the `group` it is a part of now: of another one when that asked for the file first. */
  group?: string
  /** Other groups of this plugin that asked for the same file. Each id withdraws only that group's request via `cancel`. */
  shared?: readonly { group: string; id: string }[]
  /** Where it goes, as an absolute path. */
  file: string
  state: DownloadState
  priority: number
  /** Bytes on disk so far. */
  bytes: number
  size?: number
  bytesPerSecond?: number
  etaSeconds?: number
  /** The name of the mirror delivering most of it now; absent while the canonical address does. */
  via?: string
  problem?: string
  /** What the source or the system said of the failure, which `problem` puts into a sentence. */
  detail?: string
}

export interface DownloadQueue {
  /**
   * Queues a download and resolves with its id. A download to a file already queued or under way, or done as a part of a
   * download still under way, is that one, and a cancel of the other download leaves the file to it.
   */
  enqueue(request: DownloadRequest): Promise<string>
  /** Resolves once the download is done; rejects when it failed or was cancelled. */
  finished(id: string): Promise<void>
  /** The plugin's own downloads. */
  list(): DownloadInfo[]
  /** Calls `listener` with each of the plugin's downloads that moved on, a few times a second at most; returns how to stop. */
  onProgress(listener: (download: DownloadInfo) => void): () => void
  /** Cancels the download's group. A `shared` id instead withdraws that group, leaving other requesters' files alone. */
  cancel(id: string): void
}
