/**
 * Backends: what a plugin implements to make pictures, videos and sound, on this machine or at a provider. A backend
 * says what it and each of its models can do now (its catalog), can check a request before it runs and estimate its
 * cost, and runs a request into one or more files, reporting progress on the way.
 *
 * A request may run for minutes on someone else's machine. Once a provider has accepted it, the backend hands the app
 * what it needs to find the job again (`JobContext.submitted`); the app keeps that until the job ends, and after a
 * restart asks the backend to `resume` it rather than pay for it twice. The app owns the project, the queue, the files
 * and the secrets; a backend only reads the input files it is given and writes into the folder it is told to.
 */
import type { RecipeField } from './contributions/recipeFields'
import type { CreativeInput, CreativeTools } from './creative'
import type { Library, LibraryItem } from './library'
import type { QualityLevel } from './quality'
import type { StudioData } from './studio'

/** What a run makes. */
export type MediaKind = 'image' | 'video' | 'audio'

/**
 * The tasks the app knows by name. `image-to-image` redraws a picture; `references` and `control` are input pictures a
 * picture can follow; `image-to-video` starts a video from a picture, `last-frame` also ends it on one; `video-extend`
 * continues a video; `text-to-audio` makes sound; `instruct-edit` changes the picture in `GenerateRequest.references`
 * as the prompt says, as models that edit from an instruction take it. The rest work on the files in
 * `GenerateRequest.media`: `remove-background` cuts the subject out of a picture, onto transparency; `segment` makes a
 * mask (white is the object) of the object at `params.points`, each `{ x, y, include }` in the picture's pixels. Each
 * click of an object selection asks `segment` again with all the object's points, and the app keeps nothing between
 * the requests, so a backend whose model encodes the picture first (as SAM does) keeps that per input file itself. With
 * no points it does only that and answers with an empty mask: the app asks so before the first click, of a backend of the
 * person's own machine that names no price, and a backend may refuse; `erase` takes a second file, a mask of the
 * picture's size, white on what goes and black on the rest, and answers with the picture at the same size, what goes made
 * up from what is round it: the app puts back only that, so the rest need not come back exact; `depth` answers with a
 * picture of the same size in grays, each pixel the lighter the nearer it is, as a depth `control` takes it;
 * `video-interpolate` adds frames between a video's frames; `video-upscale` enlarges a video; `video-to-audio` gives a
 * video sound that fits it; `text-to-speech` speaks the prompt. `isolate-speech` and `restore-audio` return the dialogue
 * and the restored soundtrack respectively; `video-caption` returns a copy with captions. `camera-angle` shows what is in a picture from where
 * `params` says the camera stands: `azimuth`, degrees round it from its front by way of its right side (90),
 * `elevation`, degrees above its eye level (−30 to 60), and `distance`, 1 for a medium shot, 0.6 for a close-up and 1.8
 * for a wide one; the pictures in `references` show what that picture hides. It makes a picture of the proportions
 * asked for, at the size the model draws.
 */
export type KnownCapability =
  | 'text-to-image'
  | 'image-to-image'
  | 'inpaint'
  | 'outpaint'
  | 'upscale'
  | 'references'
  | 'control'
  | 'text-to-video'
  | 'image-to-video'
  | 'last-frame'
  | 'video-extend'
  | 'text-to-audio'
  | 'remove-background'
  | 'segment'
  | 'erase'
  | 'depth'
  | 'instruct-edit'
  | 'camera-angle'
  | 'video-interpolate'
  | 'video-upscale'
  | 'video-to-audio'
  | 'text-to-speech'
  | 'isolate-speech'
  | 'restore-audio'
  | 'video-caption'

/**
 * What a backend or a model can be asked to do: a known task, or one a step plugin and a backend plugin agree on by
 * name, such as `colorize`, without a change to the app.
 */
export type Capability = KnownCapability | (string & {})

/** One thing a backend lets the user choose: the id it wants back, and the words the user reads. */
export interface Choice {
  id: string
  name: string
  /** A short remark, such as a file's precision or size; for a model that lists `lacking`, see there. */
  note?: string
  /**
   * The absolute path of the file or folder it is, when it is one on this machine, so the app can match it to its model
   * library and tell its hash and family without the plugin reading the file.
   */
  file?: string
  /**
   * Its file's name, for a backend that knows the file only by name, such as a server whose folders may be on another
   * machine: the app takes it to be the model library's one file of that name, if exactly one has it.
   */
  fileName?: string
  /**
   * The SHA-256 of its file or folder in lowercase hex (a folder's as the model library works it out), when known: the
   * app takes it to be the model library's entry of that hash before it looks at `file` or `fileName`, so the same
   * model on another machine is the same entry.
   */
  sha256?: string
  /**
   * For a platform's model, which has no file: the model it is whichever platform offers it, written like a family's id
   * (`flux-1-kontext-pro`). The app lists the models of one identity as one model that runs on each of their platforms,
   * as `sha256` makes one file one model.
   */
  identity?: string
  /** The base-model family it is or is made for (sd1, sdxl, flux, moss-image…), when the plugin knows without a file. */
  family?: string
  /**
   * Ids it went by before, which recipes made then may still name it by, such as a workflow's id before it was given
   * one without a path: the app renames them to `id` when a project opens and whenever the catalog changes.
   */
  formerIds?: string[]
}

/** The values a model takes, so the app offers only those. A field left out has no limit beyond the app's own. */
export interface Limits {
  /** The exact sizes it makes, such as 1280×720 and 720×1280 for a video model; their shapes are its aspect ratios. */
  sizes?: { width: number; height: number }[]
  /** Sampling steps. */
  steps?: { min: number; max: number }
  /** The lengths of video or sound it makes, in seconds. */
  durations?: number[]
  /** The frame rates of video it makes. */
  fps?: number[]
  /** The pixels it draws best at (about a megapixel for SDXL and Flux), and the most it can draw in one request. */
  pixels?: {
    native: number
    max: number
    /** A lower ceiling for a redraw that sends a mask, not for an instruction edit blended through a mask locally. */
    inpaint?: number
  }
  /** The longest side it can draw, in pixels. */
  side?: number
  /** Its widths and heights are multiples of this; 16 unless it says. */
  grid?: number
}

/**
 * A field of a model's own on the recipe, such as an input a workflow's author marked: its value is the recipe's
 * `plugins[<plugin id>][<id>]`, as a recipe field's is, and a request gets it the same way (`GenerateRequest.plugins`).
 */
export interface ModelField {
  id: string
  title: string
  /** Text, a number, on or off, or one of some options, as `recipeFields` takes them. */
  field: RecipeField
  /** The heading it is shown under among the model's fields. */
  group?: string
}

/** A recipe setting a model may take: the description, what must not appear, the seed, steps, CFG, size and a video's length. */
export type ModelSetting = 'prompt' | 'negative' | 'seed' | 'steps' | 'cfg' | 'size' | 'duration'

/**
 * How a model that edits from words is shown a part of a picture: `fill` paints it over in `colour`, `outline` draws its
 * edge in it. `words`, in the language the model reads best, say what the colour stands for and what to do there;
 * `{prompt}` in them is what the person wrote.
 */
export interface SelectionWay {
  as: 'fill' | 'outline'
  /** As #rrggbb. */
  colour: string
  words: string
}

/**
 * What a new picture or video with a model starts from. `sampler` and `scheduler` are ids the backend lists, used with the
 * `steps` given beside them and only together; `negative` only with a CFG above 1, as it changes nothing at 1. `pixels`
 * is how many the model draws best: the app starts at that many, in the shape the person chose, and offers its sizes at it.
 */
export interface ModelStart {
  steps?: number
  cfg?: number
  sampler?: string
  scheduler?: string
  negative?: string
  pixels?: number
}

/** A model the user can pick, with the quality tiers it can run at, best first. */
export interface ModelChoice extends Choice {
  /** Declare the same terms as on the offer, also for a model the user imported without downloading it here. */
  licence?: NonNullable<LibraryItem['licence']>
  /** Editors for this model on this particular engine and device. No declaration means no design data is sent. */
  creative?: CreativeTools
  /**
   * Its tier ids, sent in requests as they are. Each must be a quality level (`QUALITY_LEVEL_IDS`), a known alias of one
   * (`low`, `medium`), or mapped to one in `levels`; a catalog with any other is refused, naming it.
   */
  tiers: string[]
  /** The level each of its own tier ids is, such as `{ fast: 'turbo' }`, for ids that are no level of their own. */
  levels?: Record<string, QualityLevel>
  /** What it can do; left out, what the backend's catalog says. */
  capabilities?: Capability[]
  /** Overrides the backend's `plainInputs` for this model, e.g. an upscaler that keeps transparency. */
  plainInputs?: boolean
  /**
   * For a model that takes no mask but edits a picture as words say (`instruct-edit`), how it is shown what to paint anew
   * (`redraw`), what to take out (`erase`) and the margins of a picture made wider (`extend`). With `redraw` it counts as
   * able to `inpaint`, with `erase` to `erase`: the app marks the picture, asks for an `instruct-edit` of it and puts back
   * only what was asked for, so its backend never gets either task. A task its `capabilities` name it is asked for itself.
   */
  selection?: { redraw?: SelectionWay; erase?: SelectionWay; extend?: SelectionWay }
  /** Picture inputs that share one list or a single source, or are required by a marked workflow. */
  imageInputs?: {
    mode?: 'references' | 'source'
    maxImages?: number
    /** The most reference pictures it takes, for a model that takes a source picture and a control picture besides them. */
    maxReferences?: number
    strength?: boolean
    /** Exact number of images required by marked reference slots. */
    references?: number
    required?: ('init' | 'first' | 'last')[]
  }
  limits?: Limits
  /** About how long one run takes, in seconds: the app shows progress from it when the backend reports none. */
  seconds?: number
  /** What a run usually costs, per tier, when the provider charges a known price. */
  prices?: Price[]
  /** It runs on the processor alone, so a server that charges for the time on its GPU charges nothing for it. */
  processorOnly?: true
  /** More fields of its own; a catalog with a field of a type `recipeFields` does not take is refused, naming it. */
  fields?: ModelField[]
  /**
   * The recipe settings it takes, for a model that runs with only some, such as a workflow, which keeps its own sampler,
   * scheduler, VAE and LoRAs: the app shows controls for these and its `fields`, and none for a sampler, scheduler, shift,
   * VAE or LoRA. Left out, it takes all its backend offers.
   */
  takes?: ModelSetting[]
  /**
   * What a new picture or video starts from with this very model or workflow, never an engine's general defaults, except
   * for a file whose family is not known: a model file must start alike on every engine. The card in the model library comes before these, the model's family
   * (`modelFamilies`) after. Never overrides an explicit or saved value.
   */
  samplingDefaults?: ModelStart
  /**
   * The languages it reads prompts in, as ISO 639-1 codes such as `en`, before those of its family. Only what its
   * publisher states or a comparison showed; left out where that is not known, and the app then says nothing of it.
   */
  promptLanguages?: string[]
  /** What such a model runs with that no setting changes, by the names its files and options have: shown, not set. */
  fixed?: { model?: string; sampler?: string; scheduler?: string }
  /**
   * The engine's own editor opens it (`Backend.edit`), as ComfyUI's does a workflow in the editor's format and not a
   * checkpoint, whose workflow is built in. Left out, the app does not offer to open it there.
   */
  opensInEngine?: true
  /**
   * What it still needs before it can run, each a short phrase for the user such as 节点包 ComfyUI-KJNodes or 模型文件
   * umt5_xxl_fp8.safetensors. Absent or empty, nothing. The app counts each as a need on the cards that use the model,
   * points to the 引擎与平台 for it, or to the 模型库 for a model that is a `file`, and runs nothing until it is gone. While it is not empty, `note` is no remark: the
   * app shows it as what is missing and where to get it, on each of those needs and as the whole reason a run is
   * refused, so a model that lists `lacking` words `note` that way, or leaves it out for the app's own words.
   */
  lacking?: string[]
  /**
   * Why this backend cannot run it here, whatever is downloaded, in one clause for the user such as 该模型需要 8 GB 显存 or
   * a variant its engine does not know: the app shows it as 不支持 on the model and on the cards that use it, and refuses a
   * run with it. Its `capabilities` are then none, so nothing picks it by itself, and another backend that offers it
   * without this comes first.
   */
  unfit?: string
}

/**
 * What a run of a model costs at a tier: per run, per second of video, or per megapixel (1024 × 1024 pixels); or what
 * an hour of a machine rented by the time costs.
 */
export interface Price extends Cost {
  tier: string
  per: 'run' | 'second' | 'megapixel' | 'hour'
  /** Extra charge per input picture in the same currency, zero when omitted. */
  inputPrice?: number | undefined
}

/** A control adapter, with the kinds of control image it understands (e.g. depth, color). */
export interface ControlChoice extends Choice {
  kinds: string[]
  /** The control image must already be at the target resolution. */
  matchSize?: true
  /** A schedule other than the whole run is not supported. */
  fullRange?: true
}

/** What a backend can offer right now. It changes as the backend starts, finds files, or loses its engine. */
export interface BackendCatalog {
  /** Whether it can run now; when not, `problem` says why in words for the user, and what to do. */
  ready: boolean
  problem?: string
  /** It runs but finds no model, and that alone keeps it from being ready: `problem` says where to get one. */
  noModels?: true
  /**
   * What it is busy with that the user should know about, e.g. 正在识别模型文件 3/12. A phase that passes by itself, such
   * as starting its engine, goes here rather than in `problem`: while it is not ready and tells no problem, the app shows
   * it as starting, not failed.
   */
  busy?: string
  /** One sentence on what this backend is, for the models panel. */
  note?: string
  /** The engine runs on this computer. Omit for an external service, even one that does not bill for runs. */
  local?: true
  /** A local runtime setting such as an offload mode that makes measurements incomparable when changed. */
  profile?: string
  /** It runs at a provider over the network: runs cost money and need the plugin's credentials. */
  cloud?: boolean
  /** The provider's own page of what the user's account asked it for, for a job the app cannot learn the end of. */
  jobsUrl?: string
  models: ModelChoice[]
  /** What its models can do, unless a model says otherwise. */
  capabilities: Capability[]
  /** VAEs that can replace a model's own. An empty list means only the model's own. */
  vaes: Choice[]
  loras: Choice[]
  samplers: string[]
  schedulers: string[]
  /** The control adapters `control` can use. */
  controls: ControlChoice[]
  /**
   * Its engine reads neither what is see-through in a picture nor the way a photo's EXIF turns it, so the app hands it
   * every picture upright and laid on white, but for a mask, which is so already.
   */
  plainInputs?: true
  /**
   * The program that runs the models, such as ComfyUI v0.45.0, when the backend knows its version, and the address of
   * its own page, when it has one a browser opens.
   */
  engine?: { name: string; version: string; page?: string }
}

/** One run to make. Paths are absolute; input files are only read, and pictures among them stand upright. */
export interface GenerateRequest {
  /** Only set on a plan check whose input paths stand in for files the engine does not have yet. */
  planning?: true
  /** Visible, supported design values, already filtered by the same plan that was shown for approval. */
  creation?: CreativeInput
  /** What to make. */
  kind: MediaKind
  /**
   * The capability asked for. Left out, it follows from what the request holds: a mask asks for `inpaint`, an `init`
   * for `image-to-image`, and so on.
   */
  task?: Capability
  /** The files a task works on, such as the picture to cut out or the video to interpolate. */
  media?: string[]
  /** Number of pictures in `media` for a check. The actual run counts the files instead. */
  inputPictures?: number
  /** Local binary glTF inputs in scene-object order, separate from their ordinary previews in `media`. */
  meshes?: string[]
  /** Automatic corrections in normalized Y-up space, before manual placement. Null keeps the authored orientation. */
  meshPlacements?: ({ position: [number, number, number]; rotation: [number, number, number] } | null)[]
  /** What a task takes beyond the fields here, such as `segment`'s points or how many frames to add between two. */
  params?: Record<string, JobState>
  /**
   * The values of the fields plugins add to the recipe (`recipeFields`), by plugin id and then field id; a backend reads
   * those of the plugins it knows. Left out when the recipe has none.
   */
  plugins?: Record<string, Record<string, JobState>>
  prompt: string
  negative: string
  /** Ids from the catalog. `vae` is '' for the model's own. */
  model: string
  tier: string
  vae: string
  loras: { id: string; strength: number }[]
  sampler: string
  scheduler: string
  steps: number
  cfg: number
  shift: number
  /** `null` asks the backend to pick one; the one used comes back with what it made. */
  seed: number | null
  width: number
  height: number
  /** For video and sound: how long, in seconds. */
  duration?: number
  /** For video: frames per second. */
  fps?: number
  /** A picture to redraw, and how far the new one may move from it, 0–1. */
  init?: { path: string; strength: number }
  /** Inpainting, with `init`: a grayscale PNG the init's size. White is drawn again, black kept. */
  mask?: string
  references?: string[]
  /** A control image for one of the catalog's control adapters, active for the share `start`–`end` of the steps. */
  control?: { adapter: string; kind: string; path: string; strength: number; start: number; end: number }
  /** For video: the picture it starts on, and the one it ends on. */
  firstFrame?: string
  lastFrame?: string
  /** An empty folder of this request's own: the backend writes what it makes here, and the app takes it from there. */
  dir: string
  /**
   * A file the backend may rewrite while it samples, with a coarse look at the picture so far as a PNG or a JPEG; it
   * says so each time with `Progress.preview`. A backend that cannot preview leaves it alone.
   */
  preview?: string
}

/** One file a run made, inside the request's `dir`, with what the app needs to show it. */
export type Output =
  | { kind: 'image'; file: string; mime: string; width: number; height: number }
  | {
      kind: 'video'
      file: string
      mime: string
      width: number
      height: number
      /** Seconds. */
      duration: number
      fps: number
      /** A PNG or JPEG the app shows the video by when it is not playing, usually its first frame. */
      poster?: string
    }
  | { kind: 'audio'; file: string; mime: string; duration: number }

/** An amount of money, or of a provider's own unit. */
export interface Cost {
  amount: number
  /** An ISO 4217 code such as USD or CNY, or the provider's own unit, such as credits. */
  currency: string
}

/** What a run made. */
export interface Made {
  /** At least one. */
  outputs: Output[]
  /** Normalized center samples accompanying the effect and mask of a tracked clip. */
  trajectory?: { x: number; y: number; t: number }[]
  /** Structured evidence for the requested local editing operation, attached to its first output. */
  studioData?: StudioData
  /** Self-contained GLB file in the job folder, accompanying a single 3D studio render. */
  mesh?: string
  /** The seed used, when the backend has one. */
  seed?: number
  /** What the run cost. Left out by `resume` when the provider does not say it: the app goes by what the job was sent at. */
  cost?: Cost
  /**
   * How long it held the GPU, in seconds, waiting for it not counted, when the app measured it: a run on a remote
   * machine, which is billed by the time.
   */
  gpuSeconds?: number
  /**
   * What the result did not follow of the request, for a run that worked all the same: one sentence for the user, such as
   * 「ControlNet 没有生效：它可能不适用于这个模型」. It shows with the result, not as a failure, and only its first 200
   * characters are kept.
   */
  note?: string
}

export interface Progress {
  /** The share done, 0–1. Left out when the backend cannot tell; the app then estimates it from the model's `seconds`. */
  fraction?: number
  /**
   * What it is doing, in words for the user, e.g. 生成中. The run of an edit step shows the step's name instead, but for
   * 排队中, 启动引擎, 加载模型 and 连接中断，正在重连, which say why nothing moves.
   */
  phase?: string
  etaSeconds?: number
  /** The request's `preview` file was just rewritten. The app reads it at once, since the next preview replaces it. */
  preview?: boolean
}

/** Whether a request would run, checked without running it. */
export interface CheckResult {
  ok: boolean
  /** Why not, in words for the user. */
  reason?: string
  /** About how long it would take. */
  seconds?: number
  /** About what it would cost. */
  cost?: Cost
}

/**
 * A request in the backend's own terms, for the user to read and copy: the workflow graph ComfyUI would queue
 * (`comfy-api`, its API format), or the body a provider would be sent (`json`). Paths in it are reduced to file names
 * before the user sees it.
 */
export interface RequestDescription {
  /** What `body` is, in words for the user, e.g. ComfyUI 工作流（API 格式）. */
  title: string
  format: 'comfy-api' | 'json'
  body: unknown
}

/** How a request is called off: the platform's AbortSignal, named here so plugin-api needs no DOM or Node types. */
export interface CancelSignal {
  readonly aborted: boolean
  readonly reason: unknown
  addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void
  removeEventListener(type: 'abort', listener: () => void): void
}

/** The values the plugin's manifest asks for under `credentials`, as the user saved them; one not saved is absent. */
export type Credentials = Readonly<Record<string, string>>

/** JSON, which is all the app keeps of a job. */
export type JobState = string | number | boolean | null | JobState[] | { [key: string]: JobState }

/** Where a submitted job stands: `failed` when it ended without a result, also one refused or cancelled. */
export type JobStatus = 'running' | 'completed' | 'failed' | 'unknown'

/** What a run gets besides its request. */
export interface JobContext {
  /**
   * Aborts when the user cancels the run; the backend then cancels it at the provider too, if it can. A cloud run has
   * 15 s for that, and may still resolve with what the provider had made by then: it was paid for, so the app keeps it.
   * With a `reason` named `Unwatched` the user cancelled nothing: the app stops watching, as when another project opens,
   * and resumes the job later, so the backend lets a request half sent end and leaves the job running.
   */
  readonly signal: CancelSignal
  readonly credentials: Credentials
  /** Report now and then, with or without a `fraction`. */
  progress(progress: Progress): void
  /**
   * Says the job now lives somewhere that outlives the app, such as a provider's queue, with what `resume` needs to
   * find it again (its id, the endpoint). The app keeps the latest state until the job ends. It resolves once the app has
   * written that down: wait for it before anything else is done with a job that costs money, or the app stopping
   * meanwhile knows of no job, and may order another.
   */
  submitted(state: JobState): void | Promise<void>
  /**
   * Called right before each request that may cost money leaves, once its inputs are ready, with what it is expected to
   * cost. The request may be sent only once this resolves, as the app has then written it down; it rejects when the app
   * cannot, or when the run was cancelled.
   */
  sending?(cost?: Cost): Promise<void>
  /**
   * The provider gave its final answer to the request last sent, and it makes nothing: refused, failed, or cancelled
   * there. A lost connection, or a cancel the provider only accepted, is no such answer: the job may still cost money.
   */
  ended?(): void
}

/**
 * A fix a backend offers with a failed run: one of its plugin's own `choice` settings set to one of its options, after
 * which the run goes again. The app shows `label` with the failure and makes the change when the user clicks it; a fix
 * that names any other setting or value is dropped.
 */
export interface PluginFix {
  label: string
  setting: string
  value: string
}

/**
 * What a run may reject with to say more than its message: `code` names what went wrong, and for `out_of_memory` the
 * app adds fixes of its own (freeing what another of its runtimes holds on the GPU, a smaller size, a shorter video)
 * after the backend's `fixes`, and names the other programs that hold much of the GPU's memory. `memory_taken` is a run
 * that did not start because too little was free for any size, so the app offers only to free memory. `expired` is for
 * a job the provider did, and charges for, but whose result it no longer has: the app writes the cost down and waits
 * for it no more. `unfetched` is for such a job whose result cannot be fetched, though the provider does not say that
 * it is gone: the app writes the cost down and keeps the job, to fetch it when asked. `missing` is for a job the
 * provider took and does not know any more, or took without saying what finds it again: the app keeps it, as one that may
 * be charged for. `said` is what the engine
 * or platform itself said, as it came: the message is one sentence for the person, and the app shows this behind 「详情」
 * and writes it to the log, without the computer's paths and the user's keys. At most its last 4,000 characters are
 * kept; leave out what the request held, such as the prompt. Host code has no runtime import of this package, so a
 * backend assigns the fields to an Error:
 * `Object.assign(new Error('显存不足'), { code: 'out_of_memory', fixes, said })`.
 */
export interface RunError extends Error {
  code: string
  fixes?: PluginFix[]
  said?: string
}

export interface Backend {
  /** Unique among backends, and declared in the plugin's manifest. */
  readonly id: string
  /** What it can download and what it was pointed at, when it manages its own engines and models. */
  readonly library?: Library
  catalog(): BackendCatalog
  /** Calls `listener` whenever the catalog changes; returns how to stop. */
  onCatalog(listener: () => void): () => void
  check?(request: GenerateRequest, credentials: Credentials): Promise<CheckResult>
  /** Runs one request into `request.dir`. Rejects when `job.signal` aborts. */
  generate(request: GenerateRequest, job: JobContext): Promise<Made>
  /**
   * Finishes a job `generate` submitted before the app stopped, from the state it handed over. Only local backends
   * may start it afresh when this method is unavailable.
   */
  resume?(request: GenerateRequest, state: JobState, job: JobContext): Promise<Made>
  /** Asks the provider where the job `submitted` handed over as `state` stands, and changes nothing there. */
  query?(state: JobState, credentials: Credentials): Promise<JobStatus>
  /** What is left on the account, when the provider tells; an answer also says the provider takes `credentials`. */
  balance?(credentials: Credentials): Promise<Cost>
  /**
   * Asks a provider that does not tell the balance whether it takes `credentials`, spending nothing. Resolves when it
   * does; rejects with the provider's refusal, in words for the user, or with why it could not be asked.
   */
  checkKey?(credentials: Credentials): Promise<void>
  /**
   * What `generate` would send for `request`, without sending anything or uploading its files; it is shown read-only.
   * A backend whose requests are no more than the request itself leaves it out.
   */
  describe?(request: GenerateRequest): Promise<RequestDescription>
  /**
   * Puts what `request` would run into the engine's own editor, without running it, and resolves to the address of the
   * page that shows it, which the app opens in a browser. The app offers it for the models that say it opens them
   * (`ModelChoice.opensInEngine`).
   */
  edit?(request: GenerateRequest): Promise<{ url: string }>
}
