/**
 * A provider definition as a backend: its catalog comes from the definition's models, `check` validates a request
 * against them and estimates its cost, and `generate` writes the calls, polls a job until it ends, and saves what it
 * made into the request's folder. A submitted job is handed to the app (`JobContext.submitted`) with what the
 * definition keeps of it, which is all `resume` needs.
 */
import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type {
  Backend,
  BackendCatalog,
  CancelSignal,
  Capability,
  CheckResult,
  Cost,
  Credentials,
  GenerateRequest,
  JobContext,
  JobState,
  JobStatus,
  Json,
  Made,
  Output,
  ProviderHooks,
} from '@picreation/plugin-api'
import {
  PICTURE_PARTS,
  readProvider,
  type ProviderCall,
  type ProviderDefinition,
  type ProviderModel,
  type ProviderOperation,
  type ProviderPoll,
} from './definition.ts'
import {
  ANSWER_MS,
  answered,
  build,
  CallFailed,
  codeOf,
  known,
  MESSAGES,
  redact,
  said,
  send,
  statedAmount,
  wordsOf,
  type Outcome,
  type Paid,
  type Transport,
} from './http.ts'
import { countInputPictures, extension, pictureSize, sniff } from './media.ts'
import { decodePng, encodePng } from './png.ts'
import { first, select, type Lazy } from './template.ts'
import { capabilityVerb } from './verbs.ts'

/** The one capability a request needs its model to have, which picks the operation that runs it. */
function needs(r: GenerateRequest): Capability {
  if (r.task) return r.task
  if (r.kind === 'video') return r.lastFrame ? 'last-frame' : r.firstFrame ? 'image-to-video' : 'text-to-video'
  if (r.kind === 'audio') return 'text-to-audio'
  return r.mask ? 'inpaint' : r.init ? 'image-to-image' : r.references?.length ? 'references' : 'text-to-image'
}

/** Aspect ratios providers name, so a size off by a few pixels still gets one: 854×480 is 16:9. */
const RATIOS = ['21:9', '16:9', '3:2', '4:3', '5:4', '1:1', '4:5', '3:4', '2:3', '9:16', '9:21'].map((name) => {
  const [w, h] = name.split(':').map(Number)
  return { name, value: (w ?? 1) / (h ?? 1) }
})
const aspect = (width: number, height: number) =>
  RATIOS.reduce((a, b) => (Math.abs(Math.log(b.value * (height / width))) < Math.abs(Math.log(a.value * (height / width))) ? b : a)).name

/** The first of a model's price rules that holds for this tier, size and capability. */
const priceRule = (model: ProviderModel, tier: string, { width, height }: { width: number; height: number }, capability: Capability) =>
  model.price?.find(
    ({ when: w }) =>
      (!w?.tier || w.tier === tier) &&
      (!w?.sizes || w.sizes.includes(`${width}x${height}`)) &&
      (!w?.maxPixels || width * height <= w.maxPixels) &&
      (!w?.capability || w.capability === capability),
  )

/** A custom step may need several pictures. Until its plan or its files say how many, the cost is unknown. */
function inputCount(r: GenerateRequest, capability: Capability, media: number | undefined): number | undefined {
  const pictures =
    Number(r.init !== undefined) +
    Number(r.mask !== undefined) +
    Number(r.firstFrame !== undefined) +
    Number(r.lastFrame !== undefined) +
    (r.references?.length ?? 0)
  switch (capability) {
    case 'upscale':
    case 'remove-background':
    case 'segment':
    case 'depth':
    case 'camera-angle':
    case 'erase':
      return pictures + Math.max(media ?? r.media?.length ?? 0, capability === 'erase' ? 2 : 1)
    case 'inpaint':
    case 'outpaint':
    case 'last-frame':
      return Math.max(pictures + (media ?? 0), 2)
    case 'image-to-image':
    case 'image-to-video':
    case 'references':
    case 'control':
    case 'instruct-edit':
      return Math.max(pictures + (media ?? 0), 1)
    case 'text-to-image':
    case 'text-to-video':
    case 'text-to-audio':
    case 'text-to-speech':
    case 'video-extend':
    case 'video-interpolate':
    case 'video-upscale':
    case 'video-to-audio':
    case 'video-caption':
    case 'restore-audio':
    case 'isolate-speech':
      return pictures + (media ?? 0)
    default:
      return media === undefined ? undefined : pictures + media
  }
}

const among = (list: Json[], value: unknown) => value !== undefined && list.some((v) => v === value)

const megapixels = (r: GenerateRequest) => (r.width * r.height) / 2 ** 20

/** A provider result encoded as base64, or undefined when it is empty or malformed. */
function decoded(value: string): Uint8Array | undefined {
  const encoded = value
    .replace(/^data:[^,]*,/, '')
    .replace(/\s/g, '')
    .replace(/-/g, '+')
    .replace(/_/g, '/')
  const padding = encoded.indexOf('=')
  if (!encoded || encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || (padding !== -1 && padding < encoded.length - 2))
    return undefined
  const bytes = Buffer.from(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '='), 'base64')
  return bytes.length ? bytes : undefined
}

/** A user's mask (white is drawn again) as a PNG that is transparent where it is drawn again, black elsewhere. */
function alphaMask(png: Uint8Array): Uint8Array {
  const { rgba, width, height } = decodePng(png)
  const out = new Uint8Array(rgba.length)
  for (let i = 0; i < rgba.length; i += 4) out[i + 3] = 255 - (rgba[i] ?? 0)
  return encodePng(out, width, height)
}

/** Harden only the copy sent to the platform; the workbench blends with the original feathered mask. */
function binaryMask(png: Uint8Array): Uint8Array {
  const { rgba, width, height } = decodePng(png)
  let selected = false
  for (let i = 0; i < rgba.length; i += 4) {
    const value = (rgba[i] ?? 0) > 127 ? 255 : 0
    if (value) selected = true
    rgba[i] = rgba[i + 1] = rgba[i + 2] = value
    rgba[i + 3] = 255
  }
  if (!selected) throw new Error('蒙版二值化后选区为空，请加深或扩大选区')
  return encodePng(rgba, width, height)
}

/** The largest input file sent to a provider: it is held in memory whole to be sent, and providers cap uploads too. */
const INPUT_LIMIT = 200 * 2 ** 20

/** An input file's bytes, refused before anything is sent when it is over the limit. */
async function readInput(path: string): Promise<Uint8Array> {
  const { size } = await stat(path)
  if (size > INPUT_LIMIT) throw new Error(`「${basename(path)}」有 ${Math.ceil(size / 2 ** 20)} MB，超过了上传的上限 200 MB`)
  return readFile(path)
}

/** An input file, a picture or a video, encoded only in the forms a template asks for. */
class Picture implements Lazy {
  readonly path: string
  readonly read: () => Promise<Uint8Array>
  readonly upload: (picture: Picture) => Promise<string>
  #bytes: Promise<Uint8Array> | undefined
  #url: Promise<string> | undefined
  constructor(path: string, read: () => Promise<Uint8Array>, upload: (picture: Picture) => Promise<string>) {
    this.path = path
    this.read = read
    this.upload = upload
  }

  bytes(): Promise<Uint8Array> {
    return (this.#bytes ??= this.read())
  }

  async mime(): Promise<string> {
    return sniff(await this.bytes()) ?? 'application/octet-stream'
  }

  async name(): Promise<string> {
    return `${basename(this.path).replace(/\.[^.]*$/, '')}.${extension(await this.mime())}`
  }

  async get(part: string): Promise<unknown> {
    switch (part) {
      case 'mime':
        return this.mime()
      case 'name':
        return this.name()
      case 'base64':
        return Buffer.from(await this.bytes()).toString('base64')
      case 'dataUrl':
        return `data:${await this.mime()};base64,${Buffer.from(await this.bytes()).toString('base64')}`
      case 'url':
        return (this.#url ??= this.upload(this))
      case 'file':
        return new File([new Uint8Array(await this.bytes())], await this.name(), { type: await this.mime() })
      default:
        throw new Error(`a picture has no ${part}; use ${PICTURE_PARTS.join(', ')}`)
    }
  }
}

/** What the app keeps of a request a platform took, to have what it makes later. */
interface Kept {
  operation: string
  /** The original estimate when a job may return an incomplete breakdown after a restart. */
  quote?: Cost
  /** What the definition's `job` kept of the submit's answer; empty for an operation that keeps no job. */
  job: Record<string, Json>
  /** The answer to an operation that keeps no job, while the files it made are still to be fetched from the addresses in it. */
  answer?: Json
}

function kept(state: JobState): Kept {
  const s = state as Partial<Kept> | null
  if (typeof s?.operation !== 'string' || !s.job || typeof s.job !== 'object' || Array.isArray(s.job))
    throw new Error('这个任务的记录不完整，无法继续')
  const quote = typeof s.quote?.currency === 'string' && statedAmount(s.quote.amount) !== undefined ? s.quote : undefined
  return { operation: s.operation, job: s.job, ...(quote && { quote }), ...(s.answer === undefined ? {} : { answer: s.answer }) }
}

/** Whether `answer` holds what was made by its address, which the platform keeps for a while, and not as its bytes. */
const linked = (spec: ProviderOperation['outputs'], answer: Json) =>
  select(answer, spec.list).some((item) => {
    if (spec.base64 && typeof first(item, spec.base64) === 'string') return false
    const url = spec.url && first(item, spec.url)
    return typeof url === 'string' && !url.startsWith('data:')
  })

const defaultWait = (ms: number, signal: CancelSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error)
      return
    }
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason as Error)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })

/**
 * How long a run called off still goes on at the platform: to let a request half sent end, cancel the job, and learn
 * whether that stopped it. The app waits 15 s for a cancelled cloud run, and is to hear by then what became of it.
 */
const CANCEL_MS = 14_000
/** The waits between two looks at a job being cancelled, in seconds: a platform takes a moment to stop one. */
const CONFIRM_EVERY = [1, 2, 4]

/** The longest wait between two tries to reach a platform that does not answer, in seconds. */
const LONGEST_PAUSE = 30
/** How long a platform may go without one answer before a run stops waiting for its job; the app keeps the job. */
const SILENT_MS = 10 * 60_000
/**
 * How long a platform is asked again about a job it took and says it does not have, or for a file it does not give: a
 * new job, or what it made, may not be known to every server of a platform at once, and a request believed gone too soon
 * is forgotten or paid for twice.
 */
const MISSING_MS = 30_000

/** The file a platform answered with is not to be had at its address: such an address holds for a while only. */
class FileGone extends Error {}

/** Whether the app only stops watching a job (`JobContext.signal`), which it picks up again later, rather than calling it off. */
const unwatched = (signal: CancelSignal): boolean => (signal.reason as Error | undefined)?.name === 'Unwatched'

/** Aborts CANCEL_MS after `signal` does. */
function graceAfter(signal: CancelSignal): AbortSignal {
  const over = new AbortController()
  const start = () => void setTimeout(() => over.abort(signal.reason), CANCEL_MS).unref()
  if (signal.aborted) start()
  else signal.addEventListener('abort', start, { once: true })
  return over.signal
}

/** A submitted job while its run follows it. */
interface Following {
  name: string
  op: ProviderOperation
  poll: ProviderPoll
  vars: Record<string, unknown>
  job: JobContext
  /** Aborts CANCEL_MS after the run is called off (`graceAfter`). */
  grace: AbortSignal
  empty: Empty
}

/** What a run ends on for `error`, whose request made nothing by its platform's `answer`: refused or failed, if `over`. */
type Empty = (error: Error, answer: Json, over?: boolean) => Error

/**
 * The backend `definition` describes. Throws when the definition is not valid. `transport` is for tests: a fake
 * provider and a clock that does not wait.
 */
export function createProvider(definition: unknown, hooks: ProviderHooks = {}, transport: Partial<Transport> = {}): Backend {
  const read = readProvider(definition)
  if (!read.ok) throw new Error(`the provider definition is not valid:\n${read.reason}`)
  const def: ProviderDefinition = read.definition
  const net: Transport = { fetch: transport.fetch ?? fetch, wait: transport.wait ?? defaultWait }

  const catalog: BackendCatalog = {
    ready: true,
    cloud: true,
    ...(def.note ? { note: def.note } : {}),
    ...(def.jobsUrl ? { jobsUrl: def.jobsUrl } : {}),
    models: def.models.map((m) => ({
      id: m.id,
      name: m.name,
      ...(m.note ? { note: m.note } : {}),
      ...(m.identity ? { identity: m.identity } : {}),
      tiers: m.tiers,
      ...(m.levels ? { levels: m.levels } : {}),
      capabilities: Object.keys(m.uses) as Capability[],
      ...(m.imageInputs ? { imageInputs: m.imageInputs } : {}),
      ...(m.limits ? { limits: m.limits } : {}),
      ...(m.seconds ? { seconds: m.seconds } : {}),
      ...(m.price
        ? {
            // The price of a run as the model is first offered: its first size and the first thing it does.
            prices: m.tiers.flatMap((tier) => {
              const size = m.limits?.sizes?.[0] ?? { width: 1024, height: 1024 }
              const rule = priceRule(m, tier, size, Object.keys(m.uses)[0] as Capability)
              if (!rule) return []
              const price = { tier, amount: rule.first ?? rule.amount, currency: def.currency, per: rule.per }
              return [m.inputPrice ? { ...price, inputPrice: m.inputPrice } : price]
            }),
          }
        : {}),
    })),
    capabilities: [],
    vaes: [],
    loras: [],
    samplers: [],
    schedulers: [],
    controls: [],
  }

  /** The model and operation a request runs on, or why it cannot run. */
  function route(
    r: GenerateRequest,
    capability: Capability,
  ): { model: ProviderModel; operation: string; params: Record<string, Json> } | string {
    const model = def.models.find((m) => m.id === r.model)
    if (!model) return `没有这个模型：${r.model}`
    const count = Number(r.init !== undefined) + (r.references?.length ?? 0)
    if (model.imageInputs?.maxImages !== undefined && count > model.imageInputs.maxImages)
      return `「${model.name}」最多接收 ${model.imageInputs.maxImages} 张图片`
    const use = model.uses[capability]
    if (!use) return `「${model.name}」不能${capabilityVerb(capability)}`
    // References a model cannot follow would be left out unseen; an instruction edit's one is the picture it changes,
    // which its own operation reads.
    const follows = capability === 'references' || capability === 'instruct-edit'
    if (r.kind === 'image' && !follows && r.references?.length && !model.uses.references)
      return `「${model.name}」不能${capabilityVerb('references')}`
    const sizes = model.limits?.sizes
    if (sizes && !sizes.some((s) => s.width === r.width && s.height === r.height) && capability !== 'inpaint' && !r.init)
      return `「${model.name}」不能生成 ${r.width}×${r.height} 的${r.kind === 'video' ? '视频' : '图片'}`
    const durations = model.limits?.durations
    if (r.kind === 'video' && durations && !durations.includes(r.duration ?? 0)) return `「${model.name}」不能生成 ${r.duration} 秒的视频`
    return { model, operation: use.operation, params: { ...model.params, ...use.params } }
  }

  function estimate(model: ProviderModel, r: GenerateRequest, capability: Capability, media?: number): Cost | undefined {
    const rule = priceRule(model, r.tier, r, capability)
    if (!rule) return undefined
    const mp = megapixels(r)
    const output =
      rule.per === 'run'
        ? rule.amount
        : rule.per === 'second'
          ? rule.amount * (r.duration ?? 0)
          : rule.first === undefined
            ? rule.amount * mp
            : rule.first + Math.max(0, Math.ceil(mp) - 1) * rule.amount
    const inputs = model.inputPrice ? inputCount(r, capability, media) : 0
    if (inputs === undefined) return undefined
    const amount = output + (model.inputPrice ?? 0) * inputs
    return { amount: Math.round(amount * 1e6) / 1e6, currency: def.currency }
  }

  /** How a call of run `job` waits between two tries, whichever signal ends a request half sent. */
  const waits = (job: JobContext) => ({ progress: job.progress, during: job.signal })

  /** Sends a call and runs the answer through the hook; one the hook refuses ends as `unread` says, where that is given. */
  async function call(
    operation: string,
    c: ProviderCall,
    variables: Record<string, unknown>,
    signal: CancelSignal,
    options?: Parameters<typeof send>[4],
    unread?: Empty,
  ): Promise<Json> {
    const answer = await send(def, net, await build(def, c, variables), signal, options)
    if (!hooks.response) return answer
    try {
      return hooks.response(operation, answer)
    } catch (error) {
      throw unread && error instanceof Error ? unread(error, answer) : error
    }
  }

  /** Uploads a picture through the definition's `upload` and answers its address. */
  async function upload(picture: Picture, variables: Record<string, unknown>, signal: CancelSignal): Promise<string> {
    if (!def.upload) throw new Error(`provider ${def.id} asks for a picture's url but defines no upload`)
    const answer = await send(def, net, await build(def, def.upload.call, { ...variables, file: picture }), signal)
    const url = first(answer, def.upload.url)
    if (typeof url !== 'string') throw new Error('平台没有给出上传后的地址')
    if (def.upload.put) {
      const target = first(answer, def.upload.put)
      if (typeof target !== 'string') throw new Error('平台没有给出上传的地址')
      const put = await answered(
        net,
        target,
        { method: 'PUT', headers: { 'content-type': await picture.mime() }, body: new Uint8Array(await picture.bytes()) },
        signal,
        ANSWER_MS,
        true,
      )
      if (!put.ok) throw new Error(`上传输入图片失败，稍后重试（状态码 ${put.status}）`)
    }
    return url
  }

  function variables(r: GenerateRequest, params: Record<string, Json>, job: JobContext, kept: Record<string, Json>) {
    const vars: Record<string, unknown> = {
      prompt: r.prompt,
      ...(r.negative ? { negative: r.negative } : {}),
      ...(r.seed === null ? {} : { seed: r.seed }),
      steps: r.steps,
      cfg: r.cfg,
      width: r.width,
      height: r.height,
      size: `${r.width}x${r.height}`,
      aspect: aspect(r.width, r.height),
      resolution: `${Math.min(r.width, r.height)}p`,
      megapixels: megapixels(r),
      ...(r.duration === undefined ? {} : { duration: r.duration }),
      ...(r.fps === undefined ? {} : { fps: r.fps }),
      tier: r.tier,
      model: r.model,
      ...(r.init ? { strength: r.init.strength } : {}),
      // The definition's own params win over the request's, so a request cannot point a call at another endpoint.
      params: { ...r.params, ...params },
      credentials: job.credentials,
      job: kept,
    }
    const picture = (path: string, read: () => Promise<Uint8Array> = () => readInput(path)) =>
      new Picture(path, read, (p) => {
        job.progress({ phase: '上传输入图片' })
        return upload(p, vars, job.signal)
      })
    if (r.init) vars['init'] = picture(r.init.path)
    if (r.mask) {
      const mask = r.mask
      const original = picture(mask)
      vars['mask'] = original
      vars['maskAlpha'] = picture(mask, () => original.bytes().then(alphaMask))
      vars['maskBinary'] = picture(mask, () => original.bytes().then(binaryMask))
    }
    if (r.firstFrame) vars['firstFrame'] = picture(r.firstFrame)
    if (r.lastFrame) vars['lastFrame'] = picture(r.lastFrame)
    if (r.references?.length) vars['references'] = r.references.map((p) => picture(p))
    if (r.media?.length) vars['media'] = r.media.map((p) => picture(p))
    const input = vars['init'] ?? (vars['references'] as Picture[] | undefined)?.[0]
    if (input) vars['input'] = input
    return hooks.variables ? hooks.variables(vars, r) : vars
  }

  /**
   * Answers what `ask` does, asked again while the platform cannot be reached or has trouble of its own, as a job goes on
   * there meanwhile; the last failure is thrown once SILENT_MS went by without one answer. That time is the waits asked
   * for and what each try took, at most its limit, so hours the computer slept are not counted as silence. A platform
   * that says it has no such job, or does not give its file, is asked again for MISSING_MS. The waits end with
   * `waiting`: as the run is called off, where the platform keeps the job, and only the request under way is let end.
   */
  async function persist<T>(job: JobContext, ask: () => Promise<T>, waiting = job.signal): Promise<T> {
    let silent = 0
    let missing = 0
    for (let pause = 2; ; pause = Math.min(LONGEST_PAUSE, pause * 2)) {
      const asked = performance.now()
      try {
        return await ask()
      } catch (error) {
        if (gone(error) && missing < MISSING_MS) missing += pause * 1000
        else {
          if (!(error instanceof CallFailed) || !error.passing) throw error
          silent += Math.min(performance.now() - asked, ANSWER_MS) + pause * 1000
          if (silent > SILENT_MS) throw new CallFailed(MESSAGES.unreachable, { cause: error, said: error.said })
          job.progress({ phase: '连接中断，正在重连' })
        }
        await net.wait(pause * 1000, waiting)
      }
    }
  }

  /** Where a job stands by its poll's `answer`, and why it failed, when it did. */
  function standing(poll: ProviderPoll, answer: Json): { status: Exclude<JobStatus, 'unknown'>; reason?: string } {
    const status = first(answer, poll.status)
    if (among(poll.refused, status)) return { status: 'failed', reason: MESSAGES.refused }
    const error = poll.error === undefined ? undefined : first(answer, poll.error)
    if (error !== undefined || among(poll.failed, status)) {
      const { codes, message } = said(def, answer)
      // `said` keeps the provider's explanation and hides the credentials and signed links it may echo, as `redact` does.
      const detail = message || (typeof error === 'string' && redact(error)) || (typeof status === 'string' ? status : '平台未说明原因')
      return { status: 'failed', reason: known(def, codes) ?? `平台任务失败：${detail}` }
    }
    return { status: among(poll.done, status) ? 'completed' : 'running' }
  }

  /** Whether `error`, of asking after a job, says that the platform has no such job, or none any more. */
  const unknownJob = (error: unknown) => error instanceof CallFailed && (error.status === 404 || error.status === 410)

  /** As `unknownJob`, or that a file it made is not at its address. */
  const gone = (error: unknown) => error instanceof FileGone || unknownJob(error)

  /** What the platform answers of a job. One it does not know is a failure, whichever way it says so. */
  async function look(
    { name, poll, vars }: Pick<Following, 'name' | 'poll' | 'vars'>,
    signal: CancelSignal,
    job?: JobContext,
  ): Promise<Json> {
    const answer = await call(name, poll.call, vars, signal, job && waits(job))
    if (among(poll.unknown, first(answer, poll.status))) throw new CallFailed(MESSAGES.missing, { status: 404 })
    return answer
  }

  /** A run's end that `code` names for the app (`RunError`). */
  const ending = (code: 'expired' | 'missing' | 'unfetched', cause: unknown) =>
    Object.assign(new CallFailed(MESSAGES[code], { cause }), { code, ...(cause instanceof FileGone && { said: cause.message }) })

  /**
   * What a run ends on whose job was done, and is paid for, but whose files could not be had, for `error`: the app keeps
   * what finds them again. One that says that the disk is full stays as it is, which the app knows by its code.
   */
  function unfetched(error: unknown, signal: CancelSignal): unknown {
    if (gone(error) || error === signal.reason) return ending('unfetched', error)
    const full = ['ENOSPC', 'EDQUOT'].includes((error as NodeJS.ErrnoException).code ?? '')
    return full ? error : Object.assign(error as Error, { code: 'unfetched' })
  }

  /** Follows a submitted job until it ends and answers what holds its outputs; cancels it at the platform when called off. */
  async function follow(f: Following): Promise<Json> {
    const { poll, job } = f
    let interval = poll.every
    try {
      for (;;) {
        await net.wait(interval * 1000, job.signal)
        const answer = await persist(job, () => look(f, job.signal, job))
        const { status, reason } = standing(poll, answer)
        if (status === 'failed') throw f.empty(Object.assign(new Error(reason), { said: wordsOf(def, answer) || undefined }), answer, true)
        if (status === 'completed') return await resultOf(f, answer, job.signal)
        job.progress({ phase: among(poll.queued, first(answer, poll.status)) ? '排队中' : '生成中' })
        interval = Math.min(poll.max, interval * 1.5)
      }
    } catch (error) {
      if (job.signal.aborted && !unwatched(job.signal)) return callOff(f)
      // It took the job, so what became of that, and what it cost, is only not known any more.
      if (unknownJob(error)) throw ending('missing', error)
      if (error instanceof CallFailed && error.message === MESSAGES.refused) job.ended?.()
      throw error
    }
  }

  /** What holds the outputs of a job that is done, whose poll answered `answer`. */
  async function resultOf({ name, op, vars, job }: Following, answer: Json, signal: CancelSignal): Promise<Json> {
    const { result } = op
    if (!result) return answer
    try {
      return await persist(job, () => call(name, result, vars, signal, waits(job)))
    } catch (error) {
      // It was done, and is paid for: a platform keeps what it made for a while only.
      if (unknownJob(error)) throw ending('expired', error)
      // A platform may tell only here that the job failed. A refused key says nothing of the job.
      if (error instanceof CallFailed && !error.passing && error.message !== MESSAGES.auth) job.ended?.()
      throw error
    }
  }

  /** As `resultOf`, asked once more about a job that was done, for a new address of its file; `persist` asks again. */
  async function resultAgain(f: Following, signal: CancelSignal): Promise<Json> {
    const answer = await look(f, signal, f.job)
    if (standing(f.poll, answer).status !== 'completed') throw new FileGone('the job is not completed any more')
    return f.op.result ? call(f.name, f.op.result, f.vars, signal, waits(f.job)) : answer
  }

  /**
   * Calls a job off at the platform, within `grace`, and answers what it holds when it was done all the same. It is asked
   * where the job stands first, and again after the cancel, as a platform that takes a cancel may still finish the job:
   * the app hears `ended` only once the job is said to make nothing. What cannot be learnt in time stays open there.
   */
  async function callOff(f: Following): Promise<Json> {
    const { name, op, poll, vars, job, grace } = f
    let asked = false
    for (const wait of [0, ...CONFIRM_EVERY]) {
      if (wait) await net.wait(wait * 1000, grace)
      let status: JobStatus = 'unknown'
      let last: Json = null
      try {
        const answer = await look(f, grace)
        last = answer
        status = standing(poll, answer).status
        if (status === 'completed') return await resultOf(f, answer, grace)
      } catch (error) {
        if (grace.aborted || status === 'completed') throw error
      }
      if (status === 'failed') {
        const charged = f.empty(new Error(MESSAGES.nothing), last, true) as Outcome
        if (charged.empty) throw charged
        break
      }
      if (!op.cancel) break
      if (status === 'running' && !asked) {
        asked = true
        // Refused or lost, the next look says what became of the job.
        await call(name, op.cancel, vars, grace).catch(() => undefined)
      }
    }
    throw job.signal.reason
  }

  /** The file at `request`'s address. */
  async function download(request: { url: URL; init: RequestInit }, signal: CancelSignal): Promise<Uint8Array> {
    const response = await answered(net, request.url, request.init, signal)
    // Its address may be signed, so only where it is is told.
    if ([403, 404, 410].includes(response.status)) throw new FileGone(`HTTP ${response.status} from ${request.url.host}`)
    if (!response.ok) {
      const { status } = response
      throw new CallFailed(`下载结果失败，稍后重试（状态码 ${status}）`, { status, said: `HTTP ${status} from ${request.url.host}` })
    }
    const bytes = await response.arrayBuffer().catch((error: unknown) => {
      if (signal.aborted) throw signal.reason
      throw new CallFailed(MESSAGES.unreachable, { cause: error, said: `the file was cut off: ${codeOf(error)}` })
    })
    return new Uint8Array(bytes)
  }

  /** Saves the files an answer holds into the request's folder; `invalid`, it held one that is none. */
  async function saved(
    op: ProviderOperation,
    answer: Json,
    r: GenerateRequest,
    job: JobContext,
    signal: CancelSignal,
  ): Promise<{ outputs: Output[]; invalid: boolean }> {
    const spec = op.outputs
    const outputs: Output[] = []
    let invalid = false
    for (const [i, item] of select(answer, spec.list).entries()) {
      const url = spec.url ? first(item, spec.url) : undefined
      const base64 = spec.base64 ? first(item, spec.base64) : undefined
      let bytes: Uint8Array
      if (typeof base64 === 'string') {
        const result = decoded(base64)
        if (!result) {
          invalid = true
          continue
        }
        bytes = result
      } else if (typeof url === 'string' && url.startsWith('data:')) {
        const result = decoded(url)
        if (!result) {
          invalid = true
          continue
        }
        bytes = result
      } else if (typeof url === 'string') {
        const request = spec.auth
          ? await build(def, { url, method: 'GET' }, { credentials: job.credentials })
          : { url: new URL(url), init: { method: 'GET' } }
        bytes = await download(request, signal)
        if (!bytes.length) {
          invalid = true
          continue
        }
      } else continue
      const said = spec.mime ? first(item, spec.mime) : undefined
      const mime =
        sniff(bytes) ??
        (typeof said === 'string' ? said : r.kind === 'video' ? 'video/mp4' : r.kind === 'audio' ? 'audio/mpeg' : 'image/png')
      const file = join(r.dir, `output-${i + 1}.${extension(mime)}`)
      await writeFile(file, bytes)
      const number = (path: string | undefined) => {
        const v = path ? first(item, path) : undefined
        return typeof v === 'number' && v > 0 ? v : undefined
      }
      const size = pictureSize(bytes) ?? { width: number(spec.width) ?? r.width, height: number(spec.height) ?? r.height }
      if (mime.startsWith('video/')) {
        outputs.push({ kind: 'video', file, mime, width: size.width, height: size.height, duration: r.duration ?? 0, fps: r.fps ?? 24 })
      } else if (mime.startsWith('audio/')) outputs.push({ kind: 'audio', file, mime, duration: r.duration ?? 0 })
      else outputs.push({ kind: 'image', file, mime, ...size })
    }
    return { outputs, invalid }
  }

  /** Whether one of `calls` names `job.<key>`: without it nothing finds the job again. */
  const asksFor = (key: string, ...calls: unknown[]) => new RegExp(`\\bjob\\.${key}\\b`).test(JSON.stringify(calls))

  /** Whether `answer`, which holds no file, says that the platform would not make one. */
  const refused = ({ outputs }: ProviderOperation, answer: Json) =>
    outputs.refusal?.some(({ path, values }) => select(answer, path).some((v) => !values || among(values, v)))

  async function run(r: GenerateRequest, job: JobContext, state?: JobState): Promise<Made> {
    const resumed = state === undefined ? undefined : kept(state)
    const capability = needs(r)
    const routed = resumed ? undefined : route(r, capability)
    if (typeof routed === 'string') throw new Error(routed)
    // A job sent before is only fetched, also when an update of the definition took its model away or changed its limits.
    const model = routed?.model ?? def.models.find((m) => m.id === r.model)
    const params = routed?.params ?? { ...model?.params, ...model?.uses[capability]?.params }
    const name = resumed?.operation ?? routed?.operation ?? ''
    const op = def.operations[name]
    if (!op) throw new Error(`这个任务的操作 ${name} 已不存在，无法继续`)
    if (resumed && resumed.answer === undefined && (!op.job || !op.poll))
      throw new Error('平台已不支持恢复此任务。请先到平台查看原任务，避免重复计费。')
    let found = resumed?.job ?? {}
    const media = routed?.model.inputPrice && r.media?.length ? await countInputPictures(r.media) : 0
    const vars = variables(r, params, job, found)
    const grace = graceAfter(job.signal)
    const costs = model?.cost ?? op.cost
    const quote = routed && estimate(routed.model, r, capability, media)
    const floor = resumed?.quote ?? (model?.inputPrice && costs && costs.length > 1 ? quote : undefined)
    /** What `answer` says was charged, and what the platform said of that as it took the job, `of`; undefined where it says nothing. */
    const stated = (answer: Json, of?: Record<string, Json>, minimum?: Cost): Cost | undefined => {
      if (!costs?.length) return undefined
      const where = { response: answer, ...(of && { job: of }) }
      let sum = 0
      let known = 0
      for (const { path, rate } of costs) {
        const amount = statedAmount(first(where, path))
        if (amount === undefined) continue
        sum += amount * rate
        known++
      }
      if (!known) return undefined
      // A partial token breakdown can omit the pictures. Keep at least what the platform did report.
      if (known < costs.length && minimum?.currency === def.currency) sum = Math.max(sum, minimum.amount)
      return { amount: Math.round(sum * 1e6) / 1e6, currency: def.currency }
    }
    const empty: Empty = (error, answer, over = false) => {
      // What the platform said as it took the job was a price, which one that fails may not be charged.
      const cost = stated(answer, over ? undefined : found)
      if (cost ? cost.amount > 0 : !over)
        return Object.assign(error, { empty: over ? 'over' : 'done', ...(cost && { cost }) } satisfies Outcome)
      job.ended?.()
      return error
    }
    const submitted = (jobFields: Record<string, Json>, answer?: Json) =>
      job.submitted({ operation: name, job: jobFields, ...(answer === undefined ? {} : { answer }), ...(floor && { quote: { ...floor } }) })
    const paid: Paid = {
      sending: async () => {
        if (job.signal.aborted) throw job.signal.reason
        await job.sending?.(quote)
      },
      ended: () => job.ended?.(),
      once: !op.job,
    }
    // A request half sent when the run is called off is let end, so what became of it is known.
    const submit = (answerMs: number) => call(name, op.submit, vars, grace, { ...waits(job), answerMs, paid }, op.job ? undefined : empty)
    let answer: Json
    let following: Following | undefined
    if (resumed?.answer !== undefined) answer = resumed.answer
    else if (!op.job) {
      job.progress({ phase: '生成中' })
      // One request makes the picture and answers only once it is made, so it may take longer than an answer usually
      // does: a slow model's own time, with room to spare.
      answer = await submit(Math.max(ANSWER_MS, (model?.seconds ?? 0) * 3000))
      if (linked(op.outputs, answer)) await submitted({}, answer)
    } else {
      if (!op.poll) throw new Error(`operation ${name} keeps a job but does not say how to poll it`)
      if (!resumed) {
        job.progress({ phase: '提交中' })
        const accepted = await submit(ANSWER_MS)
        found = Object.fromEntries(
          Object.entries(op.job).flatMap(([key, path]) => {
            const value = first(accepted, path)
            return value === undefined ? [] : [[key, value as Json]]
          }),
        )
        vars['job'] = found
        const lacks = Object.entries(op.job).find(([key]) => found[key] === undefined && asksFor(key, op.poll, op.result))
        if (lacks)
          throw Object.assign(new CallFailed(MESSAGES.unnumbered), { code: 'missing', said: `no ${lacks[1]} in the answer to the request` })
        await submitted(found)
      }
      following = { name, op, poll: op.poll, vars, job, grace, empty }
      answer = await follow(following)
    }
    job.progress({ phase: '下载结果' })
    let again = false
    const { outputs, invalid } = await persist(
      job,
      async () => {
        if (again && following) answer = await resultAgain(following, grace)
        again = true
        return saved(op, answer, r, job, grace)
      },
      // Nothing at the platform says again where a file is that came with no job, so it is tried for as long as may be.
      following ? job.signal : grace,
    ).catch((error: unknown) => {
      const cost = stated(answer, found)
      throw unwatched(job.signal) ? error : Object.assign(unfetched(error, job.signal) as Error, cost && ({ cost } satisfies Outcome))
    })
    if (!outputs.length) {
      const over = !invalid && !!refused(op, answer)
      const nothing = new Error(invalid ? '平台返回的结果文件无效，请重试' : over ? MESSAGES.refused : MESSAGES.nothing)
      // What has a job or an address can be fetched again; what came with the answer to its request cannot.
      if (invalid && (op.job || linked(op.outputs, answer)) && !stated(answer, found)) throw unfetched(nothing, job.signal)
      throw empty(nothing, answer, over)
    }
    const seed = op.seed ? Number(first({ response: answer, job: found }, op.seed)) : NaN
    // The actual cost where the answer says it, else the estimate: some providers send it only now and then. The app knows
    // at what price it sent what is only fetched now, which may be another by now.
    const cost = stated(answer, found, floor) ?? quote
    return { outputs, ...(Number.isFinite(seed) ? { seed } : {}), ...(cost ? { cost } : {}) }
  }

  async function query(state: JobState, credentials: Credentials): Promise<JobStatus> {
    const { operation, job, answer } = kept(state)
    if (answer !== undefined) return 'completed'
    const poll = def.operations[operation]?.poll
    if (!poll) return 'unknown'
    try {
      return standing(poll, await look({ name: operation, poll, vars: { credentials, job } }, new AbortController().signal)).status
    } catch (error) {
      if (unknownJob(error)) return 'unknown'
      throw error
    }
  }

  const backend: Backend = {
    id: def.id,
    catalog: () => catalog,
    // The definition is fixed, so the catalog never changes.
    onCatalog: () => () => undefined,
    check: async (r): Promise<CheckResult> => {
      const capability = needs(r)
      const routed = route(r, capability)
      if (typeof routed === 'string') return { ok: false, reason: routed }
      const cost = estimate(routed.model, r, capability, r.inputPictures)
      return { ok: true, ...(routed.model.seconds ? { seconds: routed.model.seconds } : {}), ...(cost ? { cost } : {}) }
    },
    generate: (r, job) => run(r, job),
    resume: (r, state, job) => run(r, job, state),
    query,
  }
  const signedIn = async (c: ProviderCall, credentials: Credentials) =>
    send(def, net, await build(def, c, { credentials }), new AbortController().signal, { aboutKey: true })
  const { balance, keyCheck } = def
  if (keyCheck)
    backend.checkKey = async (credentials) => {
      await signedIn(keyCheck, credentials)
    }
  if (balance)
    backend.balance = async (credentials) => {
      const answer = await signedIn(balance.call, credentials)
      const amount = Number(first(answer, balance.amount))
      if (!Number.isFinite(amount)) throw new Error('平台没有给出余额')
      return { amount: Math.round(amount * balance.rate * 1e6) / 1e6, currency: def.currency }
    }
  return backend
}
