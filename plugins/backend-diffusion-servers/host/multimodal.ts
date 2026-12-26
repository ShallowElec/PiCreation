import type { LibraryItem, ModelChoice } from '@picreation/plugin-api'
import { modelOf } from './multimodalMedia.ts'
import { isSpeech, speechModel } from './multimodalSpeech.ts'
import { object, type Json, type Server } from './server.ts'

// A selector has exactly one colon. Never interpret a model id as a URL, path or query parameter.
const component = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s)
const bytes = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const localDevice = (device: string) => /^(?:cuda:\d+|rocm:\d+|metal|cpu)$/.test(device)

/** The router's budget is per precision, not a measured peak for this user's task or a hard capacity limit. */
function budget(precision: Json, device: string) {
  const gb = precision.memory_gb
  if (typeof gb !== 'number' || !Number.isFinite(gb) || gb <= 0) return
  const kind = device === 'metal' || device === 'cpu' ? '内存' : '显存'
  return `${kind}预算 ${gb} GB`
}

/** The server checks the same local-only permission for system information and changes to its model store. */
async function systemOf(server: Server, signal: AbortSignal) {
  if (!server.local) return
  try {
    const system = await server.json('/system', { signal })
    if (object(system.device) && typeof system.device.id === 'string') return system
  } catch (error) {
    if (!object(error) || (error.status !== 403 && error.status !== 404)) throw error
  }
}

/** /models is the entire catalog, not an inventory: even a pulled model may have no precision usable on this device. */
export async function discover(server: Server, entries: unknown[], signal: AbortSignal, build?: string) {
  const models = new Map<string, { card: Json & { id: string }; model: ModelChoice }>()
  const items: LibraryItem[] = []
  const convert = new Set<string>()
  const media = entries.filter((e): e is Json => object(e) && (e.kind === 'image' || e.kind === 'video'))
  // Reuse local presets without changing the first model or offering additional downloads.
  if (server.local) {
    for (const entry of entries) {
      if (object(entry) && isSpeech(entry) && Array.isArray(entry.pulled_precisions) && entry.pulled_precisions.length) media.push(entry)
    }
  }
  const system = media.length ? await systemOf(server, signal) : undefined
  const devices = new Set<string>()
  for (const entry of media) {
    const { id, name, device, precisions, pulled_precisions: pulled } = entry
    if (!component(id) || id === 'engine' || !Array.isArray(precisions) || !Array.isArray(pulled) || typeof device !== 'string') continue
    const title = typeof name === 'string' && name.trim() ? name : id
    const local = system && localDevice(device)
    const speech = isSpeech(entry)
    if (speech && !local) continue
    let manifest: Json | undefined
    for (const precision of precisions) {
      if (!object(precision) || precision.available !== true || !component(precision.id)) continue
      const tag = precision.id
      const installed = pulled.includes(tag)
      if (speech && !installed) continue
      const selector = `${id}:${tag}`
      const label = `${title} · ${tag.toUpperCase()}`
      const memory = budget(precision, device)
      if (installed) {
        // One manifest per model, shared by all of its installed precisions. An OpenAI model list alone is not enough.
        manifest ??= await server.json(`/models/${id}`, { signal })
        if (manifest.id !== id || manifest.kind !== entry.kind || manifest.schema !== 'multimodal.model.v1') continue
        const card = { ...manifest, id, device }
        const model = speech ? speechModel(card, selector, label) : modelOf(card, selector, label)
        if (!model) continue
        if (device === 'cpu') model.processorOnly = true
        if (memory) model.note = memory
        models.set(selector, { card, model })
        devices.add(device)
      } else if (precision.needs_conversion) {
        convert.add(title)
        continue
      }
      if (!local) continue
      const size = installed ? precision.download_bytes : precision.missing_bytes
      const note = [
        device,
        tag === entry.default_precision && '服务默认',
        memory,
        typeof entry.license === 'string' && entry.license,
        entry.gated && '需在服务端授权',
      ]
        .filter(Boolean)
        .join(' · ')
      items.push({
        id: selector,
        kind: 'model',
        name: label,
        state: installed ? 'installed' : 'available',
        note,
        ...(bytes(size) && { size }),
      })
    }
  }
  const note = convert.size ? `${[...convert].join('、')} 的未就绪权重需在 Multimodal.cpp 中转换` : undefined
  const problem = items.some((i) => i.state === 'available')
    ? '尚无可运行的权重，请在「模型库 → 获取模型」中下载'
    : '未找到可运行的图像或视频模型，请在服务端检查设备和已下载的精度'
  const hardware = [...devices].sort()
  const offload = component(system?.offload) && system.offload !== 'none' ? system.offload : undefined
  const profile =
    system && hardware.length && hardware.every(localDevice)
      ? [build ?? server.fingerprint, ...hardware, offload].filter(Boolean).join(' · ')
      : undefined
  return { models, items, managed: !!system, profile, note, problem }
}
