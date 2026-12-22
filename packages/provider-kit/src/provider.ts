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
} from './definition.ts'
import { ANSWER_MS, answered, build, known, MESSAGES, said, send, type Transport } from './http.ts'
import { extension, pictureSize, sniff } from './media.ts'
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

/** The first of a model's price rules that holds for this tier, size (`1024x1024`) and capability. */
const priceRule = (model: ProviderModel, tier: string, size: string, capability: Capability) =>
  model.price?.find(
    ({ when: w }) =>
      (!w?.tier || w.tier === tier) && (!w?.sizes || w.sizes.includes(size)) && (!w?.capability || w.capability === capability),
  )

const among = (list: Json[], value: unknown) => value !== undefined && list.some((v) => v === value)

const megapixels = (r: GenerateRequest) => (r.width * r.height) / 2 ** 20

/** A user's mask (white is drawn again) as a PNG that is transparent where it is drawn again, black elsewhere. */
function alphaMask(png: Uint8Array): Uint8Array {
  const { rgba, width, height } = decodePng(png)
  const out = new Uint8Array(rgba.length)
  for (let i = 0; i < rgba.length; i += 4) out[i + 3] = 255 - (rgba[i] ?? 0)
  return encodePng(out, width, height)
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

/** What the app keeps of a submitted job: the operation and what the definition's `job` kept of the submit's answer. */
interface Kept {
  operation: string
  job: Record<string, Json>
}

function kept(state: JobState): Kept {
  const s = state as Partial<Kept> | null
  if (typeof s?.operation !== 'string' || !s.job || typeof s.job !== 'object' || Array.isArray(s.job))
    throw new Error('这个任务的记录不完整，无法继续')
  return { operation: s.operation, job: s.job }
}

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

/** How long a cancel may take at the provider once the user has called a run off; the run ends either way. */
const CANCEL_MS = 15_000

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
              const rule = priceRule(m, tier, `${size.width}x${size.height}`, Object.keys(m.uses)[0] as Capability)
              return rule ? [{ tier, amount: rule.first ?? rule.amount, currency: def.currency, per: rule.per }] : []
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
  function route(r: GenerateRequest): { model: ProviderModel; operation: string; params: Record<string, Json> } | string {
    const model = def.models.find((m) => m.id === r.model)
    if (!model) return `没有这个模型：${r.model}`
    const count = Number(r.init !== undefined) + (r.references?.length ?? 0)
    if (model.imageInputs?.maxImages !== undefined && count > model.imageInputs.maxImages)
      return `「${model.name}」最多接收 ${model.imageInputs.maxImages} 张图片`
    const capability = needs(r)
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

  function estimate(model: ProviderModel, r: GenerateRequest): Cost | undefined {
    const rule = priceRule(model, r.tier, `${r.width}x${r.height}`, needs(r))
    if (!rule) return undefined
    const mp = megapixels(r)
    const amount =
      rule.per === 'run'
        ? rule.amount
        : rule.per === 'second'
          ? rule.amount * (r.duration ?? 0)
          : rule.first === undefined
            ? rule.amount * mp
            : rule.first + Math.max(0, Math.ceil(mp) - 1) * rule.amount
    return { amount: Math.round(amount * 1e6) / 1e6, currency: def.currency }
  }

  /** Sends a call and runs the answer through the hook. */
  async function call(
    operation: string,
    c: ProviderCall,
    variables: Record<string, unknown>,
    job: Pick<JobContext, 'signal' | 'progress'>,
    answerMs?: number,
  ) {
    const answer = await send(def, net, await build(def, c, variables), job.signal, {
      progress: job.progress,
      ...(answerMs === undefined ? {} : { answerMs }),
    })
    return hooks.response ? hooks.response(operation, answer) : answer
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
      vars['mask'] = picture(mask)
      vars['maskAlpha'] = picture(mask, () => readFile(mask).then((b) => alphaMask(new Uint8Array(b))))
    }
    if (r.firstFrame) vars['firstFrame'] = picture(r.firstFrame)
    if (r.lastFrame) vars['lastFrame'] = picture(r.lastFrame)
    if (r.references?.length) vars['references'] = r.references.map((p) => picture(p))
    if (r.media?.length) vars['media'] = r.media.map((p) => picture(p))
    const input = vars['init'] ?? (vars['references'] as Picture[] | undefined)?.[0]
    if (input) vars['input'] = input
    return hooks.variables ? hooks.variables(vars, r) : vars
  }

  /** Polls a submitted job until it ends and answers what holds its outputs; cancels it at the provider when called off. */
  async function follow(name: string, op: ProviderOperation, vars: Record<string, unknown>, job: JobContext): Promise<Json> {
    const poll = op.poll
    if (!poll) throw new Error(`operation ${name} keeps a job but does not say how to poll it`)
    let interval = poll.every
    try {
      for (;;) {
        await net.wait(interval * 1000, job.signal)
        const answer = await call(name, poll.call, vars, job)
        const status = first(answer, poll.status)
        const error = poll.error === undefined ? undefined : first(answer, poll.error)
        if (among(poll.refused, status)) throw new Error(MESSAGES.refused)
        if (error !== undefined || among(poll.failed, status)) {
          const { codes, message } = said(def, answer)
          throw new Error(known(def, codes) ?? `平台任务失败：${String(typeof error === 'string' ? error : message || status)}`)
        }
        if (among(poll.done, status)) return op.result ? await call(name, op.result, vars, job) : answer
        job.progress({ phase: among(poll.queued, status) ? '排队中' : '生成中' })
        interval = Math.min(poll.max, interval * 1.5)
      }
    } catch (error) {
      if (!job.signal.aborted || !op.cancel) throw error
      const cancelled = await send(def, net, await build(def, op.cancel, vars), AbortSignal.timeout(CANCEL_MS)).then(
        () => true,
        () => false,
      )
      if (!cancelled) throw new Error('已取消，但平台上的任务可能仍在计费', { cause: error })
      throw error
    }
  }

  /** Saves the files an answer holds into the request's folder. */
  async function save(
    op: ProviderOperation,
    answer: Json,
    r: GenerateRequest,
    credentials: Credentials,
    signal: CancelSignal,
  ): Promise<Output[]> {
    const spec = op.outputs
    const outputs: Output[] = []
    for (const [i, item] of select(answer, spec.list).entries()) {
      const url = spec.url ? first(item, spec.url) : undefined
      const base64 = spec.base64 ? first(item, spec.base64) : undefined
      let bytes: Uint8Array
      if (typeof base64 === 'string') bytes = Buffer.from(base64.replace(/^data:[^,]*,/, ''), 'base64')
      else if (typeof url === 'string' && url.startsWith('data:')) bytes = Buffer.from(url.replace(/^data:[^,]*,/, ''), 'base64')
      else if (typeof url === 'string') {
        const request = spec.auth
          ? await build(def, { url, method: 'GET' }, { credentials })
          : { url: new URL(url), init: { method: 'GET' } }
        const response = await answered(net, request.url, request.init, signal)
        if (!response.ok) throw new Error(`下载结果失败，稍后重试（状态码 ${response.status}）`)
        bytes = new Uint8Array(await response.arrayBuffer())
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
    if (outputs.length) return outputs
    const refused = spec.refusal?.some(({ path, values }) => select(answer, path).some((v) => !values || among(values, v)))
    throw new Error(refused ? MESSAGES.refused : '平台没有返回结果')
  }

  async function run(r: GenerateRequest, job: JobContext, state?: JobState): Promise<Made> {
    const routed = route(r)
    if (typeof routed === 'string') throw new Error(routed)
    const { model, params } = routed
    const resumed = state === undefined ? undefined : kept(state)
    const name = resumed?.operation ?? routed.operation
    const op = def.operations[name]
    if (!op) throw new Error(`这个任务的操作 ${name} 已不存在，无法继续`)
    let found = resumed?.job ?? {}
    const vars = variables(r, params, job, found)
    let answer: Json
    if (!op.job) {
      job.progress({ phase: '生成中' })
      // One request makes the picture and answers only once it is made, so it may take longer than an answer usually
      // does: a slow model's own time, with room to spare.
      answer = await call(name, op.submit, vars, job, Math.max(ANSWER_MS, (model.seconds ?? 0) * 3000))
    } else {
      if (!resumed) {
        job.progress({ phase: '提交中' })
        const submitted = await call(name, op.submit, vars, job)
        found = Object.fromEntries(
          Object.entries(op.job).flatMap(([key, path]) => {
            const value = first(submitted, path)
            return value === undefined ? [] : [[key, value as Json]]
          }),
        )
        vars['job'] = found
        job.submitted({ operation: name, job: found })
      }
      answer = await follow(name, op, vars, job)
    }
    job.progress({ phase: '下载结果' })
    const outputs = await save(op, answer, r, job.credentials, job.signal)
    const where = { response: answer, job: found }
    const seed = op.seed ? Number(first(where, op.seed)) : NaN
    // The actual cost where the answer says it, else the estimate: some providers send it only now and then.
    const values = (model.cost ?? op.cost ?? []).map((t) => ({ value: first(where, t.path), rate: t.rate }))
    const cost: Cost | undefined = values.some((v) => v.value !== undefined)
      ? {
          amount: Math.round(values.reduce((sum, v) => sum + Number(v.value ?? 0) * v.rate, 0) * 1e6) / 1e6,
          currency: def.currency,
        }
      : estimate(model, r)
    return { outputs, ...(Number.isFinite(seed) ? { seed } : {}), ...(cost ? { cost } : {}) }
  }

  const backend: Backend = {
    id: def.id,
    catalog: () => catalog,
    // The definition is fixed, so the catalog never changes.
    onCatalog: () => () => undefined,
    check: async (r): Promise<CheckResult> => {
      const routed = route(r)
      if (typeof routed === 'string') return { ok: false, reason: routed }
      const cost = estimate(routed.model, r)
      return { ok: true, ...(routed.model.seconds ? { seconds: routed.model.seconds } : {}), ...(cost ? { cost } : {}) }
    },
    generate: (r, job) => run(r, job),
    resume: (r, state, job) => run(r, job, state),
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
