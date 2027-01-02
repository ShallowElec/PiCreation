/**
 * Edit steps as project format 3 and recipe files of version 1 kept them, and back. Then the app had four kinds of its
 * own, each step holding its settings beside its id (`{ id, on, kind: 'upscale', factor, strength, seed }`) and each
 * output what it was made with as `made.edit` (the same without id and on). They are now the steps of the built-in
 * plugin picreation.steps-basic at settings version 1, with the same settings, so a picture that was current stays
 * current. Its inpaint step has since gained `count`, the variants a run makes, which those files never held: one; and
 * at version 2 inpaint and outpaint have a model and both a count, which the plugin itself adds to version 1; at version 3 inpaint has the
 * width its edge fades over, none before.
 */
type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

const BASIC = 'picreation.steps-basic'
const KINDS = ['inpaint', 'outpaint', 'upscale', 'adjust']
const COUNT = 1

/** An old edit (`{ kind, ...settings }`) as a step's call, or null when it is not one of the four kinds. */
function callFrom(edit: Json): Json | null {
  const { kind, ...settings } = edit
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return null
  return { kind: `${BASIC}:${kind}`, version: 1, settings: kind === 'inpaint' ? { ...settings, count: COUNT } : settings }
}

/** A step as format 3 kept it, in the current shape; anything else is left for the schema to judge. */
export function migrateStep(step: unknown): unknown {
  if (!isObject(step)) return step
  const { id, on, ...edit } = step
  const call = callFrom(edit)
  return call ? { id, on, ...call } : step
}

/** A step's output as format 3 kept it, in the current shape: what it was made with under `step`, not `edit`. */
export function migrateOutput(output: unknown): unknown {
  if (!isObject(output) || !isObject(output['made']) || !isObject(output['made']['edit'])) return output
  const { edit, ...made } = output['made']
  const call = callFrom(edit)
  return call ? { ...output, made: { ...made, step: call } } : output
}

/** A step's call as an old edit, or null for one format 3 has no kind for: another plugin's, or a later version. */
function editFrom(call: Json, lose: (what: string) => void): Json | null {
  const { kind, version, settings } = call
  const [plugin, step] = typeof kind === 'string' ? kind.split(':') : []
  if (plugin !== BASIC || !step || !KINDS.includes(step) || !isObject(settings)) return null
  const last = { inpaint: 3, outpaint: 2 }[step] ?? 1
  if (typeof version !== 'number' || version > last) return null
  const { count = COUNT, model = '', feather = 0, ...rest } = settings
  if (count !== COUNT) lose('个编辑步骤的数量')
  if (model !== '') lose('个编辑步骤的模型')
  if (feather !== 0) lose('个编辑步骤的边缘过渡')
  return { kind: step, ...rest }
}

/**
 * The steps and outputs of a picture as format 3 can hold them. A step of another kind has no place there and goes,
 * with its output, and so do a video output, which only such a step makes, and the variants of a run.
 */
export function oldSteps(params: Json, lose: (what: string) => void): Json {
  const next = { ...params }
  if (Array.isArray(params['steps'])) {
    next['steps'] = params['steps'].flatMap((s: unknown) => {
      const edit = isObject(s) && editFrom(s, lose)
      if (!edit || !isObject(s)) {
        lose('个其他插件的编辑步骤')
        return []
      }
      return [{ id: s['id'], on: s['on'], ...edit }]
    })
  }
  if (isObject(params['outputs'])) {
    next['outputs'] = Object.fromEntries(
      Object.entries(params['outputs']).flatMap(([id, o]) => {
        const made = isObject(o) && isObject(o['made']) ? o['made'] : null
        const edit = made && isObject(made['step']) ? editFrom(made['step'], () => {}) : null
        // An output whose step went is not lost on its own: it was the step's.
        if (!made || !edit || !isObject(o) || o['kind'] !== undefined) return []
        const { variants, ...output } = o
        if (variants !== undefined) lose('个编辑结果的其他变体')
        const { step: _step, ...rest } = made
        return [[id, { ...output, made: { ...rest, edit } }]]
      }),
    )
  }
  return next
}
