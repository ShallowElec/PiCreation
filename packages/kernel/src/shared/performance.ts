/** What an engine actually timed. Model identity and performance evidence never change where a recipe runs. */
import type { EngineBenchmark, EngineVariant, LibraryItem, ModelChoice } from '@picreation/plugin-api'
import { qualityLevel } from '@picreation/plugin-api/quality'
import { z } from 'zod'
import type { BackendInfo, BackendModel, BackendSummary } from './api'
import type { Recipe } from './image'
import { refHash } from './models'
import { placeBlocker } from './standing'

type Devices = readonly { name: string; totalBytes: number }[]
const positive = z.int().positive()
const task = z.strictObject({
  output: z.enum(['image', 'video', 'audio']),
  width: positive,
  height: positive,
  steps: positive,
  tier: z.string().max(128),
  frames: positive.optional(),
  fps: positive.optional(),
  inputs: z.int().nonnegative(),
  mode: z.string().regex(/^(?:(?:init|reference|control|first|last)(?:,(?:init|reference|control|first|last))*)?$/),
  settings: z.string().regex(/^(?:custom:)?-?\d{1,10}$/),
})
export type Workload = z.infer<typeof task>

export const runSampleSchema = z.strictObject({
  at: z.int().nonnegative(),
  model: z.string(),
  name: z.string(),
  build: z.string(),
  gpu: z.string(),
  totalBytes: positive,
  work: task,
  seconds: z.number().positive(),
  peakBytes: positive.optional(),
})
export type RunSample = z.infer<typeof runSampleSchema>

/** A per-request comparison key, not a copy of the recipe. In particular, never save plugin field text or file paths. */
export function workload(r: Recipe, inputs: readonly { role: string }[]): Workload {
  const mode = inputs
    .map((i) => i.role)
    .sort()
    .join(',')
  const studio = r.creation?.studio
  const extra = !!(studio || r.loras.length || r.vae || mode.includes('control') || (r.plugins && Object.keys(r.plugins).length))
  const key = JSON.stringify([
    r.sampler,
    r.scheduler,
    r.cfg,
    r.shift,
    r.loras,
    r.vae,
    r.plugins,
    mode.includes('control') && r.control,
    mode.includes('init') && r.strength,
    ...(studio
      ? [
          studio.spec.kind,
          'layers' in studio.spec && studio.spec.layers,
          'resolution' in studio.spec && studio.spec.resolution,
          ...('mode' in studio.spec ? [studio.spec.mode] : []),
          ...(studio.spec.kind === 'retype' ? [studio.spec.edits.length, studio.spec.verify, studio.spec.repairs] : []),
          ...(studio.spec.kind === 'colorize' ? [studio.spec.closeGaps, studio.spec.propagate] : []),
          ...(studio.spec.kind === 'separate' ? [studio.spec.visual] : []),
          ...(studio.spec.kind === 'pins' ? [studio.spec.points.length] : []),
          ...(studio.spec.kind === 'ink' ? [studio.spec.style] : []),
          ...(studio.spec.kind === 'clean' ? [studio.spec.scale, studio.spec.window] : []),
          ...(studio.spec.kind === 'tween' ? [studio.spec.count] : []),
          ...(studio.spec.kind === 'keyer' ? [studio.spec.lowMemory, studio.spec.hint] : []),
          ...(studio.spec.kind === 'grade' ? [!!studio.spec.lut] : []),
          ...(studio.spec.kind === 'vector' ? [!!studio.spec.art] : []),
          ...(studio.spec.kind === 'manga' ? [studio.spec.ocr, studio.spec.names.length] : []),
          ...(studio.spec.kind === 'model3d' ? [studio.spec.resolution, studio.spec.texture, studio.spec.background] : []),
          ...(studio.spec.kind === 'scene3d'
            ? [
                studio.spec.objects.length,
                studio.spec.lights.length,
                studio.spec.objects.some((o) => o.rig),
                studio.spec.objects.some((o) => o.rig?.motion !== undefined),
              ]
            : []),
          ...(studio.spec.kind === 'voice' ? [studio.spec.language, r.prompt.length] : []),
          studio.media.map((m) => [m.kind, m.width, m.height, m.fps, m.duration]),
        ]
      : []),
  ])
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash, 31) + key.charCodeAt(i)
  return {
    output: r.output,
    width: r.width,
    height: r.height,
    steps: r.steps,
    tier: r.tier,
    ...(r.output === 'image' ? {} : { frames: Math.round(r.fps * r.duration), fps: r.fps }),
    inputs: studio?.media.length ?? inputs.length,
    mode,
    settings: `${extra ? 'custom:' : ''}${hash | 0}`,
  }
}

/** A laptop GPU and a desktop GPU of the same series are not interchangeable. */
const chip = (name: string) =>
  name
    .toLowerCase()
    .replace(/^(nvidia |amd )?(geforce |radeon )?/, '')
    .replace(/\s+/g, '')

export function sameDevice(record: EngineBenchmark | RunSample, devices: Devices): boolean {
  const [gpu] = devices
  if (!gpu || devices.length !== 1 || !record.gpu || chip(record.gpu) !== chip(gpu.name)) return false
  return 'totalBytes' in record
    ? record.totalBytes === gpu.totalBytes
    : record.vramGiB === undefined || record.vramGiB === Math.round(gpu.totalBytes / 2 ** 30)
}

export interface EnginePerformance {
  variant?: EngineVariant
  source?: 'local' | EngineBenchmark['source']
  benchmark?: EngineBenchmark
  /** Matching published reference alongside a local result. Never fills in that result's missing peak. */
  published?: EngineBenchmark
  samples?: number
  seconds?: number
  peakBytes?: number
  fastest?: true
  economical?: true
  recommended?: true
  reason?: string
}

/** The hash, if supplied, must agree; a familiar display name or a family is not evidence of a revision. */
function matches(v: EngineVariant, m: ModelChoice): boolean {
  const hash = m.sha256 ?? refHash(m.id)
  return v.sha256 && hash ? hash === v.sha256 : v.model === m.id
}

const sameTask = (a: Workload | EngineBenchmark, b: Workload | EngineBenchmark) =>
  a.output === b.output &&
  a.width === b.width &&
  a.height === b.height &&
  a.steps === b.steps &&
  a.frames === b.frames &&
  a.fps === b.fps &&
  a.inputs === b.inputs &&
  a.tier === b.tier

function published(v: EngineVariant, devices: Devices, w: Workload, version?: string): EngineBenchmark | undefined {
  if (w.settings.startsWith('custom:') || w.mode.split(',').some((i) => i && i !== 'reference')) return
  const fits = (t: EngineBenchmark) =>
    t.phase === 'total' && sameTask(t, w) && sameDevice(t, devices) && (!t.version || t.version === version)
  return v.benchmarks?.find((t) => t.source === 'standard' && fits(t)) ?? v.benchmarks?.find(fits)
}

type Runtime = Pick<BackendSummary, 'build' | 'engine' | 'variants' | 'history'>

/** The kernel's check and the menu use exactly the same evidence, before falling back to generic backend hints. */
export function measured(runtime: Runtime, model: ModelChoice, devices: Devices, work?: Workload): EnginePerformance {
  const variant = runtime.variants?.find((v) => matches(v, model))
  const result: EnginePerformance = variant ? { variant } : {}
  if (!work || model.processorOnly) return result
  const times: number[] = []
  for (const sample of runtime.history ?? []) {
    if (sample.model !== model.id || sample.build !== runtime.build || !sameDevice(sample, devices)) continue
    const w = sample.work
    if (!sameTask(w, work) || w.settings !== work.settings || w.mode !== work.mode) continue
    times.push(sample.seconds)
    if (sample.peakBytes) result.peakBytes = Math.max(result.peakBytes ?? 0, sample.peakBytes)
  }
  if (times.length) {
    times.sort((a, b) => a - b)
    const mid = Math.floor(times.length / 2)
    result.seconds = times.length % 2 ? times[mid]! : (times[mid - 1]! + times[mid]!) / 2
    result.samples = times.length
    result.source = 'local'
  }
  if (variant) {
    const t = published(variant, devices, work, runtime.engine?.version)
    if (t && times.length) result.published = t
    else if (t) {
      result.benchmark = t
      result.seconds = t.seconds
      result.source = t.source
      if (t.peakBytes) result.peakBytes = t.peakBytes
    }
  }
  return result
}

/** No winner for missing evidence, a tie or a field of mixed sources. */
function winner(rows: EnginePerformance[], by: 'seconds' | 'peakBytes') {
  if (rows.length < 2 || rows.some((r) => r[by] === undefined)) return
  const least = Math.min(...rows.map((r) => r[by]!))
  const best = rows.filter((r) => r[by] === least)
  return best.length === 1 ? best[0] : undefined
}

const here = (b: BackendSummary) => b.local && !b.cloud && b.machine === undefined && !b.billed && !b.library?.unsupported

/** One exact file or a declared revision and precision. The same short name on two servers is not an identity. */
function rank(choices: { model: BackendModel; row: EnginePerformance }[], work?: Workload) {
  const first = choices[0]
  if (!first) return
  if (choices.length === 1) {
    first.row.recommended = true
    first.row.reason = '本机可直接运行'
    return
  }
  const a = first.row
  if (!work || !a.source) return
  const hash = first.model.sha256 ?? refHash(first.model.id)
  if (!hash && !a.variant) return
  const quality = qualityLevel(work.tier, first.model)
  for (const { model, row } of choices) {
    // Workflows may ignore the step count or fix a sampler, even on the same card.
    if (model.fixed || (model.takes && (!model.takes.includes('steps') || !model.takes.includes('size')))) return
    const other = model.sha256 ?? refHash(model.id)
    if (other !== hash && (!a.variant || (hash && other))) return
    if (row.variant?.precision !== a.variant?.precision || row.variant?.revision !== a.variant?.revision) return
    if (qualityLevel(work.tier, model) !== quality || row.source !== a.source) return
    if (
      a.source !== 'local' &&
      (row.benchmark?.url !== a.benchmark?.url ||
        row.benchmark?.os !== a.benchmark?.os ||
        row.benchmark?.vramGiB !== a.benchmark?.vramGiB ||
        row.benchmark?.ramGiB !== a.benchmark?.ramGiB)
    )
      return
  }
  const rows = choices.map((c) => c.row)
  const fastest = winner(rows, 'seconds')
  if (fastest) {
    fastest.fastest = true
    fastest.recommended = true
    fastest.reason = a.source === 'local' ? '本机同条件用时最短' : '同条件测试用时最短'
  }
  const economical = winner(rows, 'peakBytes')
  if (economical) economical.economical = true
}

export function compareEngines(
  info: BackendInfo,
  model: string,
  devices: Devices,
  work?: Workload,
  blocked?: (backend: string) => boolean,
): Map<string, EnginePerformance> {
  const results = new Map<string, EnginePerformance>()
  const choices: { model: BackendModel; row: EnginePerformance }[] = []
  const preferred: EnginePerformance[] = []
  for (const m of info.models) {
    if (m.id !== model) continue
    const b = info.backends.find((b) => b.id === m.backend)
    if (!b || !here(b) || b.unoffered?.includes(m.id)) continue
    const row = measured(b, m, devices, work)
    results.set(b.id, row)
    if (m.lacking?.length || placeBlocker(info, [], model, b.id) || blocked?.(b.id)) continue
    if (work && m.tiers.length && !m.tiers.includes(work.tier)) continue
    if (b.library?.items.some((i) => i.kind === 'engine' && i.active && i.recommended)) preferred.push(row)
    choices.push({ model: m, row })
  }
  rank(choices, work)
  const [fit] = preferred
  if (fit && preferred.length === 1 && !choices.some(({ row }) => row.recommended)) {
    fit.recommended = true
    fit.reason = '已启用适合这台电脑的引擎版本'
  }
  return results
}

/** A second arm of the same published experiment, not a similar-looking number from another source. */
export function benchmarkPeers(info: BackendInfo, backend: string, variant: EngineVariant, test: EngineBenchmark) {
  if (!test.gpu || !test.width || !test.height || !test.steps) return []
  return info.backends.flatMap((b) => {
    if (b.id === backend || b.machine !== undefined || b.cloud) return []
    return (b.variants ?? []).flatMap((v) => {
      if (v.revision !== variant.revision || v.precision !== variant.precision) return []
      if (v.sha256 && variant.sha256 && v.sha256 !== variant.sha256) return []
      const benchmark = v.benchmarks?.find(
        (t) =>
          t.url === test.url &&
          t.source === test.source &&
          t.phase === test.phase &&
          t.gpu === test.gpu &&
          t.vramGiB === test.vramGiB &&
          t.os === test.os &&
          t.ramGiB === test.ramGiB &&
          sameTask(t, test),
      )
      return benchmark ? [{ backend: b, benchmark }] : []
    })
  })
}

export interface EngineOption extends EnginePerformance {
  backend: BackendSummary
  variant: EngineVariant
  model?: BackendModel
  item?: LibraryItem
  state: 'ready' | 'available' | 'downloading' | 'paused' | 'failed' | 'blocked'
  remainingBytes?: number
  problem?: string
}

type Blocked = (model: BackendModel) => string | null | undefined
const order = { ready: 0, downloading: 1, paused: 2, available: 3, failed: 4, blocked: 5 }

/** The live offer already excludes shared files. Its size during a transfer is for the whole group, not what remains. */
export function remainingDownload(item: LibraryItem): number | undefined {
  if (item.size === undefined) return
  if (item.state !== 'downloading' || !item.progress) return item.size
  return Math.max(0, item.size - Math.round(item.size * item.progress.fraction))
}

/** Compare only actual offers and installed models, never infer a download or an execution target from a manifest alone. */
export function revisionOptions(info: BackendInfo, revision: string, devices: Devices, work?: Workload, blocked?: Blocked): EngineOption[] {
  const options: EngineOption[] = []
  const ready: { model: BackendModel; row: EnginePerformance }[] = []
  for (const backend of info.backends) {
    if (!here(backend)) continue
    for (const variant of backend.variants ?? []) {
      if (variant.revision !== revision) continue
      const model = info.models.find((m) => m.backend === backend.id && matches(variant, m))
      const item = backend.library?.items.find((i) => i.kind === 'model' && i.id === variant.offer)
      if (
        (!model && !item) ||
        model?.unfit !== undefined ||
        model?.approval ||
        backend.unoffered?.some((id) => id === model?.id || id === item?.id)
      )
        continue
      const row: EngineOption = { backend, variant, state: 'blocked' }
      if (item) row.item = item
      if (model) row.model = model
      const why =
        model &&
        (placeBlocker(info, [], model.id, backend.id)?.why ??
          (model.lacking?.length ? model.note || `缺少：${model.lacking.join('、')}` : blocked?.(model)))
      if (model && !why) {
        row.state = 'ready'
        row.remainingBytes = 0
        Object.assign(row, measured(backend, model, devices, work))
        ready.push({ model, row })
      } else if (model && why && !model.lacking?.length) {
        // A download cannot fix a request the installed model does not accept.
        row.problem = why
      } else if (item && item.state !== 'installed' && item.state !== 'update') {
        row.state = item.state === 'downloading' && item.paused ? 'paused' : item.state
        const bytes = remainingDownload(item)
        if (bytes !== undefined) row.remainingBytes = bytes
        if (item.problem) row.problem = item.problem
        if (!backend.ready && !backend.noModels && item.state === 'available') {
          row.state = 'blocked'
          row.problem = backend.problem ?? backend.busy ?? '引擎尚未就绪'
        } else if (work && !model && item.state === 'available') {
          // No active model profile yet: only an explicit test of these weights can be a reference, never a local sample.
          const test = published(variant, devices, work, backend.engine?.version)
          if (test) {
            row.benchmark = test
            row.source = test.source
            row.seconds = test.seconds
            if (test.peakBytes) row.peakBytes = test.peakBytes
          }
        }
      } else row.problem = why || backend.problem || '已有权重，引擎尚未列出可运行的模型'
      options.push(row)
    }
  }
  options.sort((a, b) => order[a.state] - order[b.state] || (a.remainingBytes ?? Infinity) - (b.remainingBytes ?? Infinity))
  rank(ready, work)
  // A download recommendation is not a speed claim. Don't start a competing download or guess the size of an unknown one.
  const [first, next] = options
  if (
    first?.state === 'available' &&
    next?.state === 'available' &&
    options.every((row) => row.state !== 'available' || row.remainingBytes !== undefined) &&
    first.remainingBytes! < next.remainingBytes!
  ) {
    first.recommended = true
    first.reason = '需下载的数据量最小'
  }
  return options
}

/** Different weights can be compared but never become radio choices for the current file. */
export function moreOptions(info: BackendInfo, model: string, devices: Devices, work?: Workload, blocked?: Blocked): EngineOption[] {
  const current = info.models.filter((m) => m.id === model)
  const revisions = new Set<string>()
  for (const b of info.backends) {
    if (!here(b)) continue
    for (const v of b.variants ?? []) {
      if (current.some((m) => m.backend === b.id && matches(v, m)) || (v.sha256 && model === `sha256:${v.sha256}`))
        revisions.add(v.revision)
    }
  }
  if (revisions.size !== 1) return []
  const [revision] = revisions
  return revisionOptions(info, revision!, devices, work, blocked).filter(
    ({ variant, backend, model: other }) =>
      other?.id !== model &&
      (!variant.sha256 || model !== `sha256:${variant.sha256}`) &&
      !current.some((m) => m.backend === backend.id && matches(variant, m)),
  )
}
