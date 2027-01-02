import { z } from 'zod'
import type { FieldTitles } from '../issues'
import { fieldKey, fieldTypes } from './fields'
import { defineKind, iconOf } from './kind'

const { title, description } = fieldTypes.text.shape
const required = {
  /** Shown as the step's blocker while the field is empty, e.g. 尚未涂抹需要重绘的区域. */
  required: z.string().min(1).optional(),
}

/**
 * The plain field types from `fields.ts`, plus the ones only a step has. Defaults live in the contribution's
 * `defaults`, so each plain type drops its own. The last four each bind one of the app's overlay tools on the picture
 * (brush, lasso and object select; edge handles; crop frame; range on the video's scrubber): a plugin picks a tool by
 * declaring the field and never draws one of its own.
 */
export const stepFieldSchema = z.discriminatedUnion('type', [
  fieldTypes.text.omit({ default: true }).extend({
    placeholder: z.string().optional(),
    ...required,
    /**
     * For what a redraw through a mask is to draw: in place of the two above where the step's model takes no mask
     * (`ModelChoice.selection`). It paints what it reads into the selection, and the picture's own description would
     * put the whole scene there.
     */
    unmasked: z.strictObject({ placeholder: z.string().min(1), required: z.string().min(1) }).optional(),
  }),
  fieldTypes.number.omit({ default: true }).extend({
    format: z.enum(['plain', 'percent', 'signed', 'factor', 'seconds']).optional(),
    /** How far a redraw through a mask moves from what is there: not shown for a model that takes no mask (`ModelChoice.selection`). */
    strength: z.literal(true).optional(),
    /** How far a redraw through a mask fades into the picture past it (`RedrawRequest.feather`): not shown for such a model either. */
    feather: z.literal(true).optional(),
  }),
  fieldTypes.boolean.omit({ default: true }),
  // Number values too, so a step's settings can stay numbers where they are numbers, such as a rotation in degrees.
  fieldTypes.choice
    .omit({ default: true })
    .extend({ options: z.array(z.strictObject({ value: z.union([z.string().min(1), z.number()]), title })).min(1) }),
  /** An opaque sRGB colour, as #RRGGBB. */
  z.strictObject({ type: z.literal('color'), title, description }),
  z.strictObject({ type: z.literal('seed') }),
  /** How many variants a run makes; the user picks one. */
  z.strictObject({ type: z.literal('count'), title, description, max: z.int().min(1).max(8) }),
  /** A model offering `task`; the value '' leaves the choice to the app. */
  z.strictObject({ type: z.literal('model'), title, description, task: z.string().min(1) }),
  z.strictObject({ type: z.literal('mask'), title, description, ...required }),
  z.strictObject({ type: z.literal('pad'), title, description, ...required }),
  z.strictObject({ type: z.literal('crop'), title, description }),
  z.strictObject({ type: z.literal('trim'), title, description }),
])
export type StepField = z.infer<typeof stepFieldSchema>

const TOOLS = new Set<StepField['type']>(['mask', 'pad', 'crop', 'trim'])

/** A project asset: the SHA-256 of its bytes and its extension. */
const asset = z.string().regex(/^[0-9a-f]{64}\.(png|jpg|webp)$/)
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, '请用 #RRGGBB 格式填写颜色，例如 #336699')
const unit = z.number().min(0).max(1)
const side = z.int().min(0)

/** The value a setting of each field type holds. */
function valueSchema(field: StepField): z.ZodType {
  switch (field.type) {
    case 'text':
    case 'model':
      return z.string()
    case 'number': {
      let n = field.integer ? z.int() : z.number()
      if (field.min !== undefined) n = n.min(field.min)
      if (field.max !== undefined) n = n.max(field.max)
      return n
    }
    case 'boolean':
      return z.boolean()
    case 'choice':
      return z.literal(field.options.map((o) => o.value))
    case 'color':
      return color
    case 'seed':
      // null lets the engine pick one.
      return z
        .int()
        .min(0)
        .max(2 ** 32 - 1)
        .nullable()
    case 'count':
      return z.int().min(1).max(field.max)
    case 'mask':
      // A grayscale picture the size of the step's input: white is changed, black kept.
      return asset.nullable()
    case 'pad':
      // Pixels added on each side of the input.
      return z.strictObject({ left: side, top: side, right: side, bottom: side })
    case 'crop':
      // The part kept, as shares of the input's width and height; null keeps all of it.
      return z.strictObject({ x: unit, y: unit, w: unit, h: unit }).nullable()
    case 'trim':
      // Seconds into the video; null keeps all of it.
      return z
        .strictObject({ start: z.number().min(0), end: z.number().positive() })
        .refine((t) => t.start < t.end, '结束要晚于开始')
        .nullable()
  }
}

/** The app's own icons an edit step may name; the app draws each in its own style. */
export const STEP_ICONS = [
  'adjust',
  'crop',
  'cutout',
  'enlarge',
  'erase',
  'expand',
  'extend',
  'frames',
  'instruct',
  'redraw',
  'sound',
  'trim',
  'voice',
] as const

export type StepIcon = (typeof STEP_ICONS)[number]

/** Whether a step's `icon` names one of the app's icons rather than a file of the plugin. */
export const isStepIcon = (icon: string): icon is StepIcon => (STEP_ICONS as readonly string[]).includes(icon)

/**
 * What a step is for, in the order the editor's rail has the groups: change what is in the picture, reframe it, take
 * its parts apart, improve it, or move the camera and the light.
 */
export const STEP_GROUPS = ['change', 'frame', 'separate', 'improve', 'camera'] as const

export type StepGroup = (typeof STEP_GROUPS)[number]

export const editStepContributionSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z][a-z0-9-]*$/, 'a step id is lower case letters, digits and dashes, starting with a letter'),
    /** Chinese, shown on the step's card. */
    name: z.string().min(1),
    /** Chinese, the tool's hint on hover. */
    description: z.string().optional(),
    /** Over its name in the editor's rail: one of STEP_ICONS, or an SVG or PNG file named from the plugin folder. */
    icon: iconOf(STEP_ICONS).optional(),
    /** Where in the rail it stands; one without a group is listed under the rail's 更多. */
    group: z.enum(STEP_GROUPS).optional(),
    /** Its place in the group: lower comes first; steps without one follow. */
    order: z.number().optional(),
    /** Chinese, the word on the button that runs it, such as 重绘 for 局部重绘; its name when absent. */
    verb: z.string().min(1).optional(),
    /**
     * Offered for no new step, by the rail or to the agent, as others have taken its place. The steps that have it keep
     * their name and settings, and run as before.
     */
    retired: z.literal(true).optional(),
    /** Its colour. The app tells steps apart by picture and name, and draws none. */
    hue: z.int().min(0).max(359),
    /** The version of its settings; a runner whose settings change bumps it and migrates older ones. */
    version: z.int().min(1),
    /** What it edits. */
    media: z.array(z.enum(['image', 'video'])).min(1),
    /** Engine tasks a ready backend must offer before it can run, e.g. remove-background. */
    needs: z.array(z.string().min(1)).default([]),
    settings: z.record(fieldKey, stepFieldSchema),
    /** What a new step starts with: a value for every field, which its field accepts. */
    defaults: z.record(z.string(), z.json()),
    /** A named export of the plugin's UI module that draws the step's panel; without it, the app makes one from `settings`. */
    panel: z.string().min(1).optional(),
    /** English, for the agent's tools. */
    agent: z.strictObject({ description: z.string().min(1) }).optional(),
  })
  .superRefine((c, ctx) => {
    const tools = Object.entries(c.settings).filter(([, f]) => TOOLS.has(f.type))
    if (tools.length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['settings'],
        message: `a step binds one overlay tool at most, this one ${tools.map(([key, f]) => `${key} (${f.type})`).join(', ')}`,
      })
    }
    for (const [key, f] of tools) {
      if (f.type === 'trim' && !c.media.includes('video')) {
        ctx.addIssue({ code: 'custom', path: ['settings', key], message: 'a trim range needs a step that takes video' })
      }
    }
    for (const key of Object.keys(c.settings)) {
      if (!(key in c.defaults)) ctx.addIssue({ code: 'custom', path: ['defaults', key], message: `no default for ${key}` })
    }
    const checked = settingsSchema(c).safeParse(c.defaults)
    for (const issue of checked.error?.issues ?? []) {
      // A missing key is reported above in words of its own.
      if (issue.path.length === 1 && !(String(issue.path[0]) in c.defaults)) continue
      ctx.addIssue({ code: 'custom', path: ['defaults', ...issue.path], message: issue.message })
    }
  })
export type EditStepContribution = z.infer<typeof editStepContributionSchema>

/** The edit steps a plugin offers, each run by the runner its host code registers under the same id. */
export const editSteps = defineKind({
  schema: z
    .array(editStepContributionSchema)
    .refine((list) => new Set(list.map((s) => s.id)).size === list.length, 'each edit step needs an id of its own'),
  entries: (list) => list.map(({ id, ...data }) => ({ id, data })),
})

/** How a stored step names its kind: the plugin's id and the step's. */
export const stepKind = (plugin: string, id: string): string => `${plugin}:${id}`

/** The settings a step of `c` holds: a valid value for each of its fields and nothing else. */
export function settingsSchema(c: Pick<EditStepContribution, 'settings'>): z.ZodType<Record<string, unknown>> {
  return z.strictObject(Object.fromEntries(Object.entries(c.settings).map(([key, f]) => [key, valueSchema(f)])))
}

/** The parts of the values that hold several numbers, by the words the step's panel uses for them. */
const PART_TITLES: Partial<Record<StepField['type'], FieldTitles>> = {
  pad: { left: '左', top: '上', right: '右', bottom: '下' },
  crop: { x: '左', y: '上', w: '宽', h: '高' },
  trim: { start: '开始', end: '结束' },
}

/**
 * What people call each setting of `c` and the parts of its value, for `explainIssues`: its title, and the app's own
 * name for the seed, which has none.
 */
export const stepTitles = (c: Pick<EditStepContribution, 'settings'>): FieldTitles =>
  Object.fromEntries(
    Object.entries(c.settings).map(([key, f]) => {
      const title = 'title' in f ? f.title : '种子'
      const parts = PART_TITLES[f.type]
      return [key, parts ? { title, fields: parts } : title]
    }),
  )

/**
 * The `required` text of the first field, in declaration order, left empty in `settings`; null when none is. `unmasked`
 * when its model takes no mask, which needs words of the step's own.
 */
export function fieldBlocker(
  c: Pick<EditStepContribution, 'settings'>,
  settings: Record<string, unknown>,
  unmasked = false,
): string | null {
  for (const [key, f] of Object.entries(c.settings)) {
    const required = (unmasked && f.type === 'text' && f.unmasked?.required) || ('required' in f && f.required)
    if (!required) continue
    const v = settings[key]
    const empty =
      f.type === 'text'
        ? typeof v !== 'string' || !v.trim()
        : f.type === 'pad'
          ? !v || Object.values(v as Record<string, number>).every((n) => n === 0)
          : v == null
    if (empty) return required
  }
  return null
}

/** The keys of settings that hold a project asset, which the app keeps with the project and leaves out of recipe files. */
export const assetFields = (c: Pick<EditStepContribution, 'settings'>): string[] =>
  Object.entries(c.settings)
    .filter(([, f]) => f.type === 'mask')
    .map(([key]) => key)
