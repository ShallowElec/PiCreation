/**
 * Provider definitions: a cloud image or video API described as data, which the app turns into a `Backend`
 * (`PluginContext.providers.define`). A definition says where the API is and how to sign in, which models it offers
 * with what they can do and cost, how each request is written from the app's `GenerateRequest`, and how the answer is
 * read: at once, or as a job that is polled until done. It is plain JSON, checked by `providerSchema`, so it can come
 * from a file or a list online as well as from code; `schemaVersion` changes whenever a definition must be written
 * differently.
 *
 * Templates. Any JSON value in a request is a template: a string that is exactly `{{name}}` becomes that variable's
 * value with its type (a number stays a number; `{{name|string}}` makes it text, and the other filters are listed at
 * `render` in template.ts), and `{{name}}` inside a longer
 * string is replaced by its text. A key or array item whose variable has no value is left out, so a request carries
 * only what the user set. `{ "$if": "name", "then": value }` stands for `value` only when `name` has a value, and in an
 * array `{ "$each": "name", "do": value }` for one `value` per item of the list `name`, with the item as `item`.
 *
 * Variables: `prompt`, `negative` (absent when empty), `seed` (absent when the app leaves it to the provider), `steps`,
 * `cfg`, `width`, `height`, `size` (`1024x768`), `aspect` (the nearest common ratio, `16:9`), `resolution` (`720p`,
 * from the shorter side), `megapixels`, `duration`, `fps`, `tier`, `model` (the model's id), `strength` (how far a
 * redraw may move), `params.*` (the model's and its use's `params`, then the request's own, such as `params.factor` of
 * a video upscale), `credentials.*`, and once a job is submitted `job.*` (what `job` kept of the submit's answer).
 * Input pictures are `init`, `mask` (white is drawn again), `maskAlpha` (the mask as a PNG that is transparent where
 * the picture is drawn again), `maskBinary` (white above 127, black elsewhere; refuses an empty selection),
 * `firstFrame`, `lastFrame`, the list `references` and `input` (the picture a request
 * starts from: `init`, else the first reference); the list `media` holds the files a task works on, pictures or
 * videos, as `media.0`. Each offers `.dataUrl`, `.base64`, `.mime`, `.url` (uploaded through `upload` first) and, in a
 * multipart body, `.file`. An input file over 200 MB is refused.
 *
 * Paths into an answer are dotted keys, with `[]` for every item of an array: `data[].b64_json`.
 */
import { QUALITY_LEVEL_IDS, unmappedTier } from '@picreation/plugin-api/quality'
import { z } from 'zod'

/**
 * The variables above by the first part of their name, for checking a definition's templates before it runs (an agent's
 * draft): `values` stand alone, `objects` take a name of their own after a dot (`credentials.apiKey`), `pictures` one
 * of `PICTURE_PARTS` (`init.base64`), and `lists` are lists of pictures for `$each`.
 */
export const TEMPLATE_VARIABLES = {
  values: [
    'prompt',
    'negative',
    'seed',
    'steps',
    'cfg',
    'width',
    'height',
    'size',
    'aspect',
    'resolution',
    'megapixels',
    'duration',
    'fps',
    'tier',
    'model',
    'strength',
  ],
  objects: ['params', 'credentials', 'job'],
  pictures: ['init', 'mask', 'maskAlpha', 'maskBinary', 'firstFrame', 'lastFrame', 'input'],
  lists: ['references', 'media'],
} as const

/** What a template can ask of an input picture. */
export const PICTURE_PARTS: readonly string[] = ['mime', 'name', 'base64', 'dataUrl', 'url', 'file']

/** The definition format this app reads. */
const PROVIDER_SCHEMA_VERSION = 1

/**
 * A capability by its name: one of plugin-api's known tasks (`KnownCapability`, such as `text-to-image` or
 * `remove-background`), or one a step plugin asks for by a name of its own.
 */
const capability = z.string().regex(/^[a-z][a-z0-9-]*$/, 'a capability is a task name in lower case, such as text-to-image')

const path = z.string().regex(/^[\w$-]+(\[\])?(\.[\w$-]+(\[\])?)*$/, 'a path is dotted keys, with [] for each item of an array')
const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()])

/** One HTTP request. `url` is a path below the base URL, or a whole URL such as one the provider answered with. */
const call = z.strictObject({
  /** GET without a body, POST with one, unless said. */
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE']).optional(),
  url: z.string().min(1),
  query: z.record(z.string(), z.json()).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  json: z.json().optional(),
  /** Form fields; a picture's `.file` is sent as a file. */
  multipart: z.record(z.string(), z.json()).optional(),
})

/** Where the files a run made are in an answer: `list` finds the items, the other paths are read inside each item. */
const outputs = z
  .strictObject({
    list: path,
    url: path.optional(),
    base64: path.optional(),
    mime: path.optional(),
    width: path.optional(),
    height: path.optional(),
    /** The output URLs need the API key too. */
    auth: z.boolean().optional(),
    /**
     * When nothing came back, a value at one of these paths (one of `values`, when given) means the provider's safety
     * check withheld it.
     */
    refusal: z.array(z.strictObject({ path, values: z.array(scalar).optional() })).optional(),
  })
  .refine((o) => o.url || o.base64, 'outputs need a url or a base64 path')

/** Polling a job until it ends. The wait starts at `every` seconds and grows by half each time up to `max`. */
const poll = z.strictObject({
  call,
  every: z.number().positive().default(2),
  max: z.number().positive().default(15),
  /** Where the job's status is, and which values mean what; any other value means it is still running. */
  status: path,
  done: z.array(scalar),
  failed: z.array(scalar).default([]),
  /** The provider has no such job, which it may also say with a 404. Said of a job it took, this may pass. */
  unknown: z.array(scalar).default([]),
  /** The provider's safety check refused the job. */
  refused: z.array(scalar).default([]),
  /** Waiting for its turn, shown as 排队中 rather than 生成中. */
  queued: z.array(scalar).default([]),
  /** A value here means the job failed, with this as the provider's message. */
  error: path.optional(),
  /** The share done, 0–1. */
  progress: path.optional(),
})

const operation = z.strictObject({
  submit: call,
  /**
   * For a job: what to keep of the submit's answer, by name, to find it again after a restart. Without `job` the
   * submit's answer holds the outputs.
   */
  job: z.record(z.string().regex(/^\w+$/), path).optional(),
  poll: poll.optional(),
  /** Asked once the job is done, when the poll's answer does not hold the outputs. */
  result: call.optional(),
  /**
   * Asked when the user cancels a submitted job that is still going, as its `poll` said just before: some platforms take
   * it for a finished job as the wish to delete it. `poll` then tells whether it was cancelled, not this call's answer.
   */
  cancel: call.optional(),
  outputs,
  /** The seed used, in `response` (the answer holding the outputs) or `job`. */
  seed: path.optional(),
  /**
   * The actual cost: the sum of the values at these paths in `response` or `job`, each times its rate. When none has a
   * value, and without `cost`, the estimate is recorded. For models charging for input pictures, an incomplete
   * breakdown on a successful request cannot lower the estimate.
   */
  cost: z.array(z.strictObject({ path, rate: z.number() })).optional(),
})

/** What one run costs: the first rule whose `when` matches the request. */
const price = z.strictObject({
  amount: z.number().nonnegative(),
  /**
   * Per run, per second of video, or per megapixel (1024 × 1024 pixels); with `first`, the first megapixel costs that
   * and each one started after it `amount`.
   */
  per: z.enum(['run', 'second', 'megapixel']).default('run'),
  first: z.number().nonnegative().optional(),
  when: z
    .strictObject({
      tier: z.string().optional(),
      /** `1024x1024`. */
      sizes: z.array(z.string().regex(/^\d+x\d+$/)).optional(),
      /** The most pixels it makes: a redraw may have a size no list names. */
      maxPixels: z.number().int().positive().optional(),
      capability: capability.optional(),
    })
    .optional(),
})

const params = z.record(z.string(), z.json())

/** How a model distinguishes input pictures in its request, when it does. */
const imageInputs = z.strictObject({
  /** Several pictures are all references, or one source picture is edited. */
  mode: z.enum(['references', 'source']).default('references'),
  /** The total number of source and reference pictures the request can carry. */
  maxImages: z.number().int().positive().optional(),
  /** Whether the request sends the redraw strength. */
  strength: z.boolean().optional(),
})

const model = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  note: z.string().optional(),
  /**
   * The model it is whichever platform offers it, written like a model family's id (`flux-1-kontext-pro`): models of
   * one identity are one model of the 模型库 that runs on each of their platforms (`Choice.identity`).
   */
  identity: z
    .string()
    .regex(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/, 'an identity is lower case words, e.g. flux-1-kontext-pro')
    .optional(),
  /**
   * Quality tiers, best first; `tier` in templates, as written. Each is a level (`turbo`, `standard`, `high`,
   * `reference`), `low` or `medium`, or mapped to a level in `levels`.
   */
  tiers: z.array(z.string().min(1)).min(1).default(['standard']),
  /** The level each tier id that is none is, such as `{ "fast": "turbo" }`: the app shows and compares levels. */
  levels: z.record(z.string(), z.enum(QUALITY_LEVEL_IDS)).optional(),
  limits: z
    .strictObject({
      sizes: z
        .array(z.strictObject({ width: z.number().int().positive(), height: z.number().int().positive() }))
        .min(1)
        .optional(),
      steps: z.strictObject({ min: z.number().int(), max: z.number().int() }).optional(),
      durations: z.array(z.number().positive()).min(1).optional(),
      fps: z.array(z.number().positive()).min(1).optional(),
    })
    .optional(),
  /** About how long a run takes, in seconds. */
  seconds: z.number().positive().optional(),
  price: z.array(price).optional(),
  /**
   * What each input picture of a request, its mask too, adds to `price`. Where the platform charges by something not
   * known before the run, such as tokens, the most one picture can come to, so the estimate is not too low.
   */
  inputPrice: z.number().nonnegative().optional(),
  /** The provider publishes no price for it, said outright, so that a model left without `price` by mistake stands out. */
  unpriced: z.literal(true).optional(),
  /** Overrides the operation's `cost` for this model. */
  cost: operation.shape.cost,
  params: params.optional(),
  /** The input-picture contract when an API distinguishes fewer roles than the canvas does. */
  imageInputs: imageInputs.optional(),
  /** What it can do, each with the operation that does it: its capabilities are these keys. */
  uses: z.record(capability, z.strictObject({ operation: z.string(), params: params.optional() })),
})

const providerSchema = z
  .strictObject({
    schemaVersion: z.literal(PROVIDER_SCHEMA_VERSION),
    /** The backend's id, declared in the plugin's manifest. */
    id: z.string().regex(/^[a-z0-9-]+$/),
    note: z.string().optional(),
    /** The platform's own page of the account's requests, or the nearest to it: see `BackendCatalog.jobsUrl`. */
    jobsUrl: z.url({ protocol: /^https$/ }).optional(),
    /** The API's address, or one per region with the default first. */
    baseUrl: z.union([z.url(), z.record(z.string(), z.url())]),
    /** The credential that names the region, a key of `baseUrl`. */
    region: z.string().optional(),
    /** How a request signs in: a header or a query parameter, whose value is a template such as `Bearer {{credentials.apiKey}}`. */
    auth: z.union([z.strictObject({ header: z.string(), value: z.string() }), z.strictObject({ query: z.string(), value: z.string() })]),
    /** The currency of prices, costs and the balance: an ISO 4217 code or the provider's own unit. */
    currency: z.string().min(1),
    models: z.array(model).min(1),
    operations: z.record(z.string(), operation),
    errors: z
      .strictObject({
        /** Where an error answer says what went wrong, and its code; the first path with a value wins. */
        message: z.array(path).default([]),
        code: z.array(path).default([]),
        /** Codes that mean the provider's safety check refused the request, the account has no money left, or the key is wrong. */
        refused: z.array(z.string()).default([]),
        quota: z.array(z.string()).default([]),
        auth: z.array(z.string()).default([]),
      })
      .prefault({}),
    /**
     * Uploads an input file for its `.url`. The call sees it as `file` (with `.name` too); `url` is where the answer has the
     * address to use. With `put`, the answer instead has, at that path, an address the bytes are PUT to.
     */
    upload: z.strictObject({ call, url: path, put: path.optional() }).optional(),
    /** What is left on the account: `amount` times `rate`. An answer also says the platform takes the key. */
    balance: z.strictObject({ call, amount: path, rate: z.number().default(1) }).optional(),
    /**
     * For a platform that does not tell the balance: a call that spends nothing and is answered only for a key the
     * platform takes, such as its list of models.
     */
    keyCheck: call.optional(),
    /**
     * The statuses with which the balance call or the key check refuse the key itself, besides an answer with a code in
     * `errors.auth`. Any other 4xx there says nothing of the key. A platform whose 401 or 403 can also mean a key that
     * lacks a scope lists fewer; one that answers a malformed key with another status lists it.
     */
    keyRefused: z.array(z.number().int().min(400).max(499)).default([401, 403]),
  })
  .superRefine((d, ctx) => {
    for (const m of d.models) {
      for (const [capability, use] of Object.entries(m.uses))
        if (use && !d.operations[use.operation])
          ctx.addIssue({ code: 'custom', message: `model ${m.id} uses operation ${use.operation} for ${capability}, which is not defined` })
      const tier = unmappedTier(m)
      if (tier !== undefined)
        ctx.addIssue({
          code: 'custom',
          message: `model ${m.id} has tier ${tier}, which is no quality level: map it in levels to ${QUALITY_LEVEL_IDS.join(', ')}`,
        })
    }
  })

export type ProviderDefinition = z.output<typeof providerSchema>

type ProviderResult = { ok: true; definition: ProviderDefinition } | { ok: false; reason: string }

/** Validates a parsed provider definition; `params` words the reason for a model with `IN_ENGLISH`. */
export function readProvider(json: unknown, params?: z.core.ParseContext<z.core.$ZodIssue>): ProviderResult {
  const parsed = providerSchema.safeParse(json, params)
  return parsed.success ? { ok: true, definition: parsed.data } : { ok: false, reason: z.prettifyError(parsed.error) }
}
export type ProviderModel = ProviderDefinition['models'][number]
export type ProviderOperation = ProviderDefinition['operations'][string]
export type ProviderCall = ProviderOperation['submit']
export type ProviderPoll = NonNullable<ProviderOperation['poll']>
