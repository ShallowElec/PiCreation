/**
 * The project file's format, and how an older one becomes the current one. Each change to what project.json holds
 * gets the next number and a step from the one before; opening runs every step from the file's number up. A file of a
 * later number than this app knows is refused: its meaning cannot be guessed, and saving it would lose what is new.
 */

/** The format this app writes. */
export const FORMAT = 3

/** project.json as read, before it is checked against the current format. */
export interface RawProject {
  version: number
  /** The app version that last wrote the file; absent before format 2. */
  app?: string
  [key: string]: unknown
}

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Format 1 → 2: recipes follow MOSS-Image's engine (no CLIP skip; shift; the layout input's settings; '' for the model's own VAE). */
function recipeTo2(recipe: unknown): unknown {
  if (!isObject(recipe)) return recipe
  const { clipSkip: _dropped, ...rest } = recipe
  return {
    ...rest,
    vae: rest['vae'] === 'auto' ? '' : (rest['vae'] ?? ''),
    shift: rest['shift'] ?? 5,
    control: rest['control'] ?? { adapter: '', kind: 'depth', strength: 1, start: 0, end: 1 },
  }
}

const steps: Record<number, (file: Json) => Json> = {
  1: (file) => {
    const document = isObject(file['document']) ? file['document'] : {}
    const nodes = isObject(document['nodes']) ? document['nodes'] : {}
    const migrated = Object.fromEntries(
      Object.entries(nodes).map(([id, node]) => {
        if (!isObject(node) || node['type'] !== 'image' || !isObject(node['params'])) return [id, node]
        const params = node['params']
        // The recipe each result was made from changes the same way, so a picture up to date stays up to date.
        const results = Array.isArray(params['results'])
          ? params['results'].map((r: unknown) =>
              isObject(r) && isObject(r['made']) ? { ...r, made: { ...r['made'], recipe: recipeTo2(r['made']['recipe']) } } : r,
            )
          : params['results']
        return [id, { ...node, params: { ...params, recipe: params['recipe'] === null ? null : recipeTo2(params['recipe']), results } }]
      }),
    )
    return { ...file, version: 2, document: { ...document, nodes: migrated } }
  },
  // Format 3 adds videos and sound: a recipe's output, duration and frame rate, and a result's kind, poster and cost.
  // What format 2 holds reads as pictures by those fields' defaults; the new number keeps an older app from opening,
  // and saving away, a project with videos in it.
  2: (file) => ({ ...file, version: 3 }),
}

/** Brings a project file up to the current format, or refuses one written by a later app. */
export function migrate(file: RawProject): RawProject {
  if (file.version > FORMAT) {
    throw new Error(
      `这个项目是${file.app ? ` PiCreation ${file.app} ` : '更新的 PiCreation '}保存的（格式 ${file.version}），这个版本只认得到格式 ${FORMAT}。请先更新 PiCreation。`,
    )
  }
  let current: Json = file
  for (let version = file.version; version < FORMAT; version++) {
    const step = steps[version]
    if (!step) throw new Error(`no way from project format ${version} to ${version + 1}`)
    current = step(current)
  }
  return current as RawProject
}
