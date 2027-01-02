/**
 * The 模型库 as a page searches it: one model per set of weights the library holds, with every place it is and every
 * backend that offers it, one per model still downloading into the library, and one per model of each platform the
 * person has a key for. The whole of it is filtered, counted and sorted here, so no search is cut short to what a page
 * was sent.
 */
import { sep } from 'node:path'
import type { Capability, Choice, LibraryState, ModelKind } from '@picreation/plugin-api'
import type { Part } from './classify'
import type { About } from './modelLibrary'
import type { BackendInfo, BackendModel, EnvInfo } from './shared/api'
import {
  FACETS,
  type Facet,
  type LibraryModel,
  type MissingPart,
  type ModelFolder,
  type ModelState,
  type ModelsPage,
  type ModelSearch,
  type ModelUpdate,
  creativeTags,
  entryOf,
  listedCloudModels,
  pathsOf,
  type LibraryEntry,
} from './shared/models'
import { modelStanding, type Standing } from './shared/standing'

/** What the 模型库 is made from: the library, the backends, the downloads under way and the sites' newer versions. */
export interface Holdings {
  entries: LibraryEntry[]
  about(id: string): About
  info: BackendInfo
  /** The backends' libraries, whose downloads may fetch a part a model lacks. */
  libraries: [string, LibraryState][]
  incoming: { path: string; name: string; kind?: ModelKind; bytes: number; size?: number }[]
  updates: Record<string, ModelUpdate>
}

const VIDEO: Capability[] = ['text-to-video', 'image-to-video']
/** What a platform's model must do to be a base model: make a picture. One that only serves an edit step is another kind. */
const PICTURES: Capability[] = ['text-to-image', 'image-to-image', 'inpaint', 'outpaint', 'instruct-edit']
const unique = <T>(values: T[]) => [...new Set(values)]
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
const inside = (path: string, dir: string) => path === dir || path.startsWith(dir + sep)

/** The marks every model carries, from what the library keeps of it. */
const marked = ({ favourite, used, added, type }: About) => ({
  favourite: favourite === true,
  ...(used === undefined ? {} : { used }),
  ...(added === undefined ? {} : { added }),
  ...(type ? { type } : {}),
})

function editors(models: BackendModel[]) {
  if (!models.some((m) => m.creative)) return {}
  return { creativeTags: unique(models.flatMap((m) => (m.creative ? creativeTags(m.creative) : []))) }
}

export function libraryModels(h: Holdings): LibraryModel[] {
  const { info } = h
  const offering = (id: string) => {
    // A backend's model is listed by the entry of its file, whether the backend names its path or only its name; an
    // add-on may still go by the backend's own id, with the path or the name of its file beside it.
    const has = (c: Choice) => c.id === id || entryOf(c, h.entries)?.id === id
    const models = info.models.filter((m) => m.id === id)
    const withAddOns = info.backends.filter((b) => [...b.offers.loras, ...b.offers.vaes, ...b.offers.controls].some(has))
    const short = models.every((m) => m.unfit !== undefined || m.lacking?.length) ? models.find((m) => m.unfit === undefined) : undefined
    const what = short?.lacking ?? []
    return {
      runsOn: unique([...models.map((m) => m.backend), ...withAddOns.map((b) => b.id)]),
      capabilities: unique(models.flatMap((m) => m.capabilities)),
      ...editors(models),
      ...(models[0]?.unfit !== undefined && models.every((m) => m.unfit !== undefined) ? { unfit: models[0].unfit } : {}),
      ...(what.length ? { lacking: { count: what.length, why: short?.note ?? `缺少 ${what.join('、')}` } } : {}),
    }
  }
  // Which family a text encoder or a VAE is for cannot be told from its tensors, so one of the kind counts unless it
  // names another family: a VAE's family is known only where a plugin or the person said it.
  const holds = (part: Part, family: string | undefined) =>
    h.entries.some(
      (e) => e.kind === part && !h.about(e.id).incomplete && (part === 'text-encoder' || !e.architecture || e.architecture === family),
    )
  // Only the backends that run the model: another's part may not load with it. Which family a part is for, a backend's
  // library does not say.
  const offers = (part: Part, runsOn: string[]): MissingPart['offers'] =>
    h.libraries
      .filter(([backend]) => runsOn.includes(backend))
      .flatMap(([backend, state]) =>
        state.items
          .filter((i) => i.kind === part && i.state === 'available')
          .map((i) => ({ backend, item: i.id, name: i.name, ...(i.size === undefined ? {} : { size: i.size }) })),
      )
  // A file coming into a model folder is a download of that model, as the parts of a bundle come one by one.
  const into = (locations: string[]) => h.incoming.filter((d) => locations.some((l) => inside(d.path, l)))

  const local = h.entries.map((entry): LibraryModel => {
    const about = h.about(entry.id)
    const locations = pathsOf(entry)
    const machines = [
      ...(entry.path === undefined ? [] : [{ machine: null, present: true }]),
      ...Object.entries(entry.machines ?? {}).map(([machine, { present }]) => ({ machine, present })),
    ]
    const parts = into(locations)
    const sizes = parts.flatMap((d) => (d.size === undefined ? [] : [d.size]))
    const download = parts.length
      ? { bytes: sum(parts.map((d) => d.bytes)), ...(sizes.length === parts.length ? { size: sum(sizes) } : {}) }
      : undefined
    const offered = offering(entry.id)
    // What a file holds says nothing once the person called it a LoRA or a ControlNet.
    const lacks = entry.kind === 'model' || entry.kind === 'video' ? (about.lacks ?? []) : []
    const missing = lacks.filter((p) => !holds(p, entry.architecture)).map((kind) => ({ kind, offers: offers(kind, offered.runsOn) }))
    const update = h.updates[entry.id]
    // A bundle that lost the part its family is told by is unrecognised only for what it lacks.
    const state: ModelState = download
      ? 'downloading'
      : about.identifying
        ? 'identifying'
        : about.incomplete
          ? 'incomplete'
          : entry.kind === 'other' && !entry.architecture
            ? 'unrecognised'
            : missing.length
              ? 'partial'
              : update
                ? 'update'
                : 'ready'
    return {
      id: entry.id,
      name: entry.card.name,
      kind: entry.kind,
      ...(entry.architecture ? { architecture: entry.architecture } : {}),
      state,
      source: entry.downloaded ? 'downloaded' : entry.source.tool ? 'shared' : 'imported',
      locations,
      machines,
      size: entry.size,
      ...offered,
      ...(missing.length ? { missing } : {}),
      ...(download ? { progress: download } : {}),
      ...(update ? { update } : {}),
      ...marked(about),
      entry,
    }
  })

  const listed = local.flatMap((m) => m.locations)
  const coming = h.incoming
    .filter((d) => !listed.some((l) => inside(d.path, l)))
    .map((d): LibraryModel => ({
      id: `download:${d.path}`,
      name: d.name,
      kind: d.kind ?? 'other',
      state: 'downloading',
      source: 'downloaded',
      locations: [d.path],
      machines: [],
      size: d.size ?? 0,
      runsOn: [],
      capabilities: [],
      progress: { bytes: d.bytes, ...(d.size === undefined ? {} : { size: d.size }) },
      favourite: false,
    }))

  // A platform's model goes by its 模型库 id in the backends' catalogs too, one id for the platforms that offer one model.
  const offered = Map.groupBy(listedCloudModels(info), (m) => m.id)
  const cloud = [...offered].map(([id, offers]): LibraryModel => {
    // A group has one model at least.
    const m = offers[0]!
    const capabilities = unique(offers.flatMap((o) => o.capabilities))
    return {
      id,
      name: m.name,
      kind: capabilities.some((c) => VIDEO.includes(c)) ? 'video' : capabilities.some((c) => PICTURES.includes(c)) ? 'model' : 'other',
      ...(m.family ? { architecture: m.family } : {}),
      state: 'ready',
      source: 'cloud',
      locations: [],
      machines: [],
      size: 0,
      runsOn: offers.map((o) => o.backend),
      capabilities,
      ...editors(offers),
      platforms: offers.map((o) => ({
        backend: o.backend,
        ...(o.prices ? { prices: o.prices } : {}),
        ...(o.seconds ? { seconds: o.seconds } : {}),
      })),
      ...marked(h.about(id)),
    }
  })
  return [...local, ...coming, ...cloud]
}

/** A model's values for a facet: what its chips count it under, its state as it `stands`. */
function valuesOf(m: LibraryModel, facet: Facet, stands: Standing): string[] {
  switch (facet) {
    case 'kind':
      return [m.kind]
    case 'base':
      return m.architecture ? [m.architecture] : []
    case 'makes':
      return m.creativeTags ? [...m.capabilities, ...m.creativeTags] : m.capabilities
    case 'runsOn':
      return m.runsOn
    case 'source':
      return [m.source]
    case 'state':
      return [stands]
    case 'licence':
      return m.entry?.card.licence ? [m.entry.card.licence] : []
    case 'favourite':
      return m.favourite ? ['yes'] : []
  }
}

const SORTS: Record<ModelSearch['sort'], (a: LibraryModel, b: LibraryModel) => number> = {
  name: () => 0,
  size: (a, b) => b.size - a.size,
  used: (a, b) => (b.used ?? -1) - (a.used ?? -1),
  added: (a, b) => (b.added ?? -1) - (a.added ?? -1),
}

const orderBy = (sort: ModelSearch['sort']) => (a: LibraryModel, b: LibraryModel) => SORTS[sort](a, b) || a.name.localeCompare(b.name)

/**
 * The page of `models` that `query` asks for, how many match in all, and the count of every facet value. A facet's
 * counts leave out what is asked of that facet itself, so its other chips say what choosing them instead would give.
 * A model's state is how it stands with the backends of `info` and the Python environments `envs`, as its card says it.
 * Disk use is of the whole library, whatever is asked.
 */
export function queryModels(
  models: LibraryModel[],
  query: ModelSearch,
  folders: ModelFolder[],
  info: Pick<BackendInfo, 'backends'>,
  envs: readonly Pick<EnvInfo, 'plugin' | 'backend' | 'state'>[],
): ModelsPage {
  const candidates = query.id === undefined ? models : models.filter((m) => m.id === query.id)
  const words = query.text.toLocaleLowerCase().split(/\s+/).filter(Boolean)
  const text = (m: LibraryModel) =>
    [m.name, ...(m.entry?.card.triggerWords ?? []), m.entry?.card.notes ?? ''].join('\n').toLocaleLowerCase()
  const found = words.length ? candidates.filter((m) => words.every((w) => text(m).includes(w))) : candidates
  const stands = new Map(found.map((m) => [m, modelStanding(m, info, envs).state]))
  const values = (m: LibraryModel, facet: Facet) => valuesOf(m, facet, stands.get(m) ?? m.state)
  const asked = FACETS.filter((f) => query.facets[f]?.length)
  const passes = (m: LibraryModel, facet: Facet) => values(m, facet).some((v) => query.facets[facet]!.includes(v))
  const matching = found.filter((m) => asked.every((f) => passes(m, f)))

  const facets = Object.fromEntries(
    FACETS.map((facet) => {
      const counts: Record<string, number> = {}
      for (const m of found) {
        if (!asked.every((f) => f === facet || passes(m, f))) continue
        for (const value of values(m, facet)) counts[value] = (counts[value] ?? 0) + 1
      }
      return [facet, counts]
    }),
  ) as ModelsPage['facets']

  const sorted = matching.sort(orderBy(query.sort))

  // The longest first, so a folder imported inside another counts as itself.
  const roots = folders.map((f) => f.path).sort((a, b) => b.length - a.length)
  const disk: ModelsPage['disk'] = { kinds: {}, folders: {} }
  for (const m of models) {
    if (!m.entry) continue
    for (const location of m.locations) {
      disk.kinds[m.kind] = (disk.kinds[m.kind] ?? 0) + m.size
      const root = roots.find((r) => inside(location, r))
      if (root) disk.folders[root] = (disk.folders[root] ?? 0) + m.size
    }
  }
  return { models: sorted.slice(query.offset, query.offset + query.limit), total: matching.length, facets, disk }
}

/** The server owner's platform models are personal; only the worker knows the files, their stars and disk use. */
export async function serverModels(
  query: ModelSearch,
  here: (query: ModelSearch) => Promise<ModelsPage> | ModelsPage,
  worker: (query: ModelSearch) => Promise<ModelsPage>,
): Promise<ModelsPage> {
  const { facets, offset, limit } = query
  const sources = facets.source
  const platforms = !sources?.length || sources.includes('cloud')
  const files = sources?.length ? sources.filter((s) => s !== 'cloud') : ['downloaded', 'shared', 'imported']
  // Local only: the platform catalog is already in memory. A file can move down at most one row per matching platform model.
  const own = await here({ ...query, facets: { ...facets, source: ['cloud'] }, offset: 0, limit: platforms ? offset + limit : 1 })
  const start = platforms ? Math.max(0, offset - own.total) : offset
  const needed = files.length ? offset - start + limit : 1
  const read = (skip: number) =>
    worker({ ...query, facets: { ...facets, source: files }, offset: start + skip, limit: Math.min(1000, needed - skip) })
  const machine = await read(0)
  // Source counts alone ignore the source filter. Take each from the side that owns it.
  const { cloud: _, ...counts } = machine.facets.source
  const cloud = own.facets.source['cloud']
  if (cloud) counts['cloud'] = cloud
  machine.facets.source = counts
  if (!platforms) return machine
  if (!files.length) return { ...own, models: own.models.slice(offset), facets: { ...own.facets, source: counts }, disk: machine.disk }
  for (const facet of FACETS) {
    if (facet === 'source') continue
    const combined = machine.facets[facet]
    for (const [key, n] of Object.entries(own.facets[facet])) combined[key] = (combined[key] ?? 0) + n
  }
  if (!own.total) return machine
  const rows = machine.models
  while (rows.length < needed && start + rows.length < machine.total) {
    const next = await read(rows.length)
    if (!next.models.length) break
    rows.push(...next.models)
  }
  const models = rows
    .concat(own.models)
    .sort(orderBy(query.sort))
    .slice(offset - start, needed)
  return { ...machine, models, total: machine.total + own.total }
}
