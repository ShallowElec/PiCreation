/**
 * The workflow templates a ComfyUI serves at `/templates/<file>` (the comfyui-workflow-templates packages its release
 * pins), and the model files each names: which of them ComfyUI or the app's model library has, and how the app's
 * download queue fetches the others so that ComfyUI finds them.
 */
import type { DownloadRequest, LibraryKind, ModelEntry, ModelKind } from '@picreation/plugin-api'
import type { Comfy } from './client.ts'
import { BYPASSED, choicesOf, isEditor, MUTED, type Editor, type ObjectInfo } from './editor.ts'
import { FOLDERS, WORK } from './managed.ts'
import type { Graph } from './workflows.ts'

/** A model file a template's node loads, as the editor records it on that node (`properties.models`). */
export interface ModelFile {
  name: string
  url: string
  /** ComfyUI's model folder it goes in, such as `checkpoints` or `diffusion_models`. */
  directory: string
  sha256?: string
  /** The node class that loads it, whose choices list the files ComfyUI has there. */
  loader: string
}

export interface Template {
  name: string
  title: string
  /** It is listed among the video templates. */
  video: boolean
  workflow: Editor
  files: ModelFile[]
}

interface Category {
  type?: unknown
  templates?: { name?: unknown; title?: unknown; openSource?: unknown }[]
}

/** The template list with Chinese titles; a templates package without it has the English one. */
const INDEXES = ['index.zh.json', 'index.json']
/** The files the queue downloads: tensors only, as a pickled checkpoint runs code when it is loaded. */
const SAFE = /\.(safetensors|sft)$/i
const LIBRARY: Partial<Record<ModelKind, LibraryKind>> = { 'text-encoder': 'text-encoder', vae: 'vae', lora: 'lora', control: 'control' }

const leaf = (path: string) => path.split(/[\\/]/).pop()!

/**
 * The picture and video templates `comfy` serves that run on it: not those of paid online services (`openSource`
 * false), which need a Comfy account. One that cannot be read or converted is passed to `skip` with the reason.
 */
export async function templatesOf(comfy: Comfy, skip: (name: string, why: string) => void, signal?: AbortSignal): Promise<Template[]> {
  let index: unknown = null
  for (const file of INDEXES) if (!Array.isArray(index)) index = await comfy.template(file, signal)
  const chosen = new Map<string, { title: string; video: boolean }>()
  for (const { type, templates } of Array.isArray(index) ? (index as Category[]) : [])
    if (type === 'image' || type === 'video')
      for (const { name, title, openSource } of templates ?? [])
        if (typeof name === 'string' && openSource !== false && !chosen.has(name))
          chosen.set(name, { title: typeof title === 'string' ? title : name, video: type === 'video' })
  const found = await Promise.all(
    [...chosen].map(async ([name, { title, video }]): Promise<Template[]> => {
      const workflow = await comfy.template(`${encodeURIComponent(name)}.json`, signal).catch((error: unknown) => {
        // Past the deadline the rest fail too, and a list read in part is not to be kept, so the whole read fails.
        if (signal?.aborted) throw error
        skip(name, `读取失败：${error instanceof Error ? error.message : String(error)}`)
        return undefined
      })
      if (workflow === undefined) return []
      if (!isEditor(workflow)) skip(name, '不是 ComfyUI 编辑器保存的工作流')
      return isEditor(workflow) ? [{ name, title, video, workflow, files: filesOf(workflow, (why) => skip(name, why)) }] : []
    }),
  )
  return found.flat()
}

/**
 * The model files a workflow's nodes load, those inside its subgraphs included; a muted or bypassed node loads none,
 * nor does any node of a muted or bypassed subgraph node. A file that is no safetensors, or not an https address, or
 * whose name would leave its folder, is passed to `skip` and left out.
 */
export function filesOf(workflow: Editor, skip: (why: string) => void): ModelFile[] {
  const files = new Map<string, ModelFile>()
  const subgraphs = new Map((workflow.definitions?.subgraphs ?? []).map((s) => [s.id, s]))
  const running = (nodes: Editor['nodes'], within: Set<string>): Editor['nodes'] =>
    nodes.flatMap((node) => {
      const subgraph = subgraphs.get(node.type)
      if (node.mode === MUTED || node.mode === BYPASSED) return []
      if (!subgraph) return [node]
      return within.has(subgraph.id) ? [] : running(subgraph.nodes ?? [], new Set([...within, subgraph.id]))
    })
  for (const { type, properties } of running(workflow.nodes, new Set())) {
    if (!Array.isArray(properties?.['models'])) continue
    for (const { name, url, directory, hash, hash_type } of properties['models'] as Record<string, unknown>[]) {
      if (typeof name !== 'string' || typeof url !== 'string' || typeof directory !== 'string') continue
      const inside = /^[\w-]+$/.test(directory) && !name.startsWith('/') && !name.split(/[\\/]/).includes('..')
      if (!SAFE.test(name) || !url.startsWith('https://') || !inside) {
        skip(`不下载模型文件 ${name}：只下载 https 地址上的 safetensors 文件`)
        continue
      }
      const sha256 =
        String(hash_type).toUpperCase() === 'SHA256' && /^[0-9a-f]{64}$/i.test(String(hash)) ? String(hash).toLowerCase() : undefined
      files.set(`${directory}/${name}`, { name, url, directory, ...(sha256 ? { sha256 } : {}), loader: type })
    }
  }
  return [...files.values()]
}

/** The file names of every choice the nodes `info` is about offer, which holds every model file they can load. */
export function listedFiles(info: ObjectInfo): Set<string> {
  const listed = new Set<string>()
  for (const node of Object.values(info))
    for (const specs of [node.input?.required, node.input?.optional])
      for (const spec of Object.values(specs ?? {})) for (const choice of choicesOf(spec) ?? []) listed.add(leaf(choice))
  return listed
}

/**
 * Which of `files` neither ComfyUI lists (`listed`) nor the library has among the models of a kind ComfyUI looks for in
 * its folder, by the same name or by the same SHA-256; `renamed` gives the library's name for one found by its hash.
 * Only the plugin's own ComfyUI sees the library, so for another one `models` is to be empty.
 */
export function lacking(
  files: ModelFile[],
  models: ModelEntry[],
  listed: Set<string>,
): { missing: ModelFile[]; renamed: Map<string, string> } {
  const renamed = new Map<string, string>()
  const missing = files.filter((file) => {
    const name = leaf(file.name)
    const seen = models.filter((m) => m.format !== 'folder' && !!FOLDERS[m.kind]?.includes(file.directory))
    if (listed.has(name) || seen.some((m) => [m.path, ...m.copies].some((p) => leaf(p) === name))) return false
    const same = file.sha256 ? seen.find((m) => m.sha256 === file.sha256) : undefined
    if (same) renamed.set(file.name, leaf(same.path))
    return !same
  })
  return { missing, renamed }
}

/**
 * `graph` with each choice the server does not offer replaced by the one it offers under the same file name, or under
 * the name `renamed` gives: a template names its files as they lie in a bare ComfyUI's model folders, while the
 * library's, or the user's ComfyUI's, may lie in subfolders.
 */
export function relocate(graph: Graph, info: ObjectInfo, renamed: Map<string, string>): Graph {
  const located = structuredClone(graph)
  for (const { class_type, inputs } of Object.values(located))
    for (const [key, value] of Object.entries(inputs)) {
      const { required, optional } = info[class_type]?.input ?? {}
      const choices = typeof value === 'string' ? choicesOf(required?.[key] ?? optional?.[key]) : undefined
      if (!choices || choices.includes(value as string)) continue
      const want = renamed.get(value as string) ?? leaf(value as string)
      const found = choices.filter((choice) => leaf(choice) === want)
      if (found.length === 1) inputs[key] = found[0]
    }
  return located
}

/** The library's kind of model for ComfyUI's folder `directory`, a diffusion model of a video template being a video model. */
function kindOf(directory: string, video: boolean): ModelKind | undefined {
  if (directory === 'diffusion_models' && video) return 'video'
  return (Object.keys(FOLDERS) as ModelKind[]).find((kind) => FOLDERS[kind]!.includes(directory))
}

/** What the library shows a file as. */
export const libraryKindOf = (file: ModelFile): LibraryKind => LIBRARY[kindOf(file.directory, false)!] ?? 'model'

/**
 * How the queue downloads `file`: into the library under its folder's name, as a model of the kind ComfyUI looks for
 * there, or, for a folder the library has no kind for (such as `clip_vision`), into the ComfyUI's own models folder.
 */
export function downloadOf(file: ModelFile, video: boolean): DownloadRequest {
  const kind = kindOf(file.directory, video)
  return {
    urls: [file.url],
    name: leaf(file.name),
    ...(file.sha256 ? { sha256: file.sha256 } : {}),
    ...(kind
      ? { into: 'models', file: `${file.directory}/${file.name}`, model: { kind } }
      : { into: 'data', file: `${WORK}/models/${file.directory}/${file.name}` }),
  }
}
